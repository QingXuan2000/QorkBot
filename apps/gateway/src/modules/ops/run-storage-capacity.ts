import { lstatSync, realpathSync, statSync, statfsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { GatewayStore } from '../store/sqlite-store.js';
import type { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import type { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';

const terminalStatuses = ['completed','failed','aborted','abandoned'] as const;
const activeStatuses = ['queued','running','awaiting_approval','cancelling','recovering','manual_review'] as const;
const validFreeBytes = (value: number | null): value is number => value !== null && Number.isSafeInteger(value) && value >= 0;
export const defaultRunStorageReservationBytes = 536_870_912;

type Database = DatabaseSync;
interface FilesystemObservation { device: string; freeBytes: number }
interface ActiveRun { runId: string; workspacePath: string }

export interface RunStorageCapacitySnapshot {
  status: 'available' | 'capacity_reserved' | 'unavailable';
  freeBytes: number | null;
  reservedBytes: number;
  workspaceReservedBytes: number;
  reservationBytes: number;
  activeRuns: number;
  unreservedRuns: number;
  workspaceUnreservedRuns: number;
}

function existingWorkspaceObservationPath(path: string): string | undefined {
  let candidate = resolve(path);
  for (;;) {
    try {
      const metadata = lstatSync(candidate);
      if (metadata.isSymbolicLink() || !metadata.isDirectory()) return undefined;
      return realpathSync(candidate);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined;
      const parent = dirname(candidate);
      if (parent === candidate) return undefined;
      candidate = parent;
    }
  }
}

export class RunStorageCapacityService {
  constructor(
    private readonly store: GatewayStore,
    private readonly dataDir: string,
    private readonly minFreeBytes: number,
    private readonly storageWrites: StorageWriteCommandQueue,
    private readonly reservationBytes = defaultRunStorageReservationBytes,
    private readonly now: () => number = Date.now,
    private readonly freeBytesProvider: (path: string) => number | null = (path) => {
      try {
        const fs = statfsSync(path);
        const bytes = fs.bavail * fs.bsize;
        return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
      } catch { return null; }
    },
    private readonly deviceProvider: (path: string) => string | null = (path) => {
      try { return String(statSync(path).dev); } catch { return null; }
    },
  ) {
    if (![minFreeBytes, reservationBytes].every(Number.isSafeInteger) || minFreeBytes < 1 || reservationBytes < 1) {
      throw new RangeError('Run storage reservation policy must use positive safe integers.');
    }
  }

  /** Reserves headroom on both the control-plane and Bot Workspace filesystems in the admission transaction. */
  tryReserve(db: Database, runId: string): boolean {
    const run = db.prepare(`SELECT r.status,b.id AS botId,b.workspace_path AS workspacePath FROM runs r
      JOIN bots b ON b.id=r.bot_id WHERE r.id=?`).get(runId) as { status: string; botId: string; workspacePath: string } | undefined;
    if (!run || !(activeStatuses as readonly string[]).includes(run.status)) return false;
    const control = this.#observe(this.dataDir);
    const workspace = this.#observe(run.workspacePath);
    if (!control || !workspace) return false;

    const controlReservation = db.prepare('SELECT filesystem_device AS device FROM run_storage_reservations WHERE run_id=?')
      .get(runId) as { device: string } | undefined;
    const workspaceReservation = db.prepare('SELECT filesystem_device AS device FROM workspace_storage_reservations WHERE run_id=?')
      .get(runId) as { device: string } | undefined;
    if (controlReservation && controlReservation.device !== control.device) return false;
    if (workspaceReservation && workspaceReservation.device !== workspace.device) return false;
    if (workspace.device === control.device && workspaceReservation) return false;

    // A completed scan is an admission guard for new Runs. Existing reservations
    // remain valid so a queued or active Run can finish after usage crosses a limit.
    if (!controlReservation && !workspaceReservation) {
      const usage = db.prepare('SELECT scan_status AS scanStatus FROM workspace_usage WHERE bot_id=?')
        .get(run.botId) as { scanStatus: string } | undefined;
      if (usage?.scanStatus === 'stop_threshold' || usage?.scanStatus === 'over_limit') return false;
    }

    const observations = new Map<string, number>();
    for (const observation of [control, workspace]) {
      observations.set(observation.device, Math.min(observations.get(observation.device) ?? Number.MAX_SAFE_INTEGER,
        observation.freeBytes));
    }
    for (const [device, freeBytes] of observations) {
      const alreadyReserved = controlReservation?.device === device || workspaceReservation?.device === device;
      if (!alreadyReserved && freeBytes - this.#reservedBytes(db, device) - this.reservationBytes < this.minFreeBytes) return false;
    }

    if (!controlReservation) db.prepare(`INSERT INTO run_storage_reservations(run_id,filesystem_device,reserved_bytes,reserved_at)
      VALUES (?,?,?,?)`).run(runId, control.device, this.reservationBytes, this.now());
    if (workspace.device !== control.device && !workspaceReservation) {
      db.prepare(`INSERT INTO workspace_storage_reservations(run_id,filesystem_device,reserved_bytes,reserved_at)
        VALUES (?,?,?,?)`).run(runId, workspace.device, this.reservationBytes, this.now());
    }
    return true;
  }

  /** Rebuilds all active reservations atomically against current data and Workspace filesystem observations. */
  async reconcile(): Promise<boolean> {
    try {
      const control = this.#observe(this.dataDir);
      const runs = this.store.read((db) => db.prepare(`SELECT r.id AS runId,b.workspace_path AS workspacePath FROM runs r
        JOIN bots b ON b.id=r.bot_id WHERE r.status IN (${activeStatuses.map(() => '?').join(',')}) ORDER BY r.created_at,r.id`)
        .all(...activeStatuses)) as unknown as ActiveRun[];
      const workspaceObservations = runs.map((run) => ({ runId: run.runId, ...this.#observe(run.workspacePath) }));
      const command = await this.storageWrites.submitCommand('ops.storage.reconcile_run_reservations', {
        controlDevice: control?.device ?? null, controlFreeBytes: control?.freeBytes ?? null,
        workspaceObservations, minFreeBytes: this.minFreeBytes, reservationBytes: this.reservationBytes, now: this.now(),
      });
      return command.result === true;
    } catch { return false; }
  }

  canReserveAnother(workspacePath?: string): boolean {
    try {
      const observations = [this.#observe(this.dataDir), ...(workspacePath ? [this.#observe(workspacePath)] : [])];
      if (observations.some((item) => !item)) return false;
      const byDevice = new Map<string, number>();
      for (const observation of observations as FilesystemObservation[]) {
        byDevice.set(observation.device, Math.min(byDevice.get(observation.device) ?? Number.MAX_SAFE_INTEGER, observation.freeBytes));
      }
      return this.store.read((db) => [...byDevice].every(([device, freeBytes]) =>
        freeBytes - this.#reservedBytes(db, device) - this.reservationBytes >= this.minFreeBytes));
    } catch { return false; }
  }

  snapshot(): RunStorageCapacitySnapshot {
    try {
      return this.store.read((db) => {
        const control = this.#observe(this.dataDir);
        if (!control) return this.#unavailable();
        const runs = db.prepare(`SELECT r.id AS runId,b.workspace_path AS workspacePath FROM runs r JOIN bots b ON b.id=r.bot_id
          WHERE r.status IN (${activeStatuses.map(() => '?').join(',')}) ORDER BY r.created_at,r.id`)
          .all(...activeStatuses) as unknown as ActiveRun[];
        const reservedBytes = this.#reservedBytes(db, control.device);
        const workspaceReservedBytes = Number((db.prepare('SELECT COALESCE(SUM(reserved_bytes),0) AS bytes FROM workspace_storage_reservations')
          .get() as { bytes: number }).bytes);
        if (!validFreeBytes(reservedBytes) || !validFreeBytes(workspaceReservedBytes)) return this.#unavailable();
        const unreservedRunIds = new Set<string>();
        let workspaceUnreservedRuns = 0;
        let allCapacityAvailable = control.freeBytes - reservedBytes >= this.minFreeBytes;
        let nextReservationAvailable = control.freeBytes - reservedBytes - this.reservationBytes >= this.minFreeBytes;
        for (const run of runs) {
          const base = db.prepare('SELECT filesystem_device AS device FROM run_storage_reservations WHERE run_id=?')
            .get(run.runId) as { device: string } | undefined;
          const workspace = this.#observe(run.workspacePath);
          const workspaceReservation = db.prepare('SELECT filesystem_device AS device FROM workspace_storage_reservations WHERE run_id=?')
            .get(run.runId) as { device: string } | undefined;
          if (!base || base.device !== control.device) unreservedRunIds.add(run.runId);
          if (!workspace || (workspace.device === control.device
            ? Boolean(workspaceReservation)
            : workspaceReservation?.device !== workspace.device)) {
            workspaceUnreservedRuns += 1;
            unreservedRunIds.add(run.runId);
          }
          if (!workspace) { allCapacityAvailable = false; nextReservationAvailable = false; continue; }
          if (workspace.device === control.device) continue;
          const currentReserved = this.#reservedBytes(db, workspace.device);
          allCapacityAvailable &&= workspace.freeBytes - currentReserved >= this.minFreeBytes;
          nextReservationAvailable &&= workspace.freeBytes - currentReserved - this.reservationBytes >= this.minFreeBytes;
        }
        const unavailable = unreservedRunIds.size > 0 || !allCapacityAvailable;
        return { status: unavailable ? 'unavailable' : nextReservationAvailable ? 'available' : 'capacity_reserved',
          freeBytes: control.freeBytes, reservedBytes, workspaceReservedBytes, reservationBytes: this.reservationBytes,
          activeRuns: runs.length, unreservedRuns: unreservedRunIds.size, workspaceUnreservedRuns };
      });
    } catch { return this.#unavailable(); }
  }

  #observe(path: string): FilesystemObservation | undefined {
    const observationPath = existingWorkspaceObservationPath(path);
    if (!observationPath) return undefined;
    const device = this.deviceProvider(observationPath);
    const freeBytes = this.freeBytesProvider(observationPath);
    if (!device || !validFreeBytes(freeBytes)) return undefined;
    return { device, freeBytes };
  }

  #reservedBytes(db: Database, device: string): number {
    const row = db.prepare(`SELECT
      (SELECT COALESCE(SUM(reserved_bytes),0) FROM run_storage_reservations WHERE filesystem_device=?) +
      (SELECT COALESCE(SUM(reserved_bytes),0) FROM workspace_storage_reservations WHERE filesystem_device=?) AS reservedBytes`)
      .get(device, device) as { reservedBytes: number };
    return Number(row.reservedBytes);
  }

  #unavailable(): RunStorageCapacitySnapshot {
    return { status: 'unavailable', freeBytes: null, reservedBytes: 0, workspaceReservedBytes: 0,
      reservationBytes: this.reservationBytes, activeRuns: 0, unreservedRuns: 0, workspaceUnreservedRuns: 0 };
  }
}

const workspaceObservationSchema = z.strictObject({ runId: z.string().min(1).max(256), device: z.string().min(1).nullable(),
  freeBytes: z.number().int().nonnegative().nullable() });
const reconcileReservationsSchema = z.strictObject({
  controlDevice: z.string().min(1).nullable(), controlFreeBytes: z.number().int().nonnegative().nullable(),
  workspaceObservations: z.array(workspaceObservationSchema).max(1_024), minFreeBytes: z.number().int().positive(),
  reservationBytes: z.number().int().positive(), now: z.number().int().nonnegative(),
});

export function registerRunStorageCapacityCommands(processor: StorageWriteCommandProcessor): void {
  processor.register('ops.storage.reconcile_run_reservations', (value) => reconcileReservationsSchema.parse(value), (db, input) => {
    if (!input.controlDevice || !validFreeBytes(input.controlFreeBytes)) return false;
    db.prepare(`DELETE FROM run_storage_reservations WHERE EXISTS (SELECT 1 FROM runs WHERE runs.id=run_storage_reservations.run_id AND status IN (${terminalStatuses.map(() => '?').join(',')}))`)
      .run(...terminalStatuses);
    db.prepare(`DELETE FROM workspace_storage_reservations WHERE EXISTS (SELECT 1 FROM runs WHERE runs.id=workspace_storage_reservations.run_id AND status IN (${terminalStatuses.map(() => '?').join(',')}))`)
      .run(...terminalStatuses);
    const runs = db.prepare(`SELECT r.id AS runId,b.workspace_path AS workspacePath FROM runs r JOIN bots b ON b.id=r.bot_id
      WHERE r.status IN (${activeStatuses.map(() => '?').join(',')}) ORDER BY r.created_at,r.id`)
      .all(...activeStatuses) as unknown as ActiveRun[];
    const workspaceByRun = new Map(input.workspaceObservations.map((observation) => [observation.runId, observation]));
    if (workspaceByRun.size !== input.workspaceObservations.length) return false;
    const observations = new Map<string, number>([[input.controlDevice, input.controlFreeBytes]]);
    for (const run of runs) {
      const observation = workspaceByRun.get(run.runId);
      if (!observation?.device || !validFreeBytes(observation.freeBytes)) return false;
      observations.set(observation.device, Math.min(observations.get(observation.device) ?? Number.MAX_SAFE_INTEGER,
        observation.freeBytes));
    }
    db.prepare('DELETE FROM run_storage_reservations').run();
    db.prepare('DELETE FROM workspace_storage_reservations').run();
    for (const run of runs) {
      const workspaceDevice = workspaceByRun.get(run.runId)!.device!;
      const devices = workspaceDevice === input.controlDevice ? [input.controlDevice] : [input.controlDevice, workspaceDevice];
      for (const device of new Set(devices)) {
        const freeBytes = observations.get(device);
        const reservedBytes = Number((db.prepare(`SELECT
          (SELECT COALESCE(SUM(reserved_bytes),0) FROM run_storage_reservations WHERE filesystem_device=?) +
          (SELECT COALESCE(SUM(reserved_bytes),0) FROM workspace_storage_reservations WHERE filesystem_device=?) AS bytes`)
          .get(device, device) as { bytes: number }).bytes);
        if (freeBytes === undefined || !validFreeBytes(freeBytes) || !validFreeBytes(reservedBytes)
          || freeBytes - reservedBytes - input.reservationBytes < input.minFreeBytes) throw new Error('run_storage_capacity_unavailable');
        const table = device === input.controlDevice ? 'run_storage_reservations' : 'workspace_storage_reservations';
        db.prepare(`INSERT INTO ${table}(run_id,filesystem_device,reserved_bytes,reserved_at) VALUES (?,?,?,?)`)
          .run(run.runId, device, input.reservationBytes, input.now);
      }
    }
    return true;
  });
}

import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { GatewayStore } from '../store/sqlite-store.js';
import type { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import type { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';
import { hasWorkspaceMutationDiskHeadroom, observeWorkspaceFilesystem, warningFreeBytes } from './storage-policy.js';

export interface WorkspaceUsagePolicy {
  softLimitBytes: number;
  stopThresholdBytes: number;
  maxFiles: number;
  maxSingleFileBytes: number;
  scanIntervalMs: number;
  minimumFreeBytes?: number;
}

export interface WorkspaceUsageRecord {
  botId: string;
  scannedAt: number;
  scanStatus: 'complete' | 'soft_limit' | 'stop_threshold' | 'over_limit' | 'incomplete' | 'unavailable';
  totalBytes: number;
  fileCount: number;
  directoryCount: number;
  scannedEntries: number;
  largestFileBytes: number;
  errorCode: string | null;
}

interface WorkspaceSnapshot { id: string; path: string }
interface FileMetadata { size: number; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean; dev: number }

export class WorkspaceUsageService {
  #timer: NodeJS.Timeout | undefined;
  #scan: Promise<void> | undefined;
  #scanGeneration = 0;
  #mutationScans = new Map<string, { generation: number; path: string; scan: Promise<WorkspaceUsageRecord | undefined> }>();
  #started = false;
  #stopped = false;
  #paused = false;
  #signal: AbortSignal | undefined;

  constructor(
    private readonly store: GatewayStore,
    private readonly logger: Logger,
    private readonly policy: WorkspaceUsagePolicy,
    private readonly storageWrites: StorageWriteCommandQueue,
    private readonly now: () => number = Date.now,
  ) {
    if (![policy.softLimitBytes, policy.stopThresholdBytes, policy.maxFiles, policy.maxSingleFileBytes, policy.scanIntervalMs].every(Number.isSafeInteger)
      || policy.softLimitBytes < 1 || policy.stopThresholdBytes < policy.softLimitBytes
      || policy.maxFiles < 1 || policy.maxFiles > 200_000 || policy.maxSingleFileBytes < 1 || policy.scanIntervalMs < 1_000
      || (policy.minimumFreeBytes !== undefined && (!Number.isSafeInteger(policy.minimumFreeBytes) || policy.minimumFreeBytes < 1))) {
      throw new RangeError('Workspace usage scan policy is invalid.');
    }
  }

  async start(signal?: AbortSignal, initiallyPaused = false): Promise<void> {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#signal = signal;
    this.#paused = initiallyPaused;
    signal?.addEventListener('abort', () => { void this.stop(); }, { once: true });
    if (this.#paused) return;
    void this.reconcile();
    this.#schedule();
  }

  async pause(): Promise<void> {
    if (this.#stopped) return;
    this.#paused = true;
    this.#scanGeneration++;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#scan;
    await Promise.allSettled([...this.#mutationScans.values()].map(entry => entry.scan));
  }

  resume(): void {
    if (this.#stopped || !this.#paused) return;
    this.#paused = false;
    if (!this.#started) this.#started = true;
    // A scan interrupted by pause may still be unwinding. Start a fresh scan
    // after it finishes, even if resume arrives before pause has returned.
    if (this.#scan) void this.#scan.then(() => this.reconcile());
    else void this.reconcile();
    this.#schedule();
  }

  async stop(): Promise<void> {
    if (this.#stopped) return this.#scan;
    this.#stopped = true;
    this.#scanGeneration++;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#scan;
    await Promise.allSettled([...this.#mutationScans.values()].map(entry => entry.scan));
  }

  async reconcile(): Promise<void> {
    if (this.#stopped || this.#paused || this.#signal?.aborted) return;
    if (this.#scan) return this.#scan;
    this.#scan = this.#reconcile(this.#scanGeneration).catch((error: unknown) => {
      this.logger.error({ event: 'gateway.workspace_usage.scan_failed', err: error }, 'Workspace usage scan failed');
    }).finally(() => { this.#scan = undefined; });
    return this.#scan;
  }

  list(): WorkspaceUsageRecord[] {
    return this.store.read((db) => db.prepare(`SELECT bot_id AS botId,scanned_at AS scannedAt,scan_status AS scanStatus,
      total_bytes AS totalBytes,file_count AS fileCount,directory_count AS directoryCount,scanned_entries AS scannedEntries,
      largest_file_bytes AS largestFileBytes,error_code AS errorCode FROM workspace_usage ORDER BY bot_id`).all()) as unknown as WorkspaceUsageRecord[];
  }

  /** Refreshes the workspace snapshot and reserves worst-case temporary growth before a single-file atomic mutation. */
  async ensureMutationHeadroom(botId: string, maximumTemporaryGrowthBytes: number): Promise<boolean> {
    if (!botId || !Number.isSafeInteger(maximumTemporaryGrowthBytes) || maximumTemporaryGrowthBytes < 0
      || maximumTemporaryGrowthBytes > this.policy.maxSingleFileBytes) return false;
    if (this.#stopped || this.#paused || this.#signal?.aborted) return false;
    const workspace = this.store.read((db) => db.prepare("SELECT workspace_path AS path FROM bots WHERE id=? AND lifecycle_status<>'deleted'").get(botId)) as
      { path: string } | undefined;
    if (!workspace) return false;
    const generation = this.#scanGeneration;
    const interrupted = () => this.#stopped || this.#paused || this.#signal?.aborted === true || generation !== this.#scanGeneration;
    let pending = this.#mutationScans.get(botId);
    if (!pending || pending.generation !== generation || pending.path !== workspace.path) {
      const scan = (async () => {
        const usage = await this.#scanWorkspace({ id: botId, path: workspace.path }, interrupted);
        if (interrupted()) return undefined;
        const path = this.store.read(db => db.prepare("SELECT workspace_path AS path FROM bots WHERE id=? AND lifecycle_status<>'deleted'").get(botId)?.path);
        if (path !== workspace.path) return undefined;
        await this.storageWrites.submitCommand('ops.workspace_usage.upsert_batch', { results: [usage] }, { priority: 'streaming' });
        return usage;
      })();
      pending = { generation, path: workspace.path, scan };
      this.#mutationScans.set(botId, pending);
      const entry = pending;
      void scan.finally(() => { if (this.#mutationScans.get(botId) === entry) this.#mutationScans.delete(botId); }).catch(() => {});
    }
    const usage = await pending.scan;
    if (!usage || interrupted()) return false;
    const currentPath = this.store.read((db) => db.prepare("SELECT workspace_path AS path FROM bots WHERE id=? AND lifecycle_status<>'deleted'").get(botId)?.path);
    if (currentPath !== workspace.path) return false;
    if (interrupted() || !Number.isSafeInteger(usage.scannedAt) || !Number.isSafeInteger(usage.totalBytes)
      || this.now() - usage.scannedAt > this.policy.scanIntervalMs * 2
      || !['complete', 'soft_limit'].includes(usage.scanStatus)) return false;
    // The old file still occupies space while the same-directory replacement is written.
    if (usage.totalBytes + maximumTemporaryGrowthBytes >= this.policy.stopThresholdBytes) return false;
    const minimumFreeBytes = this.policy.minimumFreeBytes ?? warningFreeBytes;
    return hasWorkspaceMutationDiskHeadroom(observeWorkspaceFilesystem(workspace.path, minimumFreeBytes),
      maximumTemporaryGrowthBytes, minimumFreeBytes);
  }

  #schedule(): void {
    if (this.#stopped || this.#paused || this.#timer || this.#signal?.aborted) return;
    this.#timer = setInterval(() => { void this.reconcile(); }, this.policy.scanIntervalMs);
    this.#timer.unref();
  }

  async #reconcile(generation: number): Promise<void> {
    const interrupted = () => generation !== this.#scanGeneration || this.#stopped || this.#signal?.aborted === true;
    const bots = this.store.read((db) => db.prepare("SELECT id,workspace_path AS path FROM bots WHERE lifecycle_status<>'deleted' ORDER BY id").all()) as unknown as WorkspaceSnapshot[];
    const results: WorkspaceUsageRecord[] = [];
    for (const bot of bots) {
      if (interrupted()) return;
      results.push(await this.#scanWorkspace(bot, interrupted));
    }
    if (!results.length || interrupted()) return;
    const batchSize = 64;
    for (let offset = 0; offset < results.length; offset += batchSize) {
      if (interrupted()) return;
      const batch = results.slice(offset, offset + batchSize);
      await this.storageWrites.submitCommand('ops.workspace_usage.upsert_batch', { results: batch }, { priority: 'streaming' });
    }
    const committed = results;
    this.logger.debug({ event: 'gateway.workspace_usage.scan_completed', botCount: committed.length,
      overLimitCount: committed.filter((item) => ['soft_limit','stop_threshold','over_limit'].includes(item.scanStatus)).length,
      incompleteCount: committed.filter((item) => ['incomplete','unavailable'].includes(item.scanStatus)).length },
    'Workspace usage accounting completed');
  }

  async #scanWorkspace(bot: WorkspaceSnapshot, interrupted: () => boolean): Promise<WorkspaceUsageRecord> {
    const result: WorkspaceUsageRecord = {
      botId: bot.id, scannedAt: this.now(), scanStatus: 'complete', totalBytes: 0, fileCount: 0,
      directoryCount: 0, scannedEntries: 0, largestFileBytes: 0, errorCode: null,
    };
    let root: FileMetadata;
    try { root = await lstat(bot.path); }
    catch (error) {
      result.scanStatus = 'unavailable';
      result.errorCode = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'workspace_missing' : 'workspace_unavailable';
      return result;
    }
    if (!root.isDirectory() || root.isSymbolicLink()) {
      result.scanStatus = 'unavailable';
      result.errorCode = 'workspace_not_directory';
      return result;
    }

    const pendingDirectories = [bot.path];
    let stoppedAtEntryLimit = false;
    let metadataIncomplete = false;
    while (pendingDirectories.length && !interrupted()) {
      const directoryPath = pendingDirectories.pop()!;
      let directory;
      try { directory = await opendir(directoryPath); }
      catch {
        metadataIncomplete = true;
        result.errorCode ??= 'directory_unreadable';
        continue;
      }
      try {
        for await (const entry of directory) {
          if (interrupted()) break;
          if (result.scannedEntries >= this.policy.maxFiles) {
            stoppedAtEntryLimit = true;
            result.scanStatus = 'over_limit';
            result.errorCode = 'workspace_entry_limit_exceeded';
            break;
          }
          result.scannedEntries += 1;
          let metadata: FileMetadata;
          try { metadata = await lstat(join(directoryPath, entry.name)); }
          catch {
            metadataIncomplete = true;
            result.errorCode ??= 'entry_unreadable';
            continue;
          }
          if (metadata.dev !== root.dev) {
            metadataIncomplete = true;
            result.errorCode ??= 'nested_filesystem_skipped';
            continue;
          }
          if (metadata.isDirectory() && !metadata.isSymbolicLink()) {
            result.directoryCount += 1;
            pendingDirectories.push(join(directoryPath, entry.name));
            continue;
          }
          if (!Number.isSafeInteger(metadata.size) || metadata.size < 0 || !Number.isSafeInteger(result.totalBytes + metadata.size)) {
            metadataIncomplete = true;
            result.errorCode ??= 'file_size_unrepresentable';
            continue;
          }
          result.totalBytes += metadata.size;
          if (metadata.isFile()) {
            result.fileCount += 1;
            result.largestFileBytes = Math.max(result.largestFileBytes, metadata.size);
            if (metadata.size > this.policy.maxSingleFileBytes && result.scanStatus === 'complete') result.scanStatus = 'over_limit';
          }
        }
      } catch {
        metadataIncomplete = true;
        result.errorCode ??= 'directory_scan_interrupted';
      }
      if (stoppedAtEntryLimit) break;
    }

    if (this.#signal?.aborted) return { ...result, scanStatus: 'incomplete', errorCode: 'scan_interrupted' };
    if (metadataIncomplete && result.scanStatus !== 'over_limit') result.scanStatus = 'incomplete';
    if (result.scanStatus === 'complete') {
      if (result.totalBytes >= this.policy.stopThresholdBytes) result.scanStatus = 'stop_threshold';
      else if (result.totalBytes >= this.policy.softLimitBytes) result.scanStatus = 'soft_limit';
    }
    return result;
  }
}

const workspaceUsageRecordSchema = z.strictObject({
  botId: z.string().min(1), scannedAt: z.number().int().nonnegative(),
  scanStatus: z.enum(['complete','soft_limit','stop_threshold','over_limit','incomplete','unavailable']),
  totalBytes: z.number().int().nonnegative(), fileCount: z.number().int().nonnegative(), directoryCount: z.number().int().nonnegative(),
  scannedEntries: z.number().int().nonnegative(), largestFileBytes: z.number().int().nonnegative(), errorCode: z.string().nullable(),
});
const workspaceUsageBatchSchema = z.strictObject({ results: z.array(workspaceUsageRecordSchema).min(1).max(64) });

export function registerWorkspaceUsageStorageCommands(processor: StorageWriteCommandProcessor): void {
  processor.register('ops.workspace_usage.upsert_batch', (value) => workspaceUsageBatchSchema.parse(value), (db, input) => {
    const upsert = db.prepare(`INSERT INTO workspace_usage(bot_id,scanned_at,scan_status,total_bytes,file_count,directory_count,
      scanned_entries,largest_file_bytes,error_code) SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM bots WHERE id=? AND lifecycle_status<>'deleted')
      ON CONFLICT(bot_id) DO UPDATE SET scanned_at=excluded.scanned_at,scan_status=excluded.scan_status,
      total_bytes=excluded.total_bytes,file_count=excluded.file_count,directory_count=excluded.directory_count,
      scanned_entries=excluded.scanned_entries,largest_file_bytes=excluded.largest_file_bytes,error_code=excluded.error_code
      WHERE excluded.scanned_at>workspace_usage.scanned_at`);
    let updated = 0;
    for (const result of input.results) updated += Number(upsert.run(result.botId,result.scannedAt,result.scanStatus,result.totalBytes,
      result.fileCount,result.directoryCount,result.scannedEntries,result.largestFileBytes,result.errorCode,result.botId).changes);
    return { updated };
  });
}

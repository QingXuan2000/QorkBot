import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { TestModelRoutingCatalog as ModelRoutingCatalog } from './helpers/model-routing.js';
import { RuntimeConflictError } from '../src/modules/runtime/bot-runtime.js';
import { TestBotRuntime as BotRuntime } from './helpers/bot-runtime.js';
import { RunStorageCapacityService, registerRunStorageCapacityCommands } from '../src/modules/ops/run-storage-capacity.js';
import { StorageWriteCommandProcessor } from '../src/modules/store/storage-write-processor.js';
import { StorageWriteCommandQueue } from '../src/modules/store/storage-write-command-queue.js';

let dataDir: string;
let store: GatewayStore;
let capacity: RunStorageCapacityService;
let runtime: BotRuntime;
let freeBytes: number;
let writes: StorageWriteCommandQueue;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-run-storage-capacity-'));
  store = await GatewayStore.open(dataDir);
  const processor = new StorageWriteCommandProcessor(store);
  registerRunStorageCapacityCommands(processor);
  writes = new StorageWriteCommandQueue(processor);
  new ModelRoutingCatalog(store).ensureBootstrap('mock', 'default');
  freeBytes = 2_000;
  capacity = new RunStorageCapacityService(store, dataDir, 1_000, writes, 500, Date.now, () => freeBytes, () => 'fixture-device');
  store.transaction((db) => db.prepare(`INSERT INTO principals(id,type,name,scope,status,created_at)
    VALUES ('capacity-client','user','Capacity Client','{}','active',?)`).run(Date.now()));
  runtime = new BotRuntime(store, {
    authorizeAdministrator: () => undefined,
    maxPendingPerBot: 8,
    maxPendingGlobal: 8,
    tryReserveStorage: (db, runId) => capacity.tryReserve(db, runId),
  });
  runtime.createBot('local-admin', { id: 'capacity-bot', name: 'Capacity Bot', workspacePath: join(dataDir, 'workspace'), model: 'default' });
});

afterEach(async () => {
  await writes.close();
  store.close();
  await rm(dataDir, { recursive: true, force: true });
});

function admit(idempotencyKey: string, expectedHistoryRevision: number) {
  return runtime.admitMessage({ principalId: 'capacity-client', botId: 'capacity-bot', idempotencyKey,
    expectedHistoryRevision, content: 'bounded input' });
}

describe('persistent Run storage reservations', () => {
  it('blocks new admission at workspace stop thresholds but allows soft and inconclusive scans', () => {
    const saveStatus = (scanStatus: string) => store.transaction((db) => db.prepare(`INSERT INTO workspace_usage(
      bot_id,scanned_at,scan_status,total_bytes,file_count,directory_count,scanned_entries,largest_file_bytes,error_code)
      VALUES ('capacity-bot',?,?,0,0,0,0,0,NULL) ON CONFLICT(bot_id) DO UPDATE SET
      scanned_at=excluded.scanned_at,scan_status=excluded.scan_status`).run(Date.now(), scanStatus));

    saveStatus('soft_limit');
    const soft = admit('workspace-soft-limit', 1);
    runtime.settleRun({ runId: soft.runId, target: 'aborted' });

    saveStatus('incomplete');
    const incomplete = admit('workspace-incomplete-scan', 2);
    runtime.settleRun({ runId: incomplete.runId, target: 'aborted' });

    saveStatus('stop_threshold');
    expect(() => admit('workspace-stop-threshold', 3)).toThrow(RuntimeConflictError);
    saveStatus('over_limit');
    expect(() => admit('workspace-over-limit', 3)).toThrow(RuntimeConflictError);
    expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM runs').get()?.count))).toBe(2);
  });

  it('keeps an already reserved Run admissible after its workspace reaches the stop threshold', () => {
    const queued = admit('workspace-reserved-before-limit', 1);
    store.transaction((db) => db.prepare(`INSERT INTO workspace_usage(
      bot_id,scanned_at,scan_status,total_bytes,file_count,directory_count,scanned_entries,largest_file_bytes,error_code)
      VALUES ('capacity-bot',?,'stop_threshold',0,0,0,0,0,NULL) ON CONFLICT(bot_id) DO UPDATE SET
      scanned_at=excluded.scanned_at,scan_status=excluded.scan_status`).run(Date.now()));

    expect(store.transaction((db) => capacity.tryReserve(db, queued.runId))).toBe(true);
    expect(() => admit('workspace-new-run-blocked', 2)).toThrow(RuntimeConflictError);
  });

  it('looks up queued and active runs without scanning completed history', () => {
    for (const query of [
      "SELECT COUNT(*) FROM runs WHERE status='queued'",
      "SELECT id FROM runs WHERE status IN ('running','recovering') ORDER BY created_at,id",
    ]) {
      const plan = store.read((db) => db.prepare('EXPLAIN QUERY PLAN ' + query).all());
      expect(plan.some((row) => String(row.detail).includes('SEARCH runs USING COVERING INDEX ix_runs_status_created_id'))).toBe(true);
    }
  });

  it('reserves concurrent Run growth atomically and releases it on terminal settlement', () => {
    const first = admit('capacity-1', 1);
    expect(store.read((db) => db.prepare('SELECT reserved_bytes AS bytes FROM run_storage_reservations WHERE run_id=?').get(first.runId)))
      .toEqual({ bytes: 500 });

    freeBytes = 1_999;
    expect(() => admit('capacity-2', 2)).toThrow(RuntimeConflictError);
    expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM runs').get()?.count))).toBe(1);
    expect(capacity.snapshot()).toMatchObject({ status: 'capacity_reserved', reservedBytes: 500, activeRuns: 1, unreservedRuns: 0 });

    freeBytes = 2_000;
    const second = admit('capacity-2', 2);
    expect(store.read((db) => Number(db.prepare('SELECT SUM(reserved_bytes) AS bytes FROM run_storage_reservations').get()?.bytes))).toBe(1_000);
    expect(capacity.canReserveAnother()).toBe(false);

    runtime.settleRun({ runId: first.runId, target: 'aborted' });
    expect(store.read((db) => db.prepare('SELECT run_id AS runId,reserved_bytes AS bytes FROM run_storage_reservations').all()))
      .toEqual([{ runId: second.runId, bytes: 500 }]);
    expect(capacity.snapshot()).toMatchObject({ status: 'available', reservedBytes: 500, activeRuns: 1 });
  });

  it('backfills a missing legacy reservation on Claim before the Run becomes owned', () => {
    const queued = admit('capacity-claim', 1);
    store.transaction((db) => db.prepare('DELETE FROM run_storage_reservations WHERE run_id=?').run(queued.runId));

    const claim = runtime.claimNext('capacity-bot');

    expect(claim).toMatchObject({ runId: queued.runId, status: 'running' });
    expect(store.read((db) => db.prepare('SELECT reserved_bytes AS bytes FROM run_storage_reservations WHERE run_id=?').get(queued.runId)))
      .toEqual({ bytes: 500 });
    runtime.settleRun({ runId: queued.runId, target: 'aborted' });
    expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM run_storage_reservations').get()?.count))).toBe(0);
  });

  it('reserves a separate Bot Workspace filesystem and blocks concurrent work when its headroom is exhausted', async () => {
    const workspacePath = join(dataDir, 'workspace');
    await mkdir(workspacePath);
    let controlFreeBytes = 2_000;
    let workspaceFreeBytes = 2_000;
    capacity = new RunStorageCapacityService(store, dataDir, 1_000, writes, 500, Date.now,
      (path) => path === workspacePath ? workspaceFreeBytes : controlFreeBytes,
      (path) => path === workspacePath ? 'workspace-device' : 'control-device');

    const first = admit('separate-filesystem-1', 1);
    expect(store.read((db) => db.prepare('SELECT filesystem_device AS device,reserved_bytes AS bytes FROM workspace_storage_reservations WHERE run_id=?')
      .get(first.runId))).toEqual({ device: 'workspace-device', bytes: 500 });
    expect(capacity.snapshot()).toMatchObject({ status: 'available', reservedBytes: 500, workspaceReservedBytes: 500,
      activeRuns: 1, unreservedRuns: 0, workspaceUnreservedRuns: 0 });

    workspaceFreeBytes = 1_499;
    expect(() => admit('separate-filesystem-2', 2)).toThrow(RuntimeConflictError);
    expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM runs').get()?.count))).toBe(1);
    expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM workspace_storage_reservations').get()?.count))).toBe(1);
    expect(capacity.snapshot().status).toBe('unavailable');

    workspaceFreeBytes = 2_000;
    const second = admit('separate-filesystem-2', 2);
    expect(store.read((db) => Number(db.prepare('SELECT SUM(reserved_bytes) AS bytes FROM workspace_storage_reservations').get()?.bytes)))
      .toBe(1_000);
    runtime.settleRun({ runId: first.runId, target: 'aborted' });
    expect(store.read((db) => db.prepare('SELECT run_id AS runId,reserved_bytes AS bytes FROM workspace_storage_reservations').all()))
      .toEqual([{ runId: second.runId, bytes: 500 }]);
    expect(await capacity.reconcile()).toBe(true);
    expect(capacity.snapshot()).toMatchObject({ status: 'available', reservedBytes: 500, workspaceReservedBytes: 500,
      activeRuns: 1, unreservedRuns: 0, workspaceUnreservedRuns: 0 });
  });

  it('fails closed when the data filesystem observation or device identity is unavailable', () => {
    const failing = new RunStorageCapacityService(store, dataDir, 1_000, writes, 500, Date.now, () => null, () => 'fixture-device');
    const run = admit('capacity-unavailable', 1);
    expect(store.transaction((db) => failing.tryReserve(db, run.runId))).toBe(false);
    expect(failing.snapshot().status).toBe('unavailable');
  });

  it('fails closed on negative, fractional, non-finite, or unsafe filesystem capacity observations', () => {
    const run = admit('capacity-invalid-observation', 1);
    store.transaction((db) => db.prepare('DELETE FROM run_storage_reservations WHERE run_id=?').run(run.runId));
    for (const observed of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = new RunStorageCapacityService(store, dataDir, 1_000, writes, 500, Date.now, () => observed, () => 'fixture-device');
      expect(store.transaction((db) => invalid.tryReserve(db, run.runId))).toBe(false);
      expect(invalid.canReserveAnother()).toBe(false);
      expect(invalid.snapshot()).toMatchObject({ status: 'unavailable', freeBytes: null });
    }
    expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM run_storage_reservations WHERE run_id=?').get(run.runId)?.count))).toBe(0);
  });

  it('fails closed during reconciliation when filesystem capacity observations are invalid', async () => {
    for (const observed of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = new RunStorageCapacityService(store, dataDir, 1_000, writes, 500, Date.now, () => observed, () => 'fixture-device');

      expect(await invalid.reconcile()).toBe(false);
      expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM run_storage_reservations').get()?.count))).toBe(0);
    }
  });
});

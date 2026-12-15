import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { PersistentAlertService, registerAlertStorageCommands } from '../src/modules/ops/alerts.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { StorageWriteCommandProcessor } from '../src/modules/store/storage-write-processor.js';
import { StorageWriteCommandQueue } from '../src/modules/store/storage-write-command-queue.js';

let dataDir: string;
let store: GatewayStore | undefined;
let writes: StorageWriteCommandQueue | undefined;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-alerts-'));
  store = await GatewayStore.open(dataDir);
  const processor = new StorageWriteCommandProcessor(store);
  registerAlertStorageCommands(processor);
  writes = new StorageWriteCommandQueue(processor);
});
afterEach(async () => { await writes?.close(); writes = undefined; store?.close(); store = undefined; await rm(dataDir, { recursive: true, force: true }); });

describe('C3 persistent operational Alerts', () => {
  it('uses compact partial indexes for unknown model and usage alert scans', () => {
    const modelPlan = store!.read((db) => db.prepare(`EXPLAIN QUERY PLAN
      SELECT i.id,i.run_id FROM model_invocations i
      WHERE i.status='unknown' OR i.transport_status='unknown' ORDER BY i.id`).all()) as Array<{ detail: string }>;
    const usagePlan = store!.read((db) => db.prepare(`EXPLAIN QUERY PLAN
      SELECT u.invocation_id,i.run_id FROM usage u
      JOIN model_invocations i ON i.id=u.invocation_id
      JOIN runs r ON r.id=i.run_id
      WHERE u.usage_status='unknown' OR u.cost_status='unknown' ORDER BY u.invocation_id`).all()) as Array<{ detail: string }>;
    expect(modelPlan.some((row) => row.detail.includes('idx_model_invocations_alert_scan'))).toBe(true);
    expect(usagePlan.some((row) => row.detail.includes('idx_usage_alert_scan'))).toBe(true);
  });

  it('uses the configured global free-space reserve for storage alerts', async () => {
    const submit = vi.spyOn(writes!, 'submitCommand');
    const service = new PersistentAlertService(store!, pino({ level: 'silent' }), dataDir, writes!, 30_000, Number.MAX_SAFE_INTEGER);
    await service.reconcile();
    expect(submit).toHaveBeenCalledWith('ops.alert.reconcile', expect.any(Object), { priority: 'background' });
    expect(service.list(100).find((candidate) => candidate.kind === 'low_storage'))
      .toMatchObject({ details: { warningThresholdBytes: Number.MAX_SAFE_INTEGER } });
  });

  it('deduplicates, acknowledges with audit, and resolves a recovered manual-review Run', async () => {
    const now = Date.now();
    store!.transaction((db) => {
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('local-admin','user','Local Administrator','{}','active',?)").run(now);
      db.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,current_permission_profile_id,created_at,updated_at)
        VALUES ('alert-bot','Alert Bot','enabled',?,'mock/default','alert-profile',?,?)`).run(join(dataDir, 'workspace'), now, now);
      db.prepare(`INSERT INTO permission_profiles(id,bot_id,version,profile,created_at) VALUES ('alert-profile','alert-bot',1,'{}',?)`).run(now);
      db.prepare("UPDATE bots SET active_run_id='manual-review-run' WHERE id='alert-bot'").run();
      db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,created_at,updated_at)
        VALUES ('manual-review-run','alert-bot','alert-profile',1,1,'manual_review','interactive','{}',?,?)`).run(now, now);
    });
    const service = new PersistentAlertService(store!, pino({ level: 'silent' }), dataDir, writes!);
    await service.reconcile();
    const alert = service.list(100).find((candidate) => candidate.kind === 'manual_review_run');
    expect(alert).toMatchObject({ status: 'open', severity: 'critical', details: { runId: 'manual-review-run', botId: 'alert-bot' } });
    const alertId = alert!.id;

    const acknowledged = await service.acknowledge(alertId, 'local-admin');
    expect(acknowledged).toMatchObject({ status: 'acknowledged', acknowledgedBy: 'local-admin' });
    await service.reconcile();
    expect(service.list(100).find((candidate) => candidate.id === alertId)?.occurrences).toBe(1);
    expect(store!.read((db) => db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='ops.alert.acknowledge'").get()?.count)).toBe(1);

    store!.transaction((db) => {
      db.prepare("UPDATE runs SET status='completed',updated_at=? WHERE id='manual-review-run'").run(Date.now());
      db.prepare("UPDATE bots SET active_run_id=NULL,updated_at=? WHERE id='alert-bot'").run(Date.now());
    });
    await service.reconcile();
    expect(service.list(100).find((candidate) => candidate.id === alertId)).toMatchObject({ status: 'resolved' });
    expect(service.getSummary().resolvedCount).toBeGreaterThanOrEqual(1);
  });
});

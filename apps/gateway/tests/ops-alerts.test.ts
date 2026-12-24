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
    await service.reconcile();
    expect(submit).toHaveBeenCalledWith('ops.alert.reconcile', expect.any(Object), { priority: 'background' });
    expect(submit.mock.calls.map(([, input]) => (input as { includeUnknownUsage: boolean }).includeUnknownUsage)).toEqual([true, false]);
    expect(service.list(100).find((candidate) => candidate.kind === 'low_storage'))
      .toMatchObject({ details: { warningThresholdBytes: Number.MAX_SAFE_INTEGER } });
  });

  it('does not resolve unknown-usage alerts during a deferred usage scan', async () => {
    const now = Date.now();
    store!.transaction((db) => {
      db.prepare(`INSERT INTO alerts(id,dedup_key,kind,severity,status,title,details,first_seen_at,last_seen_at,occurrences,updated_at)
        VALUES ('usage-alert','usage:unknown:invocation','unknown_usage','warning','open','Usage needs reconciliation','{}',?,?,1,?)`)
        .run(now, now, now);
    });

    await writes!.submitCommand('ops.alert.reconcile', { now: now + 1, storageProbeSucceeded: true, includeUnknownUsage: false });

    expect(store!.read((db) => db.prepare('SELECT status FROM alerts WHERE id=?').get('usage-alert')))
      .toMatchObject({ status: 'open' });
  });

  it('opens and reopens unknown-usage alerts during a full usage scan', async () => {
    const now = Date.now();
    store!.transaction((db) => {
      db.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,current_permission_profile_id,created_at,updated_at)
        VALUES ('usage-bot','Usage Bot','enabled',?,'mock/default','usage-profile',?,?)`).run(join(dataDir, 'workspace'), now, now);
      db.prepare(`INSERT INTO permission_profiles(id,bot_id,version,profile,created_at) VALUES ('usage-profile','usage-bot',1,'{}',?)`).run(now);
      db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,created_at,updated_at)
        VALUES ('usage-run','usage-bot','usage-profile',1,1,'completed','interactive','{}',?,?)`).run(now, now);
      db.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,current_permission_profile_id,created_at,updated_at)
        VALUES ('other-bot','Usage Bot','enabled',?,'mock/default','other-profile',?,?)`).run(join(dataDir, 'other-workspace'), now, now);
      db.prepare(`INSERT INTO permission_profiles(id,bot_id,version,profile,created_at) VALUES ('other-profile','other-bot',1,'{}',?)`).run(now);
      db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,created_at,updated_at)
        VALUES ('other-run','other-bot','other-profile',1,1,'completed','interactive','{}',?,?)`).run(now, now);
      const insertInvocation = db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,created_at)
        VALUES (?, 'usage-run', ?, 'mock', 'default', 'completed', 'succeeded', ?, 'digest', '{}', ?)`);
      insertInvocation.run('reopen-invocation', 1, 'unknown', now);
      insertInvocation.run('new-invocation', 2, 'unknown', now);
      insertInvocation.run('resolved-invocation', 3, 'reported', now);
      const insertUsage = db.prepare(`INSERT INTO usage(id,invocation_id,input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_write_tokens,reasoning_tokens,cost_micros,currency,usage_status,cost_status,pricing_revision,usage_source,usage_completeness)
        VALUES (?, ?, NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'unknown','unknown',NULL,NULL,'unknown')`);
      insertUsage.run('reopen-usage', 'reopen-invocation');
      db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,created_at)
        VALUES ('other-invocation','other-run',1,'mock','default','completed','succeeded','unknown','digest','{}',?)`).run(now);
      insertUsage.run('other-usage', 'other-invocation');
      insertUsage.run('new-usage', 'new-invocation');
      db.prepare(`INSERT INTO usage(id,invocation_id,input_tokens,output_tokens,total_tokens,cost_micros,currency,usage_status,cost_status,usage_source,usage_completeness)
        VALUES ('resolved-usage','resolved-invocation',1,1,2,0,'USD','known','reconciled','provider','complete')`).run();
      db.prepare(`INSERT INTO alerts(id,dedup_key,kind,severity,status,title,details,first_seen_at,last_seen_at,occurrences,resolved_at,updated_at)
        VALUES ('resolved-usage-alert','usage:unknown:bot:usage-bot','unknown_usage','warning','resolved','Old usage alert','{}',?,?,2,?,?)`)
        .run(now, now, now, now);
      db.prepare(`INSERT INTO alerts(id,dedup_key,kind,severity,status,title,details,first_seen_at,last_seen_at,occurrences,updated_at)
        VALUES ('stale-usage-alert','usage:unknown:resolved-invocation','unknown_usage','warning','open','Recovered usage alert','{}',?,?,1,?)`)
        .run(now, now, now);
    });

    await writes!.submitCommand('ops.alert.reconcile', { now: now + 1, storageProbeSucceeded: true, includeUnknownUsage: true });

    expect(store!.read((db) => db.prepare("SELECT status,occurrences FROM alerts WHERE id='resolved-usage-alert'").get()))
      .toMatchObject({ status: 'open', occurrences: 3 });
    expect(store!.read((db) => db.prepare("SELECT json_extract(details,'$.count') AS count FROM alerts WHERE dedup_key='usage:unknown:bot:usage-bot' AND status='open'").get()))
      .toMatchObject({ count: 2 });
    expect(store!.read((db) => db.prepare("SELECT COUNT(*) AS count FROM events WHERE type='ops.alert_reopened'").get()))
      .toMatchObject({ count: 1 });
    expect(store!.read((db) => db.prepare("SELECT status FROM alerts WHERE id='stale-usage-alert'").get()))
      .toMatchObject({ status: 'resolved' });
    expect(store!.read((db) => db.prepare("SELECT COUNT(*) AS count FROM events WHERE type='ops.alert_resolved' AND payload LIKE '%stale-usage-alert%'").get()))
      .toMatchObject({ count: 1 });

    store!.transaction(db => db.prepare("UPDATE usage SET usage_status='known',cost_status='reconciled',cost_micros=0,currency='USD',input_tokens=1,output_tokens=1,total_tokens=2,usage_source='provider',usage_completeness='complete' WHERE id IN ('new-usage','reopen-usage')").run());
    await writes!.submitCommand('ops.alert.reconcile', { now: now + 2, storageProbeSucceeded: true, includeUnknownUsage: true });
    expect(store!.read(db => db.prepare("SELECT dedup_key FROM alerts WHERE kind='unknown_usage' AND status='open'").all()))
      .toEqual([{ dedup_key: 'usage:unknown:bot:other-bot' }]);
  });

  it('deduplicates, acknowledges with audit, and resolves a recovered manual-review Run', async () => {
    const now = Date.now();
    store!.transaction((db) => {
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('local-admin','user','Local Administrator','{}','active',?)").run(now);
      db.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,current_permission_profile_id,created_at,updated_at)
        VALUES ('alert-bot','Alert Bot','enabled',?,'mock/default','alert-profile',?,?)`).run(join(dataDir, 'workspace'), now, now);
      db.prepare(`INSERT INTO permission_profiles(id,bot_id,version,profile,created_at) VALUES ('alert-profile','alert-bot',1,'{}',?)`).run(now);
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

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { BudgetReconciliationService, UsageReconciliationConflictError, type UsageReconciliationInput } from '../src/modules/ops/budget-reconciliation.js';
import { StorageWriteCommandQueue } from '../src/modules/store/storage-write-command-queue.js';
import { StorageWriteCommandProcessor } from '../src/modules/store/storage-write-processor.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';

let dataDir: string;
let store: GatewayStore | undefined;

function reconcileDirect(service: BudgetReconciliationService, input: UsageReconciliationInput): Record<string, unknown> {
  return store!.transaction((db) => service.reconcileInTransaction(db, input));
}

beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-budget-reconcile-')); store = await GatewayStore.open(dataDir); });
afterEach(async () => { store?.close(); store = undefined; await rm(dataDir, { recursive: true, force: true }); });

function seedInvocation(invocationId: string, transportStatus: 'succeeded' | 'unknown' = 'succeeded'): void {
  const now = Date.now();
  store!.transaction((db) => {
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('local-admin','user','Local Administrator','{}','active',?) ON CONFLICT(id) DO NOTHING").run(now);
    db.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,current_permission_profile_id,created_at,updated_at)
      VALUES ('budget-bot','Budget Bot','enabled',?,'mock/default','budget-profile',?,?) ON CONFLICT(id) DO NOTHING`).run(join(dataDir, 'workspace'), now, now);
    db.prepare(`INSERT INTO permission_profiles(id,bot_id,version,profile,created_at)
      VALUES ('budget-profile','budget-bot',1,'{}',?) ON CONFLICT(id) DO NOTHING`).run(now);
    db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,created_at,updated_at)
      VALUES (?,'budget-bot','budget-profile',?,1,'completed','interactive','{}',?,?)`).run('run-' + invocationId, invocationId === 'unknown-transport' ? 2 : 1, now, now);
    db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,response,created_at,dispatched_at,settled_at)
      VALUES (? ,?,1,'openai-chat','test-model',? ,? ,'unknown','digest','{}',?, ?,?,?)`)
      .run(invocationId, 'run-' + invocationId, transportStatus === 'succeeded' ? 'completed' : 'unknown', transportStatus,
        transportStatus === 'succeeded' ? '{"text":"response"}' : null, now, now, now);
    db.prepare(`INSERT INTO usage(id,invocation_id,usage_status) VALUES (?,?,'unknown')`).run('usage-' + invocationId, invocationId);
    db.prepare(`INSERT INTO budget_reservations(id,invocation_id,reserved_micros,currency,status,created_at,settled_at)
      VALUES (?, ?, 10000,'USD','unknown',?,?)`).run('reservation-' + invocationId, invocationId, now, now);
    db.prepare("INSERT INTO logical_models(id,display_name,enabled,required_capabilities,created_at,updated_at) VALUES ('reconcile-model','Reconcile',1,'[]',?,?) ON CONFLICT(id) DO NOTHING").run(now,now);
    db.prepare("INSERT INTO routing_policies(logical_model_id,strategy,max_attempts,preserve_affinity,policy,updated_at) VALUES ('reconcile-model','priority',2,1,'{}',?) ON CONFLICT(logical_model_id) DO NOTHING").run(now);
    db.prepare("INSERT INTO channels(id,name,protocol,enabled,priority,weight,timeout_ms,retry_policy,current_revision,created_at,updated_at) VALUES ('reconcile-channel','Reconcile','mock',1,1,1,60000,'{}',1,?,?) ON CONFLICT(id) DO NOTHING").run(now,now);
    db.prepare("INSERT INTO channel_revisions(channel_id,revision,protocol,base_url,adapter_config,created_at) VALUES ('reconcile-channel',1,'mock','mock://local','{}',?) ON CONFLICT(channel_id,revision) DO NOTHING").run(now);
    db.prepare("INSERT INTO channel_health(channel_id,state,updated_at) VALUES ('reconcile-channel','healthy',?) ON CONFLICT(channel_id) DO NOTHING").run(now);
    db.prepare("INSERT INTO channel_models(id,channel_id,channel_revision,logical_model_id,upstream_model_id,enabled,priority,weight,capabilities,created_at,updated_at) VALUES ('reconcile-channel-model','reconcile-channel',1,'reconcile-model','mock/reconcile',1,1,1,'{\"supported\":[\"text\"]}',?,?) ON CONFLICT(id) DO NOTHING").run(now,now);
    db.prepare(`INSERT INTO model_attempts(id,invocation_id,attempt_number,channel_id,channel_revision,channel_model_id,upstream_model_id,status,transport_status,request_digest,request_snapshot,reserved_micros,created_at,started_at,settled_at)
      VALUES (?, ?, 1, 'reconcile-channel',1,'reconcile-channel-model','mock/reconcile',? ,? ,?,'{}',10000, ?,?,?)`)
      .run('reconcile-attempt-' + invocationId, invocationId, transportStatus === 'succeeded' ? 'succeeded' : 'failed', transportStatus,
        'b'.repeat(64), now, now, now);
    db.prepare(`INSERT INTO model_attempt_usage(attempt_id,logical_model_id,channel_id,channel_revision,channel_model_id,upstream_model_id,
      usage_status,cost_status,usage_completeness,recorded_at) VALUES (?,'reconcile-model','reconcile-channel',1,'reconcile-channel-model','mock/reconcile','unknown','unknown','unknown',?)`)
      .run('reconcile-attempt-' + invocationId, now);
  });
}

function seedMultiAttemptInvocation(invocationId: string): void {
  seedInvocation(invocationId);
  const now = Date.now();
  store!.transaction((db) => {
    db.prepare('DELETE FROM model_attempt_usage WHERE attempt_id=?').run('reconcile-attempt-' + invocationId);
    db.prepare('DELETE FROM model_attempts WHERE invocation_id=?').run(invocationId);
    for (const [attemptNumber, attemptId, status] of [[1,'reconcile-attempt-1','failed'],[2,'reconcile-attempt-2','succeeded']] as const) {
      db.prepare(`INSERT INTO model_attempts(id,invocation_id,attempt_number,channel_id,channel_revision,channel_model_id,upstream_model_id,status,transport_status,request_digest,request_snapshot,reserved_micros,created_at,started_at,settled_at)
        VALUES (?, ?, ?, 'reconcile-channel',1,'reconcile-channel-model','mock/reconcile',?,'succeeded',?,'{}',?, ?,?,?)`)
        .run(attemptId,invocationId,attemptNumber,status,'b'.repeat(64),attemptNumber===1?4000:6000,now,now,now);
      db.prepare(`INSERT INTO model_attempt_usage(attempt_id,logical_model_id,channel_id,channel_revision,channel_model_id,upstream_model_id,
        usage_status,cost_status,usage_completeness,recorded_at) VALUES (?,'reconcile-model','reconcile-channel',1,'reconcile-channel-model','mock/reconcile','unknown','unknown','unknown',?)`)
        .run(attemptId,now);
    }
  });
}

describe('C3 budget usage reconciliation', () => {
  it('commits reconciliation, audit, event, and ledger through the command processor', async () => {
    seedInvocation('queued-reconciliation');
    const service = new BudgetReconciliationService(store!);
    const attemptSchema = z.strictObject({
      attemptId: z.string().min(1), inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative(),
      costMicros: z.number().int().nonnegative(), currency: z.string(),
    });
    const inputSchema = z.strictObject({
      invocationId: z.string().min(1), principalId: z.string().min(1), expectedRevision: z.number().int().nonnegative(),
      inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative(), costMicros: z.number().int().nonnegative(),
      currency: z.string(), evidenceRef: z.string(), reason: z.string(), attempts: z.array(attemptSchema).optional(),
    });
    const processor = new StorageWriteCommandProcessor(store!);
    processor.register('model.usage.reconcile', (value) => inputSchema.parse(value),
      (database, input) => service.reconcileInTransaction(database, input));
    const queue = new StorageWriteCommandQueue(processor);
    const result = await queue.submitCommand('model.usage.reconcile', {
      invocationId: 'queued-reconciliation', principalId: 'local-admin', expectedRevision: 0,
      inputTokens: 120, outputTokens: 45, costMicros: 800, currency: 'usd',
      evidenceRef: 'provider-export:queued-row', reason: 'Validated usage through the async command boundary.',
    });
    expect(result.result).toMatchObject({ revision: 1, invocationId: 'queued-reconciliation', costStatus: 'reconciled', currency: 'USD' });
    expect(result.eventCursor).toMatchObject({ eventId: expect.any(Number) });
    await queue.close();
    store!.close();
    store = undefined;

    const reopened = await GatewayStore.open(dataDir);
    try {
      expect(reopened.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM usage_reconciliations WHERE invocation_id=?').get('queued-reconciliation')?.count))).toBe(1);
      expect(reopened.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='model.usage.reconcile' AND run_id='run-queued-reconciliation'").get()?.count))).toBe(1);
      expect(reopened.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM events WHERE type='ops.usage_reconciled' AND run_id='run-queued-reconciliation'").get()?.count))).toBe(1);
      expect(reopened.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM storage_commit_ledger WHERE operation='model.usage.reconcile'").get()?.count))).toBe(1);
      expect(reopened.read((db) => db.prepare('SELECT status FROM budget_reservations WHERE invocation_id=?').get('queued-reconciliation')))
        .toEqual({ status: 'settled' });
    } finally { reopened.close(); }
  });

  it('settles only completed provider responses and keeps correction history append-only', () => {
    seedInvocation('invocation-1');
    seedInvocation('unknown-transport', 'unknown');
    const service = new BudgetReconciliationService(store!);
    const first = reconcileDirect(service, {
      invocationId: 'invocation-1', principalId: 'local-admin', expectedRevision: 0,
      inputTokens: 120, outputTokens: 45, costMicros: 800, currency: 'usd',
      evidenceRef: 'provider-export:row-42', reason: 'Matched the provider usage export.',
    });
    expect(first).toMatchObject({ revision: 1, usageStatus: 'known', costStatus: 'reconciled', currency: 'USD', totalTokens: 165 });
    expect(store!.read((db) => db.prepare('SELECT status FROM budget_reservations WHERE invocation_id=?').get('invocation-1')))
      .toEqual({ status: 'settled' });
    expect(store!.read((db) => db.prepare('SELECT status,transport_status,usage_status FROM model_invocations WHERE id=?').get('invocation-1')))
      .toEqual({ status: 'completed', transport_status: 'succeeded', usage_status: 'reported' });

    const correction = reconcileDirect(service, {
      invocationId: 'invocation-1', principalId: 'local-admin', expectedRevision: 1,
      inputTokens: 120, outputTokens: 46, costMicros: 820, currency: 'USD',
      evidenceRef: 'provider-export:corrected-row-42', reason: 'Corrected export includes the final output token count.',
    });
    expect(correction).toMatchObject({ revision: 2, outputTokens: 46, costMicros: 820 });
    expect(store!.read((db) => db.prepare('SELECT revision,supersedes_reconciliation_id,output_tokens,cost_micros FROM usage_reconciliations WHERE invocation_id=? ORDER BY revision').all('invocation-1')))
      .toMatchObject([
        { revision: 1, supersedes_reconciliation_id: null, output_tokens: 45, cost_micros: 800 },
        { revision: 2, output_tokens: 46, cost_micros: 820 },
      ]);
    expect(store!.read((db) => db.prepare('SELECT output_tokens,cost_micros,cost_status FROM usage WHERE invocation_id=?').get('invocation-1')))
      .toEqual({ output_tokens: 46, cost_micros: 820, cost_status: 'reconciled' });
    expect(store!.read((db) => db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='model.usage.reconcile'").get()?.count)).toBe(2);

    expect(() => reconcileDirect(service, {
      invocationId: 'invocation-1', principalId: 'local-admin', expectedRevision: 1,
      inputTokens: 120, outputTokens: 46, costMicros: 820, currency: 'USD',
      evidenceRef: 'stale', reason: 'Stale revision must not overwrite current reconciliation.',
    })).toThrow(UsageReconciliationConflictError);
    expect(() => reconcileDirect(service, {
      invocationId: 'unknown-transport', principalId: 'local-admin', expectedRevision: 0,
      inputTokens: 120, outputTokens: 45, costMicros: 800, currency: 'USD',
      evidenceRef: 'provider-export:unknown', reason: 'Transport result is unknown.',
    })).toThrow(UsageReconciliationConflictError);
    expect(store!.read((db) => db.prepare('SELECT status FROM budget_reservations WHERE invocation_id=?').get('unknown-transport')))
      .toEqual({ status: 'unknown' });
  });

  it('requires complete per-Attempt accounting and reconciles each retry atomically', () => {
    seedMultiAttemptInvocation('multi-attempt');
    store!.transaction((db) => db.prepare(`UPDATE model_attempt_usage SET input_tokens=60,output_tokens=35,total_tokens=95,cost_micros=100,currency='USD',
      usage_status='known',cost_status='estimated',usage_source='provider',usage_completeness='complete' WHERE attempt_id='reconcile-attempt-2'`).run());
    const service = new BudgetReconciliationService(store!);
    const shared = {
      invocationId: 'multi-attempt', principalId: 'local-admin', expectedRevision: 0,
      inputTokens: 120, outputTokens: 45, costMicros: 900, currency: 'USD',
      evidenceRef: 'provider-export:multi-attempt', reason: 'Allocated the invoice across both provider requests.',
    };
    expect(() => reconcileDirect(service, shared)).toThrow(/every attempt/i);
    expect(() => reconcileDirect(service, { ...shared, attempts: [
      { attemptId: 'reconcile-attempt-1', inputTokens: 60, outputTokens: 10, costMicros: 300, currency: 'USD' },
    ] })).toThrow(/each persisted attempt/i);
    expect(() => reconcileDirect(service, { ...shared, attempts: [
      { attemptId: 'reconcile-attempt-1', inputTokens: 60, outputTokens: 10, costMicros: 300, currency: 'USD' },
      { attemptId: 'reconcile-attempt-2', inputTokens: 60, outputTokens: 35, costMicros: 500, currency: 'USD' },
    ] })).toThrow(/sum of its attempt entries/i);

    const result = reconcileDirect(service, { ...shared, attempts: [
      { attemptId: 'reconcile-attempt-1', inputTokens: 60, outputTokens: 10, costMicros: 350, currency: 'USD' },
      { attemptId: 'reconcile-attempt-2', inputTokens: 60, outputTokens: 35, costMicros: 550, currency: 'USD' },
    ] });
    expect(result).toMatchObject({ revision: 1, inputTokens: 120, outputTokens: 45, costMicros: 900, usageStatus: 'known', costStatus: 'reconciled' });
    expect(store!.read((db) => db.prepare(`SELECT attempt_id,input_tokens,output_tokens,cost_micros,currency,cost_status
      FROM model_attempt_usage WHERE attempt_id LIKE 'reconcile-attempt-%' ORDER BY attempt_id`).all()))
      .toEqual([
        { attempt_id: 'reconcile-attempt-1', input_tokens: 60, output_tokens: 10, cost_micros: 350, currency: 'USD', cost_status: 'reconciled' },
        { attempt_id: 'reconcile-attempt-2', input_tokens: 60, output_tokens: 35, cost_micros: 550, currency: 'USD', cost_status: 'reconciled' },
      ]);
    expect(store!.read((db) => db.prepare('SELECT status FROM budget_reservations WHERE invocation_id=?').get('multi-attempt')))
      .toEqual({ status: 'settled' });
    const audit = store!.read((db) => db.prepare("SELECT payload FROM audit_log WHERE action='model.usage.reconcile' AND run_id='run-multi-attempt'").get()) as { payload: string };
    expect(JSON.parse(audit.payload).attempts).toHaveLength(2);
  });
});

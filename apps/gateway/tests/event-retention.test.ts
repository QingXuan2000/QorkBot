import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, generateKeyPairSync, sign as signBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { StorageWriteCommandQueue } from '../src/modules/store/storage-write-command-queue.js';
import { EventRetentionService, readEventRetentionFloor } from '../src/modules/ops/event-retention.js';
import { TestBotRuntime as BotRuntime } from './helpers/bot-runtime.js';
import { TestModelRoutingCatalog as ModelRoutingCatalog } from './helpers/model-routing.js';
import { closeExecution, recordSupervisorEvidence, registerExecutionAnchor, revokeLaunchAuthorization } from '../src/modules/execution/registry.js';
import { importExecutionReceipt } from '../src/modules/execution/receipts.js';
import { createReadOnlySandboxProfile } from '../src/modules/execution/sandbox-profile.js';
import { canonicalJson } from '../src/supervisor/evidence.js';

let dataDir: string;
let store: GatewayStore | undefined;

afterEach(async () => {
  store?.close();
  store = undefined;
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

describe('streaming event retention', () => {
  it('queues periodic retention behind critical writes', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-event-retention-priority-'));
    store = await GatewayStore.open(dataDir);
    const submit = vi.spyOn(StorageWriteCommandQueue.prototype, 'submitCommand');
    const service = new EventRetentionService(store, pino({ level: 'silent' }), 7 * 86_400_000);
    try {
      await service.reconcile();
      expect(submit).toHaveBeenCalledWith('ops.event_retention.reconcile', expect.any(Object), { priority: 'background' });
    } finally {
      await service.stop();
      submit.mockRestore();
    }
  });

  it('uses the event timestamp index for retention candidate scans', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-event-retention-index-'));
    store = await GatewayStore.open(dataDir);
    const plans = store.read((db) => [
      db.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM events WHERE created_at < ? LIMIT 1').all(Date.now()),
      db.prepare('EXPLAIN QUERY PLAN SELECT id FROM job_runs WHERE created_at < ? ORDER BY created_at,id LIMIT 500').all(Date.now()),
      db.prepare('EXPLAIN QUERY PLAN SELECT id FROM tool_calls WHERE updated_at < ? ORDER BY updated_at,id LIMIT 500').all(Date.now()),
    ] as Array<Array<{ detail: string }>>);

    expect(plans[0]?.some((entry) => entry.detail.includes('SEARCH events USING COVERING INDEX ix_events_created_at_id'))).toBe(true);
    expect(plans[1]?.some((entry) => entry.detail.includes('ix_job_runs_created_at_id'))).toBe(true);
    expect(plans[2]?.some((entry) => entry.detail.includes('ix_tool_calls_updated_at_id'))).toBe(true);
  });

  it('prunes old events in bounded batches, persists the cursor floor, and leaves recent events', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-event-retention-'));
    store = await GatewayStore.open(dataDir);
    const now = 1_800_000_000_000;
    store.transaction((db) => {
      const insert = db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (NULL,NULL,'ops.test',?,?)");
      for (let index = 0; index < 501; index += 1) insert.run('{}', now - 8 * 86_400_000);
      insert.run('{}', now - 1_000);
    });
    const service = new EventRetentionService(store, pino({ level: 'silent' }), 7 * 86_400_000, 60_000, () => now);

    await service.reconcile();
    expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM events').get()?.count))).toBe(2);
    expect(readEventRetentionFloor(store)).toBe(500);
    await service.reconcile();
    expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM events').get()?.count))).toBe(1);
    expect(readEventRetentionFloor(store)).toBe(501);

    store.transaction((db) => db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (NULL,NULL,'ops.test','{}',?)").run(now - 8 * 86_400_000));
    store.transitionSystemMode('paused');
    await service.reconcile();
    expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM events').get()?.count))).toBe(3);
    await service.stop();
  });

  it('retains old events attached to a nonterminal Run', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-event-run-retention-'));
    store = await GatewayStore.open(dataDir);
    const now = 1_800_000_000_000;
    new ModelRoutingCatalog(store, () => now).ensureBootstrap('mock', 'default');
    store.transaction((db) => db.prepare(`INSERT INTO principals(id,type,name,scope,status,created_at)
      VALUES ('retention-client','user','Retention Client',?,'active',?)`)
      .run(JSON.stringify({ roles: ['client'], botIds: ['retention-bot'] }), now));
    const runtime = new BotRuntime(store, { authorizeAdministrator: () => undefined, now: () => now });
    runtime.createBot('local-admin', { id: 'retention-bot', name: 'Retention Bot', workspacePath: join(dataDir, 'workspace'), model: 'default' });
    const run = runtime.admitMessage({ principalId: 'retention-client', botId: 'retention-bot', idempotencyKey: 'retention-run', expectedHistoryRevision: 1, content: 'Keep my active event' });
    store.transaction((db) => {
      db.prepare('UPDATE events SET created_at=? WHERE run_id=?').run(now - 8 * 86_400_000, run.runId);
      db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (NULL,NULL,'ops.old','{}',?)").run(now - 8 * 86_400_000);
    });
    const service = new EventRetentionService(store, pino({ level: 'silent' }), 7 * 86_400_000, 60_000, () => now);

    await service.reconcile();

    expect(store.read((db) => db.prepare('SELECT type FROM events WHERE run_id=?').all(run.runId))).toEqual([{ type: 'run.admitted' }]);
    expect(store.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM events WHERE type='ops.old'").get()?.count))).toBe(0);
    await service.stop();
  });

  it('prunes settled scheduled Job Runs after 30 days while preserving manual idempotency records', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-job-run-retention-'));
    store = await GatewayStore.open(dataDir);
    const now = 1_800_000_000_000;
    new ModelRoutingCatalog(store, () => now).ensureBootstrap('mock', 'default');
    const runtime = new BotRuntime(store, { authorizeAdministrator: () => undefined, now: () => now });
    const bot = runtime.createBot('local-admin', { id: 'job-retention-bot', name: 'Job Retention Bot', workspacePath: join(dataDir, 'workspace'), model: 'default' });
    const old = now - 31 * 86_400_000;
    const digest = 'a'.repeat(64);
    store.transaction((db) => {
      db.prepare(`INSERT INTO principals(id,type,name,scope,status,created_at)
        VALUES ('job-retention-admin','user','Job Retention Admin','{}','active',?)`).run(old);
      db.prepare(`INSERT INTO jobs(id,bot_id,name,job_type,status,revision,interval_ms,next_run_at,missed_trigger_policy,overlap_policy,
        max_pending_runs,trigger_policy,created_at,updated_at) VALUES ('job-retention','job-retention-bot','Retention Job','interval','enabled',1,
        60000,?,'skip','skip',1,'{"content":"scheduled"}',?,?)`).run(now, old, old);
      const addRun = db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,
        trigger_snapshot,created_at,updated_at) VALUES (?,? ,?,? ,1,'completed','job','{}',?,?)`);
      addRun.run('scheduled-old-run', bot.id, bot.currentPermissionProfileId, 1, old, old);
      addRun.run('manual-old-run', bot.id, bot.currentPermissionProfileId, 2, old, old);
      const addJobRun = db.prepare(`INSERT INTO job_runs(id,bot_id,job_id,run_id,job_revision,dedup_key,scheduled_occurrence,created_at,
        manual_principal_id,manual_idempotency_digest,request_digest) VALUES (?,?, 'job-retention',?,1,?,?, ?,?,?,?)`);
      addJobRun.run('scheduled-old-job-run', bot.id, 'scheduled-old-run', '1:' + String(old), old, old, null, null, null);
      addJobRun.run('manual-old-job-run', bot.id, 'manual-old-run', 'manual:' + digest, old, old, 'job-retention-admin', digest, digest);
      db.prepare('UPDATE runs SET job_run_id=? WHERE id=?').run('scheduled-old-job-run', 'scheduled-old-run');
      db.prepare('UPDATE runs SET job_run_id=? WHERE id=?').run('manual-old-job-run', 'manual-old-run');
      const addInvocation = db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,
        request_digest,request_snapshot,created_at) VALUES (?, ?, 1, 'mock', 'default', 'completed', 'succeeded', 'unknown', ?, '{}', ?)`);
      addInvocation.run('unreferenced-output-invocation', 'scheduled-old-run', digest, old);
      addInvocation.run('referenced-output-invocation', 'manual-old-run', digest, old);
      const addToolCall = db.prepare(`INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,ordinal,tool_name,arguments,request_digest,
        status,idempotency_class,logical_result,created_at,updated_at) VALUES (?,?,?,?,1,'mock.echo','{}',?,'failed','read_only',?,?,?)`);
      addToolCall.run('unreferenced-output-call', bot.id, 'scheduled-old-run', 'unreferenced-output-invocation', digest, '{"output":"old"}', old, old);
      addToolCall.run('referenced-output-call', bot.id, 'manual-old-run', 'referenced-output-invocation', digest, '{"output":"keep"}', old, old);
      db.prepare(`INSERT INTO messages(id,bot_id,run_id,tool_call_id,message_ordinal,role,source,content,visibility,content_trust,
        instruction_authority,provenance,created_at) VALUES ('referenced-output-message',?, 'manual-old-run','referenced-output-call',1,
        'tool','tool_reference',NULL,'staged','untrusted','data','[]',?)`).run(bot.id, old);
    });
    const service = new EventRetentionService(store, pino({ level: 'silent' }), 7 * 86_400_000, 60_000, () => now);

    await service.reconcile();

    expect(store.read((db) => db.prepare('SELECT id FROM job_runs ORDER BY id').all())).toEqual([{ id: 'manual-old-job-run' }]);
    expect(store.read((db) => db.prepare("SELECT id,job_run_id AS jobRunId FROM runs WHERE id IN ('scheduled-old-run','manual-old-run') ORDER BY id").all()))
      .toEqual([{ id: 'manual-old-run', jobRunId: 'manual-old-job-run' }, { id: 'scheduled-old-run', jobRunId: null }]);
    expect(store.read((db) => db.prepare("SELECT id,logical_result AS logicalResult FROM tool_calls ORDER BY id").all()))
      .toEqual([{ id: 'referenced-output-call', logicalResult: '{"output":"keep"}' }, { id: 'unreferenced-output-call', logicalResult: null }]);
    await service.stop();
  });

  it('retains terminal Run events with an unresolved Recovery Review or pending Approval', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-event-recovery-retention-'));
    store = await GatewayStore.open(dataDir);
    const now = 1_800_000_000_000;
    const old = now - 8 * 86_400_000;
    new ModelRoutingCatalog(store, () => now).ensureBootstrap('mock', 'default');
    const runtime = new BotRuntime(store, { authorizeAdministrator: () => undefined, now: () => now });
    const bot = runtime.createBot('local-admin', { id: 'recovery-retention-bot', name: 'Recovery Retention Bot', workspacePath: join(dataDir, 'workspace'), model: 'default' });
    store.transaction((db) => {
      db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,created_at,updated_at)
        VALUES ('review-run',?,?,1,1,'completed','interactive','{}',?,?)`).run(bot.id, bot.currentPermissionProfileId, old, old);
      db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,created_at)
        VALUES ('review-invocation','review-run',1,'mock','default','completed','succeeded','unknown',?,'{}',?)`).run('b'.repeat(64), old);
      db.prepare(`INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,ordinal,tool_name,arguments,request_digest,status,idempotency_class,created_at,updated_at)
        VALUES ('review-call',?,'review-run','review-invocation',1,'mock.echo','{}',?,'awaiting_approval','read_only',?,?)`)
        .run(bot.id, 'c'.repeat(64), old, old);
      db.prepare(`INSERT INTO approvals(id,bot_id,run_id,tool_call_id,permission_profile_id,permission_profile_version,request_digest,status,created_at,deadline_at)
        VALUES ('review-approval',?,'review-run','review-call',?,1,?,'pending',?,?)`)
        .run(bot.id, bot.currentPermissionProfileId, 'c'.repeat(64), old, old + 60_000);
      db.prepare(`INSERT INTO recovery_reviews(id,bot_id,run_id,status,reason_code,details_json,opened_at,updated_at)
        VALUES ('review-open',?,'review-run','open','fixture_review','{}',?,?)`).run(bot.id, old, old);
      db.prepare(`INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,'review-run','run.settled','{}',?)`).run(bot.id, old);
    });
    const service = new EventRetentionService(store, pino({ level: 'silent' }), 7 * 86_400_000, 60_000, () => now);

    await service.reconcile();

    expect(store.read((db) => db.prepare("SELECT type FROM events WHERE run_id='review-run'").all())).toEqual([{ type: 'run.settled' }]);
    await service.stop();
  });

  it('retains terminal Run events while an Execution Anchor is unresolved', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-event-execution-retention-'));
    store = await GatewayStore.open(dataDir);
    const now = 1_800_000_000_000;
    const old = now - 8 * 86_400_000;
    new ModelRoutingCatalog(store, () => now).ensureBootstrap('mock', 'default');
    const runtime = new BotRuntime(store, { authorizeAdministrator: () => undefined, now: () => now });
    const bot = runtime.createBot('local-admin', { id: 'execution-retention-bot', name: 'Execution Retention Bot', workspacePath: join(dataDir, 'workspace'), model: 'default' });
    const runId = 'execution-retention-run';
    const callId = 'execution-retention-call';
    const invocationId = 'execution-retention-invocation';
    const requestDigest = 'd'.repeat(64);
    store.transaction((db) => {
      db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,
        input_snapshot,deadline_at,created_at,updated_at) VALUES (?,?,?,1,1,'running','interactive','{}','{}',?,?,?)`)
        .run(runId, bot.id, bot.currentPermissionProfileId, now + 60_000, old, old);
      db.prepare('UPDATE bots SET active_run_id=? WHERE id=?').run(runId, bot.id);
      db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,created_at)
        VALUES (?, ?,1,'mock','default','completed','succeeded','unknown',?,'{}',?)`).run(invocationId, runId, requestDigest, old);
      db.prepare(`INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,ordinal,tool_name,arguments,request_digest,status,idempotency_class,created_at,updated_at)
        VALUES (?,?,?, ?,1,'read','{"path":"README.md"}',?,'intent_committed','read_only',?,?)`)
        .run(callId, bot.id, runId, invocationId, requestDigest, old, old);
      db.prepare(`INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,'execution.pending','{}',?)`).run(bot.id, runId, old);
    });
    const sandbox = createReadOnlySandboxProfile();
    const keys = generateKeyPairSync('ed25519');
    const executionId = 'retention-execution';
    const workerIdentity = 'retention-worker';
    registerExecutionAnchor(store, {
      executionId, requestId: 'retention-execution-request', botId: bot.id, toolCallId: callId, workerIdentity,
      purpose: 'tool_attempt', attemptOrdinal: 1, permissionProfileId: bot.currentPermissionProfileId,
      effectiveProfile: { ...sandbox.profile }, effectiveProfileDigest: sandbox.effectiveProfileDigest,
      permissionDigest: 'a'.repeat(64), sandboxProfileDigest: sandbox.sandboxProfileDigest,
      anchor: { deploymentId: 'retention-deployment', executionId, backend: 'fixture', hostBootId: 'retention-boot',
        resourceGroupKey: 'retention-resource', workerIdentity,
        supervisorPublicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') },
      latestStartAt: now + 1_000, executionDeadlineAt: now + 50_000, now,
    });
    store.transaction((db) => {
      db.prepare("UPDATE runs SET status='completed' WHERE id=?").run(runId);
      db.prepare('UPDATE bots SET active_run_id=NULL WHERE id=?').run(bot.id);
    });
    const service = new EventRetentionService(store, pino({ level: 'silent' }), 7 * 86_400_000, 60_000, () => now);

    await service.reconcile();

    expect(store.read((db) => db.prepare('SELECT type FROM events WHERE run_id=?').all(runId))).toEqual([{ type: 'execution.pending' }]);
    await service.stop();
  });

  it('retains terminal Run events while a verified Execution Receipt awaits adoption and Spool cleanup', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-event-receipt-retention-'));
    store = await GatewayStore.open(dataDir);
    const now = 1_800_000_000_000;
    const old = now - 8 * 86_400_000;
    new ModelRoutingCatalog(store, () => now).ensureBootstrap('mock', 'default');
    const runtime = new BotRuntime(store, { authorizeAdministrator: () => undefined, now: () => now });
    const bot = runtime.createBot('local-admin', { id: 'receipt-retention-bot', name: 'Receipt Retention Bot', workspacePath: join(dataDir, 'workspace'), model: 'default' });
    const runId = 'receipt-retention-run';
    const callId = 'receipt-retention-call';
    const invocationId = 'receipt-retention-invocation';
    const requestDigest = 'e'.repeat(64);
    store.transaction((db) => {
      db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,
        input_snapshot,deadline_at,created_at,updated_at) VALUES (?,?,?,1,1,'running','interactive','{}','{}',?,?,?)`)
        .run(runId, bot.id, bot.currentPermissionProfileId, now + 60_000, old, old);
      db.prepare('UPDATE bots SET active_run_id=? WHERE id=?').run(runId, bot.id);
      db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,created_at)
        VALUES (?, ?,1,'mock','default','completed','succeeded','unknown',?,'{}',?)`).run(invocationId, runId, requestDigest, old);
      db.prepare(`INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,ordinal,tool_name,arguments,request_digest,status,idempotency_class,created_at,updated_at)
        VALUES (?,?,?, ?,1,'read','{"path":"README.md"}',?,'intent_committed','read_only',?,?)`)
        .run(callId, bot.id, runId, invocationId, requestDigest, old, old);
      db.prepare(`INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,'execution.receipt_pending','{}',?)`).run(bot.id, runId, old);
    });
    const sandbox = createReadOnlySandboxProfile();
    const keys = generateKeyPairSync('ed25519');
    const supervisorPublicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const executionId = 'receipt-retention-execution';
    const workerIdentity = 'receipt-retention-worker';
    const resourceGroupKey = 'receipt-retention-resource';
    registerExecutionAnchor(store, {
      executionId, requestId: 'receipt-retention-request', botId: bot.id, toolCallId: callId, workerIdentity,
      purpose: 'tool_attempt', attemptOrdinal: 1, permissionProfileId: bot.currentPermissionProfileId,
      effectiveProfile: { ...sandbox.profile }, effectiveProfileDigest: sandbox.effectiveProfileDigest,
      permissionDigest: 'f'.repeat(64), sandboxProfileDigest: sandbox.sandboxProfileDigest,
      anchor: { deploymentId: 'retention-deployment', executionId, backend: 'fixture', hostBootId: 'retention-boot',
        resourceGroupKey, workerIdentity, supervisorPublicKey },
      latestStartAt: now + 1_000, executionDeadlineAt: now + 50_000, now,
    });
    revokeLaunchAuthorization(store, executionId);
    const closure = { executionId, resourceGroupKey, workerIdentity, authorizationInvalidated: true, noPendingLaunchActions: true,
      resourcesClosed: true, systemdUnitInactive: true, processStopped: true };
    for (const [evidenceType, createdAt] of [['launch_gate_closed', now + 1], ['resource_group_closed', now + 2]] as const) {
      const signature = signBytes(null, Buffer.from(canonicalJson({ version: 1, executionId, evidenceType, createdAt, payload: closure })), keys.privateKey).toString('base64');
      recordSupervisorEvidence(store, executionId, { evidenceType, payload: closure, signature, now: createdAt });
    }
    closeExecution(store, executionId, { outcome: 'not_started', effectStatus: 'none', now: now + 3 });
    const anchorIdentity = store.read((db) => db.prepare('SELECT anchor_identity AS anchorIdentity FROM execution_instances WHERE id=?').get(executionId)?.anchorIdentity);
    const evidenceReferences = store.read((db) => (db.prepare("SELECT id FROM execution_evidence WHERE execution_id=? AND source='supervisor' ORDER BY evidence_type")
      .all(executionId) as Array<{ id: string }>).map((row) => row.id));
    const unsigned = {
      version: 1 as const, executionId, requestId: 'receipt-retention-request',
      anchorDigest: createHash('sha256').update(canonicalJson(JSON.parse(String(anchorIdentity)))).digest('hex'),
      profileDigest: sandbox.effectiveProfileDigest, outcome: 'not_started' as const, effectStatus: 'none' as const,
      resultDigest: createHash('sha256').update('null').digest('hex'), evidenceReferences, createdAt: now + 4,
    };
    const signature = signBytes(null, Buffer.from(canonicalJson(unsigned)), keys.privateKey).toString('base64');
    expect(importExecutionReceipt(store, { ...unsigned, signature }, now + 5).replayed).toBe(false);
    store.transaction((db) => {
      db.prepare("UPDATE runs SET status='completed' WHERE id=?").run(runId);
      db.prepare('UPDATE bots SET active_run_id=NULL WHERE id=?').run(bot.id);
    });
    const service = new EventRetentionService(store, pino({ level: 'silent' }), 7 * 86_400_000, 60_000, () => now + 6);

    await service.reconcile();

    expect(store.read((db) => db.prepare('SELECT type FROM events WHERE run_id=?').all(runId))).toEqual([{ type: 'execution.receipt_pending' }]);
    await service.stop();
  });

  it('prunes expired Idempotency keys, Provider State, and old operation ledger rows while keeping live records', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-operational-retention-'));
    store = await GatewayStore.open(dataDir);
    const now = 1_800_000_000_000;
    const old = now - 8 * 86_400_000;
    new ModelRoutingCatalog(store, () => now).ensureBootstrap('mock', 'default');
    store.transaction((db) => {
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('local-admin','user','Local Administrator','{}','active',?)").run(now);
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('retention-client','user','Retention Client',?,'active',?)")
        .run(JSON.stringify({ roles: ['client'], botIds: ['retention-bot'] }), now);
    });
    const runtime = new BotRuntime(store, { authorizeAdministrator: () => undefined, now: () => now });
    const bot = runtime.createBot('local-admin', { id: 'retention-bot', name: 'Retention Bot', workspacePath: join(dataDir, 'workspace'), model: 'default' });
    const admitted = runtime.admitMessage({ principalId: 'retention-client', botId: bot.id, idempotencyKey: 'retention-live', expectedHistoryRevision: 1, content: 'Keep my live key' });
    const digest = 'a'.repeat(64);
    store.transaction((db) => {
      const channel = db.prepare("SELECT channel_id AS channelId,revision,protocol FROM channel_revisions WHERE protocol='mock' ORDER BY channel_id,revision LIMIT 1")
        .get() as { channelId: string; revision: number; protocol: string };
      db.prepare(`INSERT INTO idempotency_keys(id,principal_id,operation,resource_scope,idempotency_key,request_digest,response_reference,created_at,expires_at)
        VALUES ('expired-key','retention-client','run.admit','retention-bot','expired-key',?,'expired-run',?,?)`).run(digest, old, old + 1_000);
      db.prepare(`INSERT INTO storage_commit_ledger(operation_id,operation,payload_sha256,result_json,committed_at)
        VALUES ('ledger-old','runtime.admit',?,'{}',?)`).run(digest, old);
      db.prepare(`INSERT INTO storage_commit_ledger(operation_id,operation,payload_sha256,result_json,committed_at)
        VALUES ('ledger-recent','runtime.admit',?,'{}',?)`).run(digest, now - 1_000);
      const insertLedger = db.prepare(`INSERT INTO storage_commit_ledger(operation_id,operation,payload_sha256,result_json,committed_at)
        VALUES (?,'runtime.admit',?,'{}',?)`);
      for (let index = 0; index < 10_000; index += 1) insertLedger.run(`ledger-expired-${index}`, digest, old);
      db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,created_at)
        VALUES ('retention-invocation',?,1,'mock','default','completed','succeeded','unknown',?,'{}',?)`).run(admitted.runId, digest, old);
      db.prepare(`INSERT INTO provider_states(id,bot_id,invocation_id,context_version,channel_id,channel_revision,protocol,upstream_model_id,
        history_digest,nonce,ciphertext,auth_tag,created_at,expires_at) VALUES ('state-old',?,'retention-invocation',1,?,?,?, 'default',NULL,
        zeroblob(12),zeroblob(4),zeroblob(16),?,?)`).run(bot.id, channel.channelId, channel.revision, channel.protocol, old, old + 1_000);
      db.prepare(`INSERT INTO provider_states(id,bot_id,invocation_id,context_version,channel_id,channel_revision,protocol,upstream_model_id,
        history_digest,nonce,ciphertext,auth_tag,created_at,expires_at) VALUES ('state-live',?,'retention-invocation',1,?,?,?, 'default',NULL,
        zeroblob(12),zeroblob(4),zeroblob(16),?,?)`).run(bot.id, channel.channelId, channel.revision, channel.protocol, now, now + 86_400_000);
    });
    const service = new EventRetentionService(store, pino({ level: 'silent' }), 7 * 86_400_000, 60_000, () => now);

    await service.reconcile();

    expect(store.read((db) => db.prepare('SELECT idempotency_key AS key FROM idempotency_keys').all()))
      .toEqual([{ key: 'retention-live' }]);
    const remainingLedgerIds = store.read((db) => (db.prepare('SELECT operation_id AS operationId FROM storage_commit_ledger').all() as Array<{ operationId: string }>)
      .map((row) => row.operationId));
    expect(remainingLedgerIds).toContain('ledger-recent');
    expect(remainingLedgerIds).not.toContain('ledger-old');
    expect(remainingLedgerIds.filter((id) => id.startsWith('ledger-expired-'))).toHaveLength(1);
    expect(store.read((db) => db.prepare('SELECT id FROM provider_states ORDER BY id').all())).toEqual([{ id: 'state-live' }]);

    await service.reconcile();

    expect(store.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM storage_commit_ledger WHERE operation_id LIKE 'ledger-expired-%'").get()?.count)))
      .toBe(0);
    await service.stop();
  });
});

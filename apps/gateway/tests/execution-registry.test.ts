import { createHash, generateKeyPairSync, sign as signBytes } from 'node:crypto';
import pino from 'pino';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  closeExecution,
  consumeLaunchAuthorization,
  beginExecutionPreparation,
  ExecutionRegistryError,
  issueLaunchAuthorization,
  markExecutionPrepared,
  markExecutionStarted,
  recordSupervisorEvidence,
  registerExecutionAnchor,
  revokeLaunchAuthorization,
} from '../src/modules/execution/registry.js';
import { assertRunExecutionSettlementSafe, UnsettledExecutionError } from '../src/modules/execution/settlement-safety.js';
import { ExecutionReceiptError, importExecutionReceipt } from '../src/modules/execution/receipts.js';
import { ExecutionReceiptSpool } from '../src/modules/execution/receipt-spool.js';
import { importExecutionRecoveryHandoff } from '../src/modules/execution/recovery-handoff.js';
import { RecoveryGate } from '../src/modules/recovery/recovery-gate.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { createReadOnlySandboxProfile } from '../src/modules/execution/sandbox-profile.js';
import { EventRetentionService } from '../src/modules/ops/event-retention.js';
import { persistExecutionMutationPlan } from '../src/modules/execution/mutation-journal.js';
import { mutationTempNamespace } from '../src/modules/execution/mutation-temp.js';

let dataDir: string;
let store: GatewayStore | undefined;
const botId = 'execution-bot';
const runId = 'execution-run';
const toolCallId = 'execution-tool-call';
const profileId = 'execution-profile';
const now = 1_800_000_000_000;
const permissionDigest = 'a'.repeat(64);
const sandboxProfile = createReadOnlySandboxProfile();
const sandboxProfileDigest = sandboxProfile.sandboxProfileDigest;
const effectiveProfile: Record<string, unknown> = { ...sandboxProfile.profile };
const effectiveProfileDigest = sandboxProfile.effectiveProfileDigest;
const supervisorKeys = generateKeyPairSync('ed25519');
const supervisorPublicKey = supervisorKeys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

function recordEvidence(executionId: string, evidenceType: 'resource_prepared' | 'launch_gate_closed' | 'resource_group_closed' | 'process_started' | 'process_stopped', now: number, payload: Record<string, unknown>) {
  const signed = canonical({ version: 1, executionId, evidenceType, createdAt: now, payload });
  recordSupervisorEvidence(store!, executionId, {
    evidenceType, now, payload,
    signature: signBytes(null, Buffer.from(signed), supervisorKeys.privateKey).toString('base64'),
  });
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-execution-registry-'));
  store = await GatewayStore.open(dataDir);
  store.transaction((db) => {
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('local-admin','service','Local Administrator','{}','active',?)")
      .run(now);
    db.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,active_run_id,current_permission_profile_id,created_at,updated_at)
      VALUES (?,?,'enabled',?,'mock/default',?,?,?,?)`).run(botId, botId, `/workspace/${botId}`, runId, profileId, now, now);
    db.prepare('INSERT INTO permission_profiles(id,bot_id,version,profile,created_at) VALUES (?,?,1,?,?)')
      .run(profileId, botId, '{"tools":{"mock.echo":true}}', now);
    db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,
      deadline_at,created_at,updated_at) VALUES (?,?,?,1,1,'running','interactive','{}',?,?,?)`)
      .run(runId, botId, profileId, now + 60_000, now, now);
    db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,
      request_digest,request_snapshot,created_at) VALUES ('execution-invocation',?,1,'mock','default','completed','succeeded','reported',?,'{}',?)`)
      .run(runId, 'c'.repeat(64), now);
    db.prepare(`INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,ordinal,tool_name,arguments,request_digest,status,
      idempotency_class,created_at,updated_at) VALUES (?,?,?,'execution-invocation',1,'mock.echo','{"input":"fixture"}',?,'intent_committed','read_only',?,?)`)
      .run(toolCallId, botId, runId, 'd'.repeat(64), now, now);
  });
});

afterEach(async () => {
  store?.close();
  store = undefined;
  await rm(dataDir, { recursive: true, force: true });
});

function register(executionId = 'execution-1', anchorKey = `resource-${executionId}`, startAt = now + 10_000, registeredAt = now,
  profileDigest = sandboxProfileDigest) {
  return registerExecutionAnchor(store!, {
    executionId, requestId: `request-${executionId}`, botId, toolCallId, workerIdentity: 'worker-fixture',
    purpose: 'tool_attempt', attemptOrdinal: 1, permissionProfileId: profileId, effectiveProfile, effectiveProfileDigest,
    permissionDigest, sandboxProfileDigest: profileDigest,
    anchor: { deploymentId: 'deployment-fixture', executionId, backend: 'fixture', hostBootId: 'boot-fixture', resourceGroupKey: anchorKey, workerIdentity: 'worker-fixture', supervisorPublicKey },
    latestStartAt: startAt, executionDeadlineAt: now + 40_000, now: registeredAt,
  });
}

describe('durable Execution Anchor and Launch Authorization', () => {
  it('persists the immutable Read-only Sandbox Profile and both matching digests in the Execution Anchor', () => {
    register('execution-readonly-profile', 'resource-readonly-profile');
    const row = store!.read((db) => db.prepare(`SELECT effective_profile AS profile,effective_profile_digest AS profileDigest,
        launch_authorization AS authorization FROM execution_instances WHERE id=?`).get('execution-readonly-profile')) as {
      profile: string; profileDigest: string; authorization: string;
    };
    expect(JSON.parse(row.profile)).toEqual(effectiveProfile);
    expect(row.profileDigest).toBe(effectiveProfileDigest);
    expect(JSON.parse(row.authorization)).toMatchObject({ sandboxProfileDigest, status: 'pending' });
  });

  it('rejects a Sandbox digest that does not hash the serialized effective Profile', () => {
    expect(() => register('execution-profile-digest-mismatch', undefined, undefined, now, 'f'.repeat(64)))
      .toThrow('invalid_input');
  });

  it('rejects a negative registration timestamp before opening the Store transaction', () => {
    expect(() => register('execution-negative-registration-time', undefined, undefined, -1))
      .toThrow('invalid_input');
  });

  it('blocks Run settlement until launch and resources are closed with side effects resolved', () => {
    register('execution-settlement', 'resource-settlement');
    expect(() => store!.read((db) => assertRunExecutionSettlementSafe(db, runId)))
      .toThrow(UnsettledExecutionError);

    revokeLaunchAuthorization(store!, 'execution-settlement');
    const closure = { executionId: 'execution-settlement', resourceGroupKey: 'resource-settlement', workerIdentity: 'worker-fixture',
      authorizationInvalidated: true, noPendingLaunchActions: true, resourcesClosed: true, systemdUnitInactive: true };
    recordEvidence('execution-settlement', 'launch_gate_closed', now + 1, closure);
    recordEvidence('execution-settlement', 'resource_group_closed', now + 2, closure);
    closeExecution(store!, 'execution-settlement', { outcome: 'not_started', effectStatus: 'none', now: now + 3 });
    expect(() => store!.read((db) => assertRunExecutionSettlementSafe(db, runId))).not.toThrow();
  });

  it('imports a signed closed Execution Receipt idempotently and rejects a conflicting replay', async () => {
    register('execution-receipt', 'resource-receipt');
    revokeLaunchAuthorization(store!, 'execution-receipt');
    const closure = { executionId: 'execution-receipt', resourceGroupKey: 'resource-receipt', workerIdentity: 'worker-fixture',
      authorizationInvalidated: true, noPendingLaunchActions: true, resourcesClosed: true,
      systemdUnitInactive: true, processStopped: true };
    recordEvidence('execution-receipt', 'launch_gate_closed', now + 1, closure);
    recordEvidence('execution-receipt', 'resource_group_closed', now + 2, closure);
    closeExecution(store!, 'execution-receipt', { outcome: 'not_started', effectStatus: 'none', now: now + 3 });
    const evidenceReferences = store!.read((db) => (db.prepare(`SELECT id FROM execution_evidence
      WHERE execution_id=? AND source='supervisor' ORDER BY evidence_type`).all('execution-receipt') as Array<{ id: string }>).map((row) => row.id));
    const anchorIdentity = store!.read((db) => db.prepare('SELECT anchor_identity FROM execution_instances WHERE id=?').get('execution-receipt')?.anchor_identity);
    const unsigned = {
      version: 1 as const,
      executionId: 'execution-receipt',
      requestId: 'request-execution-receipt',
      anchorDigest: createHash('sha256').update(canonical(JSON.parse(String(anchorIdentity)))).digest('hex'),
      profileDigest: effectiveProfileDigest,
      outcome: 'not_started' as const,
      effectStatus: 'none' as const,
      resultDigest: createHash('sha256').update('null').digest('hex'),
      evidenceReferences,
      createdAt: now + 4,
    };
    const receipt = { ...unsigned, signature: signBytes(null, Buffer.from(canonical(unsigned)), supervisorKeys.privateKey).toString('base64') };

    const spool = new ExecutionReceiptSpool(join(dataDir, 'receipt-spool'));
    await spool.persist(receipt);
    expect(await spool.importFromSpool(store!, 'execution-receipt', now + 5)).toMatchObject({ replayed: false });
    expect(importExecutionReceipt(store!, receipt, now + 6)).toMatchObject({ replayed: true });
    await expect(spool.acknowledgeAdopted(store!, 'execution-receipt', now + 7))
      .rejects.toMatchObject({ code: 'adoption_required' });
    expect(() => store!.transaction((db) => db.prepare('UPDATE execution_receipts SET adopted_at=? WHERE execution_id=?')
      .run(now + 7, 'execution-receipt'))).toThrow('Execution Receipt may be adopted only after safe result selection');
    const conflictingResult = { unexpected: true };
    const conflictingUnsigned = { ...unsigned, result: conflictingResult,
      resultDigest: createHash('sha256').update(canonical(conflictingResult)).digest('hex') };
    const conflictingReceipt = { ...conflictingUnsigned,
      signature: signBytes(null, Buffer.from(canonical(conflictingUnsigned)), supervisorKeys.privateKey).toString('base64') };
    expect(() => importExecutionReceipt(store!, conflictingReceipt, now + 8)).toThrow('receipt_conflict');
    expect(() => importExecutionReceipt(store!, {
      ...receipt, outcome: 'failed', effectStatus: 'unknown',
    }, now + 9)).toThrow('invalid_signature');
    expect(() => store!.transaction((db) => db.prepare('UPDATE execution_receipts SET payload=? WHERE execution_id=?')
      .run('{}', 'execution-receipt'))).toThrow('Execution Receipt contents are immutable');
    expect(() => store!.transaction((db) => db.prepare('DELETE FROM execution_receipts WHERE execution_id=?')
      .run('execution-receipt'))).toThrow('Execution Receipt audit record is retained');
    expect(store!.read((db) => db.prepare('SELECT COUNT(*) AS count FROM execution_receipts WHERE execution_id=?')
      .get('execution-receipt')?.count)).toBe(1);
  });

  it('allows the Receipt adoption trigger for a confirmed Write only after its immutable Plan matches', () => {
    const executionId = 'execution-confirmed-write-trigger';
    const requestId = 'request-' + executionId;
    register(executionId, 'resource-confirmed-write-trigger');
    beginExecutionPreparation(store!, executionId, now + 1);
    recordEvidence(executionId, 'resource_prepared', now + 2,
      { executionId, resourceGroupKey: 'resource-confirmed-write-trigger', workerIdentity: 'worker-fixture', boundaryVerified: true });
    markExecutionPrepared(store!, executionId, now + 3);
    issueLaunchAuthorization(store!, executionId, { permissionDigest, sandboxProfileDigest, now: now + 4 });
    consumeLaunchAuthorization(store!, executionId, {
      requestId, workerIdentity: 'worker-fixture', requestDigest: 'd'.repeat(64),
      permissionDigest, sandboxProfileDigest, now: now + 5,
    });
    recordEvidence(executionId, 'process_started', now + 6,
      { executionId, resourceGroupKey: 'resource-confirmed-write-trigger', workerIdentity: 'worker-fixture',
        processIdentityVerified: true, startedAt: now + 6 });
    markExecutionStarted(store!, executionId, now + 7);
    revokeLaunchAuthorization(store!, executionId);
    const closure = { executionId, resourceGroupKey: 'resource-confirmed-write-trigger', workerIdentity: 'worker-fixture',
      authorizationInvalidated: true, noPendingLaunchActions: true, resourcesClosed: true, systemdUnitInactive: true,
      processStopped: true, stoppedAt: now + 10 };
    recordEvidence(executionId, 'launch_gate_closed', now + 8, closure);
    recordEvidence(executionId, 'resource_group_closed', now + 9, closure);
    recordEvidence(executionId, 'process_stopped', now + 10, closure);
    closeExecution(store!, executionId, { outcome: 'succeeded', effectStatus: 'confirmed', now: now + 11 });

    const planDigest = 'f'.repeat(64);
    const result = { planDigest, receipt: { appliedMarker: true } };
    store!.transaction((db) => {
      db.prepare("UPDATE tool_calls SET tool_name='write',arguments=?, idempotency_class='conditional_idempotent',status='succeeded',current_execution_id=NULL,selected_execution_id=?,updated_at=? WHERE id=?")
        .run('{"path":"notes.txt","content":"after"}', executionId, now + 12, toolCallId);
      db.prepare('INSERT INTO execution_receipts(execution_id,receipt_digest,payload,signature,imported_at) VALUES (?,?,?,?,?)')
        .run(executionId, 'e'.repeat(64), JSON.stringify({
          version: 1, executionId, requestId, anchorDigest: 'a'.repeat(64),
          profileDigest: effectiveProfileDigest, outcome: 'succeeded', effectStatus: 'confirmed', result,
          resultDigest: 'b'.repeat(64), evidenceReferences: ['fixture-a', 'fixture-b'], createdAt: now + 12,
        }), 'fixture-signature', now + 12);
    });
    expect(() => store!.transaction((db) => db.prepare(
      'UPDATE execution_receipts SET adopted_at=? WHERE execution_id=?',
    ).run(now + 13, executionId))).toThrow('Execution Receipt may be adopted only after safe result selection');

    store!.transaction((db) => {
      db.prepare('INSERT INTO execution_mutation_plans(execution_id,bot_id,tool_call_id,request_id,tool,relative_path,target_identity_digest,before_content_digest,before_metadata_digest,after_content_digest,after_metadata_digest,protocol_version,plan_digest,acknowledged_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(executionId, botId, toolCallId, requestId, 'write', 'notes.txt',
          '1'.repeat(64), '2'.repeat(64), '3'.repeat(64), '4'.repeat(64), '3'.repeat(64), 1, planDigest, now + 8);
      db.prepare('UPDATE execution_receipts SET adopted_at=? WHERE execution_id=?').run(now + 13, executionId);
    });
    expect(store!.read((db) => db.prepare('SELECT adopted_at FROM execution_receipts WHERE execution_id=?')
      .get(executionId)?.adopted_at)).toBe(now + 13);
  });

  it('safely aborts recovery when cancellation has a signed not-started Receipt', async () => {
    const executionId = 'execution-cancel-notstarted';
    register(executionId, 'resource-cancel-notstarted');
    revokeLaunchAuthorization(store!, executionId);
    const closure = { executionId, resourceGroupKey: 'resource-cancel-notstarted', workerIdentity: 'worker-fixture',
      authorizationInvalidated: true, noPendingLaunchActions: true, resourcesClosed: true,
      systemdUnitInactive: true, processStopped: true };
    recordEvidence(executionId, 'launch_gate_closed', now + 1, closure);
    recordEvidence(executionId, 'resource_group_closed', now + 2, closure);
    closeExecution(store!, executionId, { outcome: 'not_started', effectStatus: 'none', now: now + 3 });
    const evidenceReferences = store!.read((db) => (db.prepare("SELECT id FROM execution_evidence WHERE execution_id=? AND source='supervisor' ORDER BY evidence_type").all(executionId) as Array<{ id: string }>).map((row) => row.id));
    const anchorIdentity = store!.read((db) => db.prepare('SELECT anchor_identity FROM execution_instances WHERE id=?').get(executionId)?.anchor_identity);
    const unsigned = {
      version: 1 as const, executionId, requestId: `request-${executionId}`,
      anchorDigest: createHash('sha256').update(canonical(JSON.parse(String(anchorIdentity)))).digest('hex'),
      profileDigest: effectiveProfileDigest, outcome: 'not_started' as const, effectStatus: 'none' as const,
      resultDigest: createHash('sha256').update('null').digest('hex'), evidenceReferences, createdAt: now + 4,
    };
    const receipt = { ...unsigned, signature: signBytes(null, Buffer.from(canonical(unsigned)), supervisorKeys.privateKey).toString('base64') };
    importExecutionReceipt(store!, receipt, now + 5);
    store!.transaction((db) => {
      db.prepare("UPDATE tool_calls SET status='executing',current_execution_id=?,updated_at=? WHERE id=?")
        .run(executionId, now + 6, toolCallId);
      db.prepare("UPDATE runs SET status='cancelling',cancellation_intent='{}',checkpoint=? WHERE id=?")
        .run(JSON.stringify({ version: 1, runId, step: 1, phase: 'execute_tool', updatedAt: now + 6 }), runId);
    });

    expect(await new RecoveryGate(store!, () => now + 7).reconcile(runId)).toEqual({ kind: 'safe_abort', runId });
    expect(store!.read((db) => db.prepare('SELECT status FROM recovery_reviews WHERE run_id=?').get(runId))).toBeUndefined();
  });

  it('adopts a closed read-only Receipt, retains events until Spool cleanup, and resumes the model turn', async () => {
    register('execution-adopt', 'resource-adopt');
    beginExecutionPreparation(store!, 'execution-adopt', now + 1);
    recordEvidence('execution-adopt', 'resource_prepared', now + 2,
      { executionId: 'execution-adopt', resourceGroupKey: 'resource-adopt', workerIdentity: 'worker-fixture', boundaryVerified: true });
    markExecutionPrepared(store!, 'execution-adopt', now + 3);
    issueLaunchAuthorization(store!, 'execution-adopt', { permissionDigest, sandboxProfileDigest, now: now + 4 });
    consumeLaunchAuthorization(store!, 'execution-adopt', {
      requestId: 'request-execution-adopt', workerIdentity: 'worker-fixture', requestDigest: 'd'.repeat(64),
      permissionDigest, sandboxProfileDigest, now: now + 5,
    });
    recordEvidence('execution-adopt', 'process_started', now + 6,
      { executionId: 'execution-adopt', resourceGroupKey: 'resource-adopt', workerIdentity: 'worker-fixture', processIdentityVerified: true, startedAt: now + 6 });
    markExecutionStarted(store!, 'execution-adopt', now + 7);
    revokeLaunchAuthorization(store!, 'execution-adopt');
    const closure = { executionId: 'execution-adopt', resourceGroupKey: 'resource-adopt', workerIdentity: 'worker-fixture',
      authorizationInvalidated: true, noPendingLaunchActions: true, resourcesClosed: true,
      systemdUnitInactive: true, processStopped: true };
    recordEvidence('execution-adopt', 'launch_gate_closed', now + 8, closure);
    recordEvidence('execution-adopt', 'resource_group_closed', now + 9, closure);
    recordEvidence('execution-adopt', 'process_stopped', now + 10,
      { executionId: 'execution-adopt', resourceGroupKey: 'resource-adopt', workerIdentity: 'worker-fixture', processStopped: true, stoppedAt: now + 10 });
    closeExecution(store!, 'execution-adopt', { outcome: 'succeeded', effectStatus: 'none', now: now + 11 });

    const result = { files: ['README.md'] };
    const evidenceReferences = store!.read((db) => (db.prepare(`SELECT id FROM execution_evidence
      WHERE execution_id=? AND source='supervisor' ORDER BY evidence_type`).all('execution-adopt') as Array<{ id: string }>).map((row) => row.id));
    const anchorIdentity = store!.read((db) => db.prepare('SELECT anchor_identity FROM execution_instances WHERE id=?').get('execution-adopt')?.anchor_identity);
    const unsigned = {
      version: 1 as const, executionId: 'execution-adopt', requestId: 'request-execution-adopt',
      anchorDigest: createHash('sha256').update(canonical(JSON.parse(String(anchorIdentity)))).digest('hex'),
      profileDigest: effectiveProfileDigest, outcome: 'succeeded' as const, effectStatus: 'none' as const,
      result, resultDigest: createHash('sha256').update(canonical(result)).digest('hex'), evidenceReferences, createdAt: now + 12,
    };
    const receipt = { ...unsigned, signature: signBytes(null, Buffer.from(canonical(unsigned)), supervisorKeys.privateKey).toString('base64') };
    const spool = new ExecutionReceiptSpool(join(dataDir, 'receipt-spool'));
    await spool.persist(receipt);
    expect(await spool.importFromSpool(store!, 'execution-adopt', now + 13)).toMatchObject({ replayed: false });

    store!.transaction((db) => {
      db.prepare(`UPDATE tool_calls SET provider_tool_call_id='provider-call-1' WHERE id=?`).run(toolCallId);
      db.prepare(`UPDATE model_invocations SET response=? WHERE id='execution-invocation'`).run(JSON.stringify({
        text: '', toolCalls: [{ providerToolCallId: 'provider-call-1', name: 'mock.echo', arguments: { input: 'fixture' } }],
      }));
      db.prepare(`UPDATE runs SET checkpoint=? WHERE id=?`).run(JSON.stringify({ version: 1, runId, phase: 'execute_tool',
        step: 0, invocationId: 'execution-invocation', pendingToolCallId: toolCallId, updatedAt: now + 13 }), runId);
      db.prepare(`INSERT INTO messages(id,bot_id,run_id,tool_call_id,model_invocation_id,message_ordinal,role,source,content,
        visibility,content_trust,instruction_authority,provenance,created_at)
        VALUES ('execution-tool-reference',?,? ,?,'execution-invocation',1,'tool','tool_reference',NULL,'staged','unknown','data','[]',?)`)
        .run(botId, runId, toolCallId, now + 13);
      db.prepare("UPDATE runs SET status='manual_review' WHERE id=?").run(runId);
      db.prepare('UPDATE bots SET active_run_id=NULL WHERE id=?').run(botId);
      db.prepare(`INSERT INTO recovery_reviews(id,bot_id,run_id,status,reason_code,execution_id,details_json,opened_at,updated_at)
        VALUES ('execution-adopt-review',?,?,'open','execution_outcome_unresolved','execution-adopt','{}',?,?)`)
        .run(botId, runId, now + 13, now + 13);
    });

    expect(await new RecoveryGate(store!, () => now + 14).reconcileReview('execution-adopt-review', 'Verified the signed closure and read receipt.'))
      .toEqual({ kind: 'resume', runId });
    expect(store!.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status)).toBe('running');
    expect(store!.read((db) => db.prepare('SELECT status FROM recovery_reviews WHERE id=?').get('execution-adopt-review')?.status)).toBe('resolved');
    expect(store!.read((db) => db.prepare("SELECT decision FROM audit_log WHERE action='recovery.review_reconcile'").get()?.decision)).toBe('allow');
    expect(() => store!.read((db) => assertRunExecutionSettlementSafe(db, runId))).not.toThrow();

    expect(store!.read((db) => db.prepare(`SELECT status,logical_result,current_execution_id,selected_execution_id
      FROM tool_calls WHERE id=?`).get(toolCallId)))
      .toEqual({ status: 'succeeded', logical_result: '{"files":["README.md"]}', current_execution_id: null, selected_execution_id: 'execution-adopt' });
    expect(store!.read((db) => db.prepare(`SELECT result FROM execution_instances WHERE id='execution-adopt'`).get()?.result))
      .toBeNull();
    expect(store!.read((db) => db.prepare(`SELECT adopted_at FROM execution_receipts WHERE execution_id='execution-adopt'`).get()?.adopted_at))
      .toBe(now + 14);

    const oldEventAt = now - 8 * 24 * 60 * 60 * 1_000;
    store!.transaction((db) => {
      db.prepare("UPDATE runs SET status='completed',updated_at=? WHERE id=?").run(now + 15, runId);
      db.prepare('UPDATE bots SET active_run_id=NULL,updated_at=? WHERE id=?').run(now + 15, botId);
      db.prepare(`INSERT INTO events(bot_id,run_id,type,payload,created_at)
        VALUES (?,?,'retention.receipt_adopted_pending_spool','{}',?)`).run(botId, runId, oldEventAt);
    });
    const retention = new EventRetentionService(store!, pino({ level: 'silent' }), 7 * 24 * 60 * 60 * 1_000, 60_000, () => now + 16);
    await retention.reconcile();
    expect(store!.read((db) => db.prepare(`SELECT type FROM events WHERE run_id=?
      AND type='retention.receipt_adopted_pending_spool'`).all(runId)))
      .toEqual([{ type: 'retention.receipt_adopted_pending_spool' }]);

    expect(await spool.acknowledgeAdopted(store!, 'execution-adopt', now + 17))
      .toEqual({ removed: true, replayed: false });
    await retention.reconcile();
    expect(store!.read((db) => Number(db.prepare(`SELECT COUNT(*) AS count FROM events WHERE run_id=?
      AND type='retention.receipt_adopted_pending_spool'`).get(runId)?.count))).toBe(0);
    await retention.stop();
    expect(await spool.read('execution-adopt')).toBeUndefined();
    expect(store!.read((db) => JSON.parse(String(db.prepare('SELECT checkpoint FROM runs WHERE id=?').get(runId)?.checkpoint))))
      .toMatchObject({ phase: 'consume_result', step: 1, pendingToolCallId: null, invocationId: 'execution-invocation' });
  });

  it('pre-registers before preparation, issues and consumes one authorization, then requires closure evidence', () => {
    const pending = register();
    expect(pending).toMatchObject({ status: 'pending', executionId: 'execution-1', requestId: 'request-execution-1' });
    expect(store!.read((db) => db.prepare('SELECT lifecycle_status,launch_status,anchor_key FROM execution_instances WHERE id=?').get('execution-1')))
      .toEqual({ lifecycle_status: 'registered', launch_status: 'pending', anchor_key: 'resource-execution-1' });
    expect(() => store!.transaction((db) => db.prepare("UPDATE execution_instances SET launch_status='consumed' WHERE id='execution-1'").run()))
      .toThrow();
    expect(() => store!.transaction((db) => db.prepare("UPDATE execution_instances SET anchor_key='resource-reused' WHERE id='execution-1'").run()))
      .toThrow('Execution Anchor identity is immutable');
    beginExecutionPreparation(store!, 'execution-1', now + 1);
    expect(() => markExecutionPrepared(store!, 'execution-1', now + 2)).toThrow('evidence_required');

    recordEvidence('execution-1', 'resource_prepared', now + 2,
      { executionId: 'execution-1', resourceGroupKey: 'resource-execution-1', workerIdentity: 'worker-fixture', boundaryVerified: true });
    const evidenceId = String(store!.read((db) => db.prepare('SELECT id FROM execution_evidence WHERE execution_id=?').get('execution-1')?.id));
    expect(() => store!.transaction((db) => db.prepare('UPDATE execution_evidence SET payload=? WHERE id=?').run('{}', evidenceId)))
      .toThrow('Execution evidence is immutable');
    expect(() => store!.transaction((db) => db.prepare('DELETE FROM execution_evidence WHERE id=?').run(evidenceId)))
      .toThrow('Execution evidence is retained');
    markExecutionPrepared(store!, 'execution-1', now + 3);
    expect(() => issueLaunchAuthorization(store!, 'execution-1', { permissionDigest: 'f'.repeat(64), sandboxProfileDigest, now: now + 4 }))
      .toThrow(ExecutionRegistryError);
    expect(issueLaunchAuthorization(store!, 'execution-1', { permissionDigest, sandboxProfileDigest, now: now + 4 }))
      .toMatchObject({ status: 'issued', issuedAt: now + 4 });

    const consumedAt = now + 5;
    const envelope = { requestId: 'request-execution-1', workerIdentity: 'worker-fixture', requestDigest: 'd'.repeat(64),
      permissionDigest, sandboxProfileDigest, now: consumedAt };
    expect(() => consumeLaunchAuthorization(store!, 'execution-1', { ...envelope, now: -1 }))
      .toThrow('invalid_input');
    expect(() => consumeLaunchAuthorization(store!, 'execution-1', { ...envelope, requestId: 'wrong' })).toThrow(ExecutionRegistryError);
    expect(consumeLaunchAuthorization(store!, 'execution-1', envelope)).toMatchObject({ status: 'consumed', consumedAt });
    expect(() => consumeLaunchAuthorization(store!, 'execution-1', envelope)).toThrow(ExecutionRegistryError);

    recordEvidence('execution-1', 'process_started', now + 4,
      { executionId: 'execution-1', resourceGroupKey: 'resource-execution-1', workerIdentity: 'worker-fixture', processIdentityVerified: true, startedAt: now + 6 });
    expect(() => markExecutionStarted(store!, 'execution-1', now + 5)).toThrow('authorization_mismatch');

    recordEvidence('execution-1', 'process_started', now + 6,
      { executionId: 'execution-1', resourceGroupKey: 'resource-execution-1', workerIdentity: 'worker-fixture', processIdentityVerified: true, startedAt: now + 6 });
    markExecutionStarted(store!, 'execution-1', now + 7);
    revokeLaunchAuthorization(store!, 'execution-1');
    expect(() => closeExecution(store!, 'execution-1', { outcome: 'succeeded', effectStatus: 'confirmed', now: now + 8 }))
      .toThrow(ExecutionRegistryError);

    const closure = { executionId: 'execution-1', resourceGroupKey: 'resource-execution-1', workerIdentity: 'worker-fixture',
      authorizationInvalidated: true, noPendingLaunchActions: true, resourcesClosed: true, systemdUnitInactive: true, processStopped: true };
    recordEvidence('execution-1', 'launch_gate_closed', now + 9, closure);
    recordEvidence('execution-1', 'resource_group_closed', now + 10, closure);
    expect(() => closeExecution(store!, 'execution-1', { outcome: 'succeeded', effectStatus: 'confirmed', now: now + 11 }))
      .toThrow('evidence_required');
    recordEvidence('execution-1', 'process_stopped', now + 10,
      { executionId: 'execution-1', resourceGroupKey: 'resource-execution-1', workerIdentity: 'worker-fixture',
        processStopped: true, stoppedAt: now + 10 });
    closeExecution(store!, 'execution-1', { outcome: 'succeeded', effectStatus: 'confirmed', now: now + 11 });
    expect(store!.read((db) => db.prepare(`SELECT lifecycle_status,launch_status,start_status,process_status,outcome,effect_status
      FROM execution_instances WHERE id='execution-1'`).get()))
      .toEqual({ lifecycle_status: 'stopped', launch_status: 'closed', start_status: 'started', process_status: 'stopped', outcome: 'succeeded', effect_status: 'confirmed' });
  });

  it('refuses late preparation after the latest-start deadline', () => {
    register('execution-late', 'resource-late', now + 5);
    beginExecutionPreparation(store!, 'execution-late', now + 1);
    recordEvidence('execution-late', 'resource_prepared', now + 6,
      { executionId: 'execution-late', resourceGroupKey: 'resource-late', workerIdentity: 'worker-fixture', boundaryVerified: true });
    expect(() => markExecutionPrepared(store!, 'execution-late', now + 6)).toThrow('deadline_expired');
  });

  it('pins preparation start time and rejects Supervisor evidence created before preparation', () => {
    register('execution-preparation-time', 'resource-preparation-time');
    expect(() => recordEvidence('execution-preparation-time', 'resource_prepared', now + 1,
      { executionId: 'execution-preparation-time', resourceGroupKey: 'resource-preparation-time', workerIdentity: 'worker-fixture', boundaryVerified: true }))
      .toThrow('invalid_transition');

    beginExecutionPreparation(store!, 'execution-preparation-time', now + 2);
    expect(store!.read((db) => db.prepare('SELECT preparation_started_at FROM execution_instances WHERE id=?').get('execution-preparation-time')))
      .toEqual({ preparation_started_at: now + 2 });
    expect(() => store!.transaction((db) => db.prepare('UPDATE execution_instances SET preparation_started_at=? WHERE id=?')
      .run(now + 3, 'execution-preparation-time'))).toThrow('Execution preparation timestamp is required and immutable');

    recordEvidence('execution-preparation-time', 'resource_prepared', now + 1,
      { executionId: 'execution-preparation-time', resourceGroupKey: 'resource-preparation-time', workerIdentity: 'worker-fixture', boundaryVerified: true });
    expect(() => markExecutionPrepared(store!, 'execution-preparation-time', now + 4)).toThrow('authorization_mismatch');
  });

  it('requires both the launch gate and resource group to be closed before recording a no-start outcome', () => {
    register('execution-revoke', 'resource-revoke');
    expect(revokeLaunchAuthorization(store!, 'execution-revoke')).toMatchObject({ status: 'revoking' });
    expect(() => closeExecution(store!, 'execution-revoke', { outcome: 'not_started', effectStatus: 'none', now: now + 1 }))
      .toThrow('evidence_required');
    const proof = { executionId: 'execution-revoke', resourceGroupKey: 'resource-revoke', workerIdentity: 'worker-fixture',
      authorizationInvalidated: true, noPendingLaunchActions: true, resourcesClosed: true, systemdUnitInactive: true };
    recordEvidence('execution-revoke', 'launch_gate_closed', now + 2, proof);
    recordEvidence('execution-revoke', 'resource_group_closed', now + 3, proof);
    closeExecution(store!, 'execution-revoke', { outcome: 'not_started', effectStatus: 'none', now: now + 4 });
    expect(store!.read((db) => db.prepare('SELECT lifecycle_status,launch_status,outcome FROM execution_instances WHERE id=?').get('execution-revoke')))
      .toEqual({ lifecycle_status: 'not_started', launch_status: 'closed', outcome: 'not_started' });
  });

  it('revalidates permission selection and the live Run deadline at launch and consumption', () => {
    register('execution-policy', 'resource-policy');
    beginExecutionPreparation(store!, 'execution-policy', now + 1);
    recordEvidence('execution-policy', 'resource_prepared', now + 2,
      { executionId: 'execution-policy', resourceGroupKey: 'resource-policy', workerIdentity: 'worker-fixture', boundaryVerified: true });
    markExecutionPrepared(store!, 'execution-policy', now + 3);
    store!.transaction((db) => {
      db.prepare('INSERT INTO permission_profiles(id,bot_id,version,profile,created_at) VALUES (?,?,2,?,?)')
        .run('execution-profile-v2', botId, '{"tools":{"mock.echo":false}}', now + 3);
      db.prepare('UPDATE bots SET current_permission_profile_id=? WHERE id=?').run('execution-profile-v2', botId);
    });
    expect(() => issueLaunchAuthorization(store!, 'execution-policy', { permissionDigest, sandboxProfileDigest, now: now + 4 }))
      .toThrow('profile_changed');

    store!.transaction((db) => db.prepare('UPDATE bots SET current_permission_profile_id=? WHERE id=?').run(profileId, botId));
    expect(issueLaunchAuthorization(store!, 'execution-policy', { permissionDigest, sandboxProfileDigest, now: now + 5 }))
      .toMatchObject({ status: 'issued' });
    store!.transaction((db) => db.prepare('UPDATE runs SET deadline_at=? WHERE id=?').run(now + 7, runId));
    expect(() => consumeLaunchAuthorization(store!, 'execution-policy', {
      requestId: 'request-execution-policy', workerIdentity: 'worker-fixture', requestDigest: 'd'.repeat(64),
      permissionDigest, sandboxProfileDigest, now: now + 7,
    })).toThrow('deadline_expired');
  });

  it('rejects unauthorized Run ownership and prevents reusing a Resource Group Key', () => {
    register();
    store!.transaction((db) => db.prepare("UPDATE runs SET cancellation_intent='{}' WHERE id=?").run(runId));
    expect(() => register('execution-2', 'resource-2')).toThrow('run_not_authorized');
    expect(() => store!.transaction((db) => db.prepare(`INSERT INTO execution_instances(
      id,bot_id,tool_call_id,request_id,purpose,attempt_ordinal,permission_profile_id,effective_profile,effective_profile_digest,
      anchor_identity,anchor_key,launch_status,launch_authorization,lifecycle_status,start_status,process_status,outcome,effect_status,
      content_trust,provenance,registered_at)
      SELECT 'execution-3',bot_id,tool_call_id,'request-execution-3','tool_attempt',2,permission_profile_id,effective_profile,
        effective_profile_digest,anchor_identity,anchor_key,'pending',launch_authorization,'registered','not_started','not_applicable',
        'pending','none','unknown','[]',? FROM execution_instances WHERE id='execution-1'`).run(now)))
      .toThrow();
  });

  it('rejects unsigned or cross-execution Supervisor evidence before persistence', () => {
    register('execution-signature', 'resource-signature');
    const payload = { executionId: 'execution-signature', resourceGroupKey: 'resource-signature', workerIdentity: 'worker-fixture', boundaryVerified: true };
    expect(() => recordSupervisorEvidence(store!, 'execution-signature', {
      evidenceType: 'resource_prepared', now: now + 1, payload, signature: 'AA==',
    })).toThrow(ExecutionRegistryError);

    const signedForOtherExecution = canonical({ version: 1, executionId: 'other-execution', evidenceType: 'resource_prepared', createdAt: now + 1, payload });
    expect(() => recordSupervisorEvidence(store!, 'execution-signature', {
      evidenceType: 'resource_prepared', now: now + 1, payload,
      signature: signBytes(null, Buffer.from(signedForOtherExecution), supervisorKeys.privateKey).toString('base64'),
    })).toThrow('invalid_signature');
    expect(store!.read((db) => db.prepare('SELECT COUNT(*) AS count FROM execution_evidence WHERE execution_id=?').get('execution-signature')?.count)).toBe(0);
  });

  it('imports a signed Worker recovery handoff after closing an issued launch gate', async () => {
    const executionId = 'execution-worker-handoff';
    const resourceGroupKey = 'resource-worker-handoff';
    store!.transaction((db) => db.prepare("UPDATE tool_calls SET tool_name='read' WHERE id=?").run(toolCallId));
    register(executionId, resourceGroupKey);
    beginExecutionPreparation(store!, executionId, now + 1);
    recordEvidence(executionId, 'resource_prepared', now + 2, { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', boundaryVerified: true, processIdentityVerified: true });
    markExecutionPrepared(store!, executionId, now + 3);
    issueLaunchAuthorization(store!, executionId, { permissionDigest, sandboxProfileDigest, now: now + 4 });

    const signEvidence = (evidenceType: 'resource_prepared' | 'launch_gate_closed' | 'resource_group_closed' | 'process_stopped',
      createdAt: number, payload: Record<string, unknown>) => {
      const unsigned = { version: 1 as const, executionId, evidenceType, createdAt, payload };
      return { id: `handoff-${evidenceType}`, evidence: {
        ...unsigned, signature: signBytes(null, Buffer.from(canonical(unsigned)), supervisorKeys.privateKey).toString('base64'),
      } };
    };
    const closure = { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', authorizationInvalidated: true,
      noPendingLaunchActions: true, resourcesClosed: true, systemdUnitInactive: true, processStopped: true };
    const input = {
      version: 1 as const, workerIdentity: 'worker-fixture', createdAt: now + 10,
      handoff: { executionId, evidence: [
        signEvidence('resource_prepared', now + 2, { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', boundaryVerified: true, processIdentityVerified: true }),
        signEvidence('launch_gate_closed', now + 7, closure),
        signEvidence('resource_group_closed', now + 8, closure),
        signEvidence('process_stopped', now + 9, { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', processStopped: true, stoppedAt: now + 9, toolLaunchAttempted: false }),
      ] },
    };

    expect(await importExecutionRecoveryHandoff(store!, input, now + 11)).toMatchObject({
      executionOutcome: 'not_started', receiptImported: false, evidenceCount: 4, replayedEvidenceCount: 0,
    });
    expect(store!.read((db) => db.prepare('SELECT launch_status AS launchStatus,outcome FROM execution_instances WHERE id=?').get(executionId)))
      .toEqual({ launchStatus: 'closed', outcome: 'not_started' });
    expect(await importExecutionRecoveryHandoff(store!, input, now + 12)).toMatchObject({
      executionOutcome: 'not_started', replayedEvidenceCount: 4,
    });
  });


  it('keeps a launched-but-unobserved Read outcome unknown after signed recovery closure', async () => {
    const executionId = 'execution-worker-handoff-unknown';
    const resourceGroupKey = 'resource-worker-handoff-unknown';
    store!.transaction((db) => db.prepare("UPDATE tool_calls SET tool_name='read' WHERE id=?").run(toolCallId));
    register(executionId, resourceGroupKey);
    beginExecutionPreparation(store!, executionId, now + 1);
    recordEvidence(executionId, 'resource_prepared', now + 2, { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', boundaryVerified: true, processIdentityVerified: true });
    markExecutionPrepared(store!, executionId, now + 3);
    issueLaunchAuthorization(store!, executionId, { permissionDigest, sandboxProfileDigest, now: now + 4 });
    consumeLaunchAuthorization(store!, executionId, {
      requestId: `request-${executionId}`, workerIdentity: 'worker-fixture', requestDigest: 'd'.repeat(64),
      permissionDigest, sandboxProfileDigest, now: now + 5,
    });

    const signEvidence = (evidenceType: 'resource_prepared' | 'launch_gate_closed' | 'resource_group_closed' | 'process_stopped',
      createdAt: number, payload: Record<string, unknown>) => {
      const unsigned = { version: 1 as const, executionId, evidenceType, createdAt, payload };
      return { id: `handoff-unknown-${evidenceType}`, evidence: {
        ...unsigned, signature: signBytes(null, Buffer.from(canonical(unsigned)), supervisorKeys.privateKey).toString('base64'),
      } };
    };
    const closure = { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', authorizationInvalidated: true,
      noPendingLaunchActions: true, resourcesClosed: true, systemdUnitInactive: true, processStopped: true };
    const input = {
      version: 1 as const, workerIdentity: 'worker-fixture', createdAt: now + 10,
      handoff: { executionId, evidence: [
        signEvidence('resource_prepared', now + 2, { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', boundaryVerified: true, processIdentityVerified: true }),
        signEvidence('launch_gate_closed', now + 7, closure),
        signEvidence('resource_group_closed', now + 8, closure),
        signEvidence('process_stopped', now + 9, { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', processStopped: true, stoppedAt: now + 9, toolLaunchAttempted: true }),
      ] },
    };

    expect(await importExecutionRecoveryHandoff(store!, input, now + 11)).toMatchObject({
      executionOutcome: 'unknown', receiptImported: false,
    });
    expect(store!.read((db) => db.prepare('SELECT launch_status AS launchStatus,start_status AS startStatus,outcome FROM execution_instances WHERE id=?').get(executionId)))
      .toEqual({ launchStatus: 'closed', startStatus: 'unknown', outcome: 'unknown' });
    store!.transaction((db) => {
      db.prepare("UPDATE tool_calls SET status='manual_review',current_execution_id=?,updated_at=? WHERE id=?")
        .run(executionId, now + 12, toolCallId);
      db.prepare("UPDATE runs SET status='manual_review',checkpoint=? WHERE id=?")
        .run(JSON.stringify({ version: 1, runId, step: 1, phase: 'execute_tool', invocationId: 'execution-invocation',
          pendingToolCallId: toolCallId, updatedAt: now + 12 }), runId);
      db.prepare('UPDATE bots SET active_run_id=NULL WHERE id=?').run(botId);
      db.prepare(`INSERT INTO recovery_reviews(id,bot_id,run_id,status,reason_code,execution_id,details_json,opened_at,updated_at)
        VALUES ('unknown-outcome-review',?,?,'open','execution_outcome_unresolved',?,'{}',?,?)`)
        .run(botId, runId, executionId, now + 12, now + 12);
    });
    expect(await new RecoveryGate(store!, () => now + 13).reconcileReview('unknown-outcome-review', 'Checked closure; tool outcome remains unknown.'))
      .toMatchObject({ kind: 'manual_review', runId });
    expect(store!.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status)).toBe('manual_review');
    expect(store!.read((db) => db.prepare('SELECT status FROM recovery_reviews WHERE id=?').get('unknown-outcome-review')?.status)).toBe('open');
  });

  it('recovers and adopts a signed confirmed Mutation receipt after Worker loss', async () => {
    const executionId = 'execution-write-handoff';
    const requestId = `request-${executionId}`;
    const resourceGroupKey = `resource-${executionId}`;
    const content = 'after\n';
    const workspacePath = join(dataDir, 'mutation-workspace');
    await mkdir(workspacePath);
    store!.transaction((db) => db.prepare('UPDATE bots SET workspace_path=? WHERE id=?').run(workspacePath, botId));
    const orphanMutationTemp = join(workspacePath, `.qorkbot-mutation-${mutationTempNamespace(executionId)}`);
    await writeFile(orphanMutationTemp, 'partial mutation temp');
    const afterContentDigest = createHash('sha256').update(content).digest('hex');
    store!.transaction((db) => {
      db.prepare(`UPDATE tool_calls SET tool_name='write',arguments=?,idempotency_class='conditional_idempotent',
        provider_tool_call_id='provider-write-call' WHERE id=?`)
        .run(JSON.stringify({ path: 'notes.txt', content }), toolCallId);
      db.prepare(`UPDATE model_invocations SET response=? WHERE id='execution-invocation'`).run(JSON.stringify({
        text: '', toolCalls: [{ providerToolCallId: 'provider-write-call', name: 'write', arguments: { path: 'notes.txt', content } }],
      }));
      db.prepare(`UPDATE runs SET checkpoint=? WHERE id=?`).run(JSON.stringify({ version: 1, runId, phase: 'execute_tool',
        step: 0, invocationId: 'execution-invocation', pendingToolCallId: toolCallId, updatedAt: now + 1 }), runId);
      db.prepare(`INSERT INTO messages(id,bot_id,run_id,tool_call_id,model_invocation_id,message_ordinal,role,source,content,
        visibility,content_trust,instruction_authority,provenance,created_at)
        VALUES ('execution-write-reference',?,?,?,'execution-invocation',1,'tool','tool_reference',NULL,'staged','unknown','data','[]',?)`)
        .run(botId, runId, toolCallId, now + 1);
    });
    register(executionId, resourceGroupKey);
    store!.transaction((db) => db.prepare('UPDATE tool_calls SET current_execution_id=? WHERE id=?')
      .run(executionId, toolCallId));
    beginExecutionPreparation(store!, executionId, now + 1);
    const signEvidence = (id: string, evidenceType: 'resource_prepared' | 'process_started' | 'launch_gate_closed' | 'resource_group_closed' | 'process_stopped',
      createdAt: number, payload: Record<string, unknown>) => {
      const unsigned = { version: 1 as const, executionId, evidenceType, createdAt, payload };
      return { id, evidence: {
        ...unsigned, signature: signBytes(null, Buffer.from(canonical(unsigned)), supervisorKeys.privateKey).toString('base64'),
      } };
    };
    const prepared = { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', boundaryVerified: true,
      processIdentityVerified: true, systemdUnit: 'qorkbot-write.service', cgroup: '/user.slice/qorkbot-write' };
    recordEvidence(executionId, 'resource_prepared', now + 2, prepared);
    markExecutionPrepared(store!, executionId, now + 3);
    issueLaunchAuthorization(store!, executionId, { permissionDigest, sandboxProfileDigest, now: now + 4 });
    consumeLaunchAuthorization(store!, executionId, { requestId, workerIdentity: 'worker-fixture', requestDigest: 'd'.repeat(64),
      permissionDigest, sandboxProfileDigest, now: now + 5 });
    const started = { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', processIdentityVerified: true,
      processId: 2222, processStartTime: 'write-start', startedAt: now + 6 };
    recordEvidence(executionId, 'process_started', now + 6, started);
    markExecutionStarted(store!, executionId, now + 7);
    revokeLaunchAuthorization(store!, executionId);
    const plan = store!.transaction((db) => persistExecutionMutationPlan(db, {
      executionId, requestId, toolCallId, tool: 'write', relativePath: 'notes.txt',
      targetIdentityDigest: 'b'.repeat(64), beforeContentDigest: 'c'.repeat(64), beforeMetadataDigest: 'e'.repeat(64),
      afterContentDigest, afterMetadataDigest: 'e'.repeat(64), protocolVersion: 1, now: now + 8,
    }));

    const closure = { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', authorizationInvalidated: true,
      noPendingLaunchActions: true, resourcesClosed: true, systemdUnitInactive: true, processStopped: true };
    const records = [
      signEvidence('write-handoff-prepared', 'resource_prepared', now + 2, prepared),
      signEvidence('write-handoff-started', 'process_started', now + 6, started),
      signEvidence('write-handoff-launch-closed', 'launch_gate_closed', now + 9, closure),
      signEvidence('write-handoff-group-closed', 'resource_group_closed', now + 10, closure),
      signEvidence('write-handoff-process-stopped', 'process_stopped', now + 11,
        { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', processStopped: true, stoppedAt: now + 11, toolLaunchAttempted: true }),
    ];
    const anchorIdentity = store!.read((db) => String(db.prepare('SELECT anchor_identity FROM execution_instances WHERE id=?')
      .get(executionId)?.anchor_identity));
    const result = { planDigest: plan.planDigest, receipt: {
      version: 1, executionId, requestId, tool: 'write', relativePath: 'notes.txt', targetIdentityDigest: 'b'.repeat(64),
      beforeContentDigest: 'c'.repeat(64), beforeMetadataDigest: 'e'.repeat(64), afterContentDigest,
      afterMetadataDigest: 'e'.repeat(64), appliedMarker: true, createdAt: now + 12,
    } };
    const unsignedReceipt = {
      version: 1 as const, executionId, requestId,
      anchorDigest: createHash('sha256').update(canonical(JSON.parse(anchorIdentity))).digest('hex'),
      profileDigest: effectiveProfileDigest, outcome: 'succeeded' as const, effectStatus: 'confirmed' as const,
      result, resultDigest: createHash('sha256').update(canonical(result)).digest('hex'),
      evidenceReferences: records.map((record) => record.id), createdAt: now + 13,
    };
    const recoveryReceipt = { ...unsignedReceipt,
      signature: signBytes(null, Buffer.from(canonical(unsignedReceipt)), supervisorKeys.privateKey).toString('base64') };

    expect(await importExecutionRecoveryHandoff(store!, {
      version: 1, workerIdentity: 'worker-fixture', createdAt: now + 14,
      handoff: { executionId, evidence: records, receipt: recoveryReceipt },
    }, now + 15)).toMatchObject({ executionOutcome: 'succeeded', receiptImported: true });
    await expect(stat(orphanMutationTemp)).rejects.toMatchObject({ code: 'ENOENT' });

    const gate = new RecoveryGate(store!, () => now + 16);
    expect(await gate.beginRecovery(runId)).toBe(true);
    expect(await gate.reconcile(runId)).toEqual({ kind: 'resume', runId });
    expect(store!.read((db) => db.prepare(`SELECT status,selected_execution_id AS selectedExecutionId,current_execution_id AS currentExecutionId,
        logical_result AS logicalResult FROM tool_calls WHERE id=?`).get(toolCallId)))
      .toMatchObject({ status: 'succeeded', selectedExecutionId: executionId, currentExecutionId: null,
        logicalResult: canonical(result) });
    expect(store!.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status)).toBe('running');
    expect(store!.read((db) => db.prepare('SELECT adopted_at AS adoptedAt FROM execution_receipts WHERE execution_id=?')
      .get(executionId))).toMatchObject({ adoptedAt: now + 16 });
  });

  it('keeps a launched Mutation in Manual Review when crash recovery has no Applied Receipt', async () => {
    const executionId = 'execution-write-handoff-unknown';
    const requestId = `request-${executionId}`;
    const resourceGroupKey = `resource-${executionId}`;
    const content = 'after\n';
    const workspacePath = join(dataDir, 'unknown-mutation-workspace');
    await mkdir(workspacePath);
    store!.transaction((db) => db.prepare('UPDATE bots SET workspace_path=? WHERE id=?').run(workspacePath, botId));
    store!.transaction((db) => {
      db.prepare(`UPDATE tool_calls SET tool_name='write',arguments=?,idempotency_class='conditional_idempotent',
        provider_tool_call_id='provider-write-call' WHERE id=?`)
        .run(JSON.stringify({ path: 'notes.txt', content }), toolCallId);
      db.prepare(`UPDATE model_invocations SET response=? WHERE id='execution-invocation'`).run(JSON.stringify({
        text: '', toolCalls: [{ providerToolCallId: 'provider-write-call', name: 'write', arguments: { path: 'notes.txt', content } }],
      }));
      db.prepare(`UPDATE runs SET checkpoint=? WHERE id=?`).run(JSON.stringify({ version: 1, runId, phase: 'execute_tool',
        step: 0, invocationId: 'execution-invocation', pendingToolCallId: toolCallId, updatedAt: now + 1 }), runId);
      db.prepare(`INSERT INTO messages(id,bot_id,run_id,tool_call_id,model_invocation_id,message_ordinal,role,source,content,
        visibility,content_trust,instruction_authority,provenance,created_at)
        VALUES ('execution-write-reference-unknown',?,?,?,'execution-invocation',1,'tool','tool_reference',NULL,'staged','unknown','data','[]',?)`)
        .run(botId, runId, toolCallId, now + 1);
    });
    register(executionId, resourceGroupKey);
    store!.transaction((db) => db.prepare('UPDATE tool_calls SET current_execution_id=? WHERE id=?')
      .run(executionId, toolCallId));
    beginExecutionPreparation(store!, executionId, now + 1);
    const signEvidence = (id: string, evidenceType: 'resource_prepared' | 'process_started' | 'launch_gate_closed' | 'resource_group_closed' | 'process_stopped',
      createdAt: number, payload: Record<string, unknown>) => {
      const unsigned = { version: 1 as const, executionId, evidenceType, createdAt, payload };
      return { id, evidence: {
        ...unsigned, signature: signBytes(null, Buffer.from(canonical(unsigned)), supervisorKeys.privateKey).toString('base64'),
      } };
    };
    const prepared = { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', boundaryVerified: true,
      processIdentityVerified: true, systemdUnit: 'qorkbot-write.service', cgroup: '/user.slice/qorkbot-write' };
    recordEvidence(executionId, 'resource_prepared', now + 2, prepared);
    markExecutionPrepared(store!, executionId, now + 3);
    issueLaunchAuthorization(store!, executionId, { permissionDigest, sandboxProfileDigest, now: now + 4 });
    consumeLaunchAuthorization(store!, executionId, { requestId, workerIdentity: 'worker-fixture', requestDigest: 'd'.repeat(64),
      permissionDigest, sandboxProfileDigest, now: now + 5 });
    const started = { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', processIdentityVerified: true,
      processId: 2223, processStartTime: 'write-start-unknown', startedAt: now + 6 };
    recordEvidence(executionId, 'process_started', now + 6, started);
    markExecutionStarted(store!, executionId, now + 7);
    revokeLaunchAuthorization(store!, executionId);
    store!.transaction((db) => persistExecutionMutationPlan(db, {
      executionId, requestId, toolCallId, tool: 'write', relativePath: 'notes.txt',
      targetIdentityDigest: 'b'.repeat(64), beforeContentDigest: 'c'.repeat(64), beforeMetadataDigest: 'e'.repeat(64),
      afterContentDigest: createHash('sha256').update(content).digest('hex'), afterMetadataDigest: 'e'.repeat(64),
      protocolVersion: 1, now: now + 8,
    }));
    const orphanMutationTemp = join(workspacePath, `.qorkbot-mutation-${mutationTempNamespace(executionId)}`);
    await writeFile(orphanMutationTemp, 'partial mutation temp');

    const closure = { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', authorizationInvalidated: true,
      noPendingLaunchActions: true, resourcesClosed: true, systemdUnitInactive: true, processStopped: true };
    const evidence = [
      signEvidence('write-unknown-prepared', 'resource_prepared', now + 2, prepared),
      signEvidence('write-unknown-started', 'process_started', now + 6, started),
      signEvidence('write-unknown-launch-closed', 'launch_gate_closed', now + 9, closure),
      signEvidence('write-unknown-group-closed', 'resource_group_closed', now + 10, closure),
      signEvidence('write-unknown-process-stopped', 'process_stopped', now + 11,
        { executionId, resourceGroupKey, workerIdentity: 'worker-fixture', processStopped: true, stoppedAt: now + 11, toolLaunchAttempted: true }),
    ];
    expect(await importExecutionRecoveryHandoff(store!, {
      version: 1, workerIdentity: 'worker-fixture', createdAt: now + 12,
      handoff: { executionId, evidence },
    }, now + 13)).toMatchObject({ executionOutcome: 'unknown', receiptImported: false });
    await expect(stat(orphanMutationTemp)).rejects.toMatchObject({ code: 'ENOENT' });

    const gate = new RecoveryGate(store!, () => now + 14);
    expect(await gate.beginRecovery(runId)).toBe(true);
    expect(await gate.reconcile(runId)).toEqual({ kind: 'manual_review', runId, reason: 'execution_outcome_unresolved' });
    expect(store!.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status)).toBe('manual_review');
    expect(store!.read((db) => db.prepare('SELECT status,current_execution_id AS currentExecutionId FROM tool_calls WHERE id=?')
      .get(toolCallId))).toEqual({ status: 'executing', currentExecutionId: executionId });
    expect(store!.read((db) => db.prepare('SELECT status,execution_id AS executionId FROM recovery_reviews WHERE run_id=?')
      .get(runId))).toEqual({ status: 'open', executionId });
  });

});

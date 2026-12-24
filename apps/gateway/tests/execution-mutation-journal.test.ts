import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, randomUUID, sign as signBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createReadOnlySandboxProfile } from '../src/modules/execution/sandbox-profile.js';
import { beginExecutionPreparation, closeExecution, issueLaunchAuthorization, markExecutionPrepared, markExecutionStarted,
  recordSupervisorEvidence, registerExecutionAnchor, consumeLaunchAuthorization, revokeLaunchAuthorization } from '../src/modules/execution/registry.js';
import { RecoveryGate } from '../src/modules/recovery/recovery-gate.js';
import { assertRunExecutionSettlementSafe } from '../src/modules/execution/settlement-safety.js';
import { registerExecutionStorageCommands } from '../src/modules/execution/storage-commands.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { StorageWriteCommandProcessor } from '../src/modules/store/storage-write-processor.js';
import { StorageWriteCommandQueue } from '../src/modules/store/storage-write-command-queue.js';
import { canonicalJson } from '../src/supervisor/evidence.js';
import { mutationPlanDigest, type NativeMessage } from '../src/worker/protocol.js';

let dataDir: string;
let store: GatewayStore;
let writes: StorageWriteCommandQueue;
let now: number;
const botId = 'mutation-bot';
const runId = 'mutation-run';
const toolCallId = 'mutation-tool-call';
const profileId = 'mutation-profile';
const permissionDigest = 'a'.repeat(64);
const requestDigest = 'd'.repeat(64);
const supervisorKeys = generateKeyPairSync('ed25519');
const supervisorPublicKey = supervisorKeys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const effective = createReadOnlySandboxProfile();

function evidence(executionId: string, evidenceType: 'resource_prepared' | 'process_started' | 'launch_gate_closed' | 'resource_group_closed' | 'process_stopped', at: number,
  payload: Record<string, unknown>): void {
  const unsigned = { version: 1, executionId, evidenceType, createdAt: at, payload };
  recordSupervisorEvidence(store, executionId, { evidenceType, now: at, payload,
    signature: signBytes(null, Buffer.from(canonicalJson(unsigned)), supervisorKeys.privateKey).toString('base64') });
}

async function prepareActiveExecution(): Promise<string> {
  const executionId = 'mutation-execution';
  const requestId = 'mutation-request';
  registerExecutionAnchor(store, {
    executionId, requestId, botId, toolCallId, workerIdentity: 'mutation-worker', purpose: 'tool_attempt',
    attemptOrdinal: 1, permissionProfileId: profileId, effectiveProfile: effective.profile as unknown as Record<string, unknown>,
    effectiveProfileDigest: effective.effectiveProfileDigest, permissionDigest,
    sandboxProfileDigest: effective.sandboxProfileDigest,
    anchor: { deploymentId: 'mutation-deploy', executionId, backend: 'linux_systemd_bubblewrap',
      hostBootId: 'mutation-boot', resourceGroupKey: 'mutation-group', workerIdentity: 'mutation-worker', supervisorPublicKey },
    latestStartAt: now + 10_000, executionDeadlineAt: now + 20_000, now,
  });
  beginExecutionPreparation(store, executionId, now + 1);
  evidence(executionId, 'resource_prepared', now + 2, { executionId, workerIdentity: 'mutation-worker',
    resourceGroupKey: 'mutation-group', boundaryVerified: true, processIdentityVerified: true,
    systemdUnit: 'qorkbot-mutation.service', cgroup: '/user.slice/mutation', enginePid: 1234, engineStartTime: '1' });
  markExecutionPrepared(store, executionId, now + 3);
  issueLaunchAuthorization(store, executionId, { permissionDigest, sandboxProfileDigest: effective.sandboxProfileDigest, now: now + 4 });
  consumeLaunchAuthorization(store, executionId, { requestId, workerIdentity: 'mutation-worker', requestDigest,
    permissionDigest, sandboxProfileDigest: effective.sandboxProfileDigest, now: now + 5 });
  evidence(executionId, 'process_started', now + 6, { executionId, workerIdentity: 'mutation-worker',
    resourceGroupKey: 'mutation-group', processIdentityVerified: true, processId: 1234,
    processStartTime: '1', startedAt: now + 6 });
  markExecutionStarted(store, executionId, now + 7);
  revokeLaunchAuthorization(store, executionId);
  return executionId;
}

function plan(executionId: string, overrides: Record<string, unknown> = {}) {
  return {
    executionId, requestId: 'mutation-request', toolCallId, tool: 'write', relativePath: 'notes.txt',
    targetIdentityDigest: 'b'.repeat(64), beforeContentDigest: 'c'.repeat(64), beforeMetadataDigest: 'e'.repeat(64),
    afterContentDigest: 'f'.repeat(64), afterMetadataDigest: 'e'.repeat(64), protocolVersion: 1, now: now + 9,
    ...overrides,
  };
}

async function submit(payload: unknown) {
  return await writes.submitCommand('execution.mutation.plan.persist', payload, { operationId: randomUUID() });
}

beforeEach(async () => {
  now = 1_800_000_000_000;
  dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-mutation-journal-'));
  const workspace = join(dataDir, 'workspace');
  mkdirSync(workspace);
  store = await GatewayStore.open(dataDir);
  const processor = new StorageWriteCommandProcessor(store);
  registerExecutionStorageCommands(processor);
  writes = new StorageWriteCommandQueue(processor);
  store.transaction((db) => {
    db.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,active_run_id,current_permission_profile_id,created_at,updated_at)
      VALUES (?,?,'enabled',?,'mock/default',?,?,?,?)`).run(botId, botId, workspace, runId, profileId, now, now);
    db.prepare('INSERT INTO permission_profiles(id,bot_id,version,profile,created_at) VALUES (?,?,1,?,?)')
      .run(profileId, botId, JSON.stringify({ tools: { write: true } }), now);
    db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,
      deadline_at,created_at,updated_at) VALUES (?,?,?,1,1,'running','interactive','{}',?,?,?)`)
      .run(runId, botId, profileId, now + 30_000, now, now);
    db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,
      request_digest,request_snapshot,created_at) VALUES ('mutation-invocation',?,1,'mock','default','completed','succeeded','reported',?,'{}',?)`)
      .run(runId, requestDigest, now);
    db.prepare(`INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,ordinal,tool_name,arguments,request_digest,status,
      idempotency_class,created_at,updated_at) VALUES (?,?,?,'mutation-invocation',1,'write','{"path":"notes.txt"}',?,'intent_committed','conditional_idempotent',?,?)`)
      .run(toolCallId, botId, runId, requestDigest, now, now);
  });
});

afterEach(async () => {
  await writes.close();
  store.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('durable Mutation Plan boundary', () => {
  it('commits an immutable plan before replacement and idempotently returns its ACK', async () => {
    const executionId = await prepareActiveExecution();
    const payload = plan(executionId);
    const first = await submit(payload);
    const replay = await submit(payload);
    expect(first).toMatchObject({ outcome: 'committed', result: { replayed: false, acknowledgedAt: now + 9 } });
    const plannedMessage: NativeMessage = {
      type: 'execution.mutation_planned', protocolVersion: 1, requestId: String(payload.requestId),
      executionId, workerIdentity: 'mutation-worker', botId, runId, toolCallId, purpose: 'tool_attempt',
      permissionProfileId: profileId, permissionDigest, sandboxProfileDigest: effective.sandboxProfileDigest,
      payload: {
        tool: 'write', relativePath: 'notes.txt', targetIdentityDigest: 'b'.repeat(64),
        beforeContentDigest: 'c'.repeat(64), beforeMetadataDigest: 'e'.repeat(64),
        afterContentDigest: 'f'.repeat(64), afterMetadataDigest: 'e'.repeat(64), protocolVersion: 1,
      },
    };
    expect((first.result as { planDigest: string }).planDigest).toBe(mutationPlanDigest(plannedMessage));
    expect(replay).toMatchObject({ outcome: 'committed', result: { replayed: true, planDigest: (first.result as { planDigest: string }).planDigest } });
    expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM execution_mutation_plans WHERE execution_id=?')
      .get(executionId)?.count))).toBe(1);
    expect(() => store.transaction((db) => db.prepare('UPDATE execution_mutation_plans SET acknowledged_at=acknowledged_at+1 WHERE execution_id=?')
      .run(executionId))).toThrow('Execution Mutation Plan is immutable');
    expect(() => store.transaction((db) => db.prepare('DELETE FROM execution_mutation_plans WHERE execution_id=?').run(executionId)))
      .toThrow('Execution Mutation Plan is retained');
  });

  it('keeps a planned Write in Manual Review when Engine stops without an Applied Receipt', async () => {
    const executionId = await prepareActiveExecution();
    await submit(plan(executionId));
    evidence(executionId, 'launch_gate_closed', now + 10, { executionId, workerIdentity: 'mutation-worker',
      resourceGroupKey: 'mutation-group', authorizationInvalidated: true, noPendingLaunchActions: true });
    evidence(executionId, 'resource_group_closed', now + 11, { executionId, workerIdentity: 'mutation-worker',
      resourceGroupKey: 'mutation-group', resourcesClosed: true, systemdUnitInactive: true, processStopped: true });
    evidence(executionId, 'process_stopped', now + 12, { executionId, workerIdentity: 'mutation-worker',
      resourceGroupKey: 'mutation-group', processStopped: true, stoppedAt: now + 12 });
    closeExecution(store, executionId, { outcome: 'unknown', effectStatus: 'unknown', now: now + 13 });

    const gate = new RecoveryGate(store, () => now + 14, writes, undefined, false);
    const decision = store.transaction((db) => gate.reconcileInTransaction(db, runId));
    expect(decision).toEqual({ kind: 'manual_review', runId, reason: 'execution_outcome_unresolved' });
    expect(store.read((db) => db.prepare('SELECT status,active_run_id FROM runs JOIN bots ON bots.id=runs.bot_id WHERE runs.id=?')
      .get(runId))).toEqual({ status: 'manual_review', active_run_id: null });
    expect(store.read((db) => db.prepare('SELECT status,current_execution_id FROM tool_calls WHERE id=?').get(toolCallId)))
      .toEqual({ status: 'executing', current_execution_id: executionId });
    expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM execution_mutation_plans WHERE execution_id=?')
      .get(executionId)?.count))).toBe(1);
    expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM execution_receipts WHERE execution_id=?')
      .get(executionId)?.count))).toBe(0);
    expect(store.read((db) => db.prepare('SELECT status,reason_code,execution_id FROM recovery_reviews WHERE run_id=?').get(runId)))
      .toEqual({ status: 'open', reason_code: 'execution_outcome_unresolved', execution_id: executionId });
    expect(() => store.read((db) => assertRunExecutionSettlementSafe(db, runId)))
      .toThrow('Run has an Execution whose launch, process, side effects, or result adoption is unresolved.');
  });

  it.each(['BEFORE', 'AFTER', 'COMMITTED'])('recovers Mutation Plan transaction after SIGKILL at %s INSERT', async timing => {
    const executionId = await prepareActiveExecution();
    const payload = plan(executionId);
    const input = {
      executionId, requestId: String(payload.requestId), toolCallId, tool: 'write', relativePath: 'notes.txt',
      targetIdentityDigest: 'b'.repeat(64), beforeContentDigest: 'c'.repeat(64), beforeMetadataDigest: 'e'.repeat(64),
      afterContentDigest: 'f'.repeat(64), afterMetadataDigest: 'e'.repeat(64), protocolVersion: 1, now: now + 9,
    };
    await writes.close();
    store.close();
    const fixture = fileURLToPath(new URL('./fixtures/mutation-journal-crash.mjs', import.meta.url));
    const child = spawn(process.execPath, ['--import', 'tsx', fixture, join(dataDir, 'gateway.db'), timing], { timeout: 30000 });
    child.stdin.end(JSON.stringify(input));
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [, signal] = await once(child, 'close');
    expect(signal, stderr).toBe('SIGKILL');
    expect(stdout).toBe(timing);
    store = await GatewayStore.open(dataDir);
    const committed = timing === 'COMMITTED';
    expect(store.getDiagnostics()).toMatchObject({ integrity: 'ok', ownershipViolations: 0 });
    expect(store.read(db => Number(db.prepare('SELECT COUNT(*) AS count FROM execution_mutation_plans WHERE execution_id=?')
      .get(executionId)?.count))).toBe(Number(committed));
    if (committed) expect(store.read(db => db.prepare('SELECT request_id,relative_path,acknowledged_at FROM execution_mutation_plans WHERE execution_id=?')
      .get(executionId))).toEqual({ request_id: 'mutation-request', relative_path: 'notes.txt', acknowledged_at: now + 9 });
    const processor = new StorageWriteCommandProcessor(store);
    registerExecutionStorageCommands(processor);
    writes = new StorageWriteCommandQueue(processor);
  }, 30000);

  it('rejects no-ops, unsafe paths, plan conflicts and executions without current ownership', async () => {
    const executionId = await prepareActiveExecution();
    await expect(submit(plan(executionId, { requestId: 'different-request' })))
      .rejects.toThrow('mutation_execution_not_authorized');
    await expect(submit(plan(executionId, { afterContentDigest: 'c'.repeat(64) })))
      .rejects.toThrow('mutation_noop_must_not_be_planned');
    await expect(submit(plan(executionId, { relativePath: '../outside.txt' })))
      .rejects.toThrow('mutation_target_path_invalid');
    await submit(plan(executionId));
    await expect(submit(plan(executionId, { afterContentDigest: '9'.repeat(64) })))
      .rejects.toThrow('mutation_plan_conflict');
    store.transaction((db) => db.prepare('UPDATE runs SET cancellation_intent=? WHERE id=?').run('{}', runId));
    expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM execution_mutation_plans WHERE execution_id=?')
      .get(executionId)?.count))).toBe(1);
  });
});

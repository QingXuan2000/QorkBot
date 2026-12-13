import { createHash, generateKeyPairSync, sign as signBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import pino from 'pino';
import type { GatewayConfig } from '../src/config.js';
import { startGateway, type GatewayHandle } from '../src/kernel/gateway.js';
import { ExecutionReceiptSpool } from '../src/modules/execution/receipt-spool.js';
import { createMutationSandboxProfile } from '../src/modules/execution/sandbox-profile.js';
import { persistExecutionMutationPlan } from '../src/modules/execution/mutation-journal.js';
import {
  beginExecutionPreparation, closeExecution, consumeLaunchAuthorization, issueLaunchAuthorization,
  markExecutionPrepared, markExecutionStarted, recordSupervisorEvidence, registerExecutionAnchor,
  revokeLaunchAuthorization,
} from '../src/modules/execution/registry.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { canonicalJson } from '../src/supervisor/evidence.js';

let dataDir: string;
let gateway: GatewayHandle | undefined;

afterEach(async () => {
  await gateway?.stop();
  gateway = undefined;
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No TCP address allocated.');
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

describe('Gateway startup Receipt Spool recovery', () => {
  it('imports valid receipts and preserves a malformed sibling during startup recovery after a publish crash', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-receipt-startup-'));
    const now = Date.now();
    const deadline = now + 60_000;
    const store = await GatewayStore.open(dataDir);
    const keys = generateKeyPairSync('ed25519');
    const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const mutationProfile = createMutationSandboxProfile();
    const effectiveProfile = mutationProfile.profile as unknown as Record<string, unknown>;
    const effectiveProfileDigest = mutationProfile.effectiveProfileDigest;
    const permissionDigest = 'a'.repeat(64);
    const sandboxProfileDigest = mutationProfile.sandboxProfileDigest;
    const content = 'after\n';
    const afterContentDigest = digest(content);
    const beforeContentDigest = digest('before\n');
    const workspacePath = join(dataDir, 'startup-bot');
    await mkdir(workspacePath, { recursive: true });
    await writeFile(join(workspacePath, 'notes.txt'), content, 'utf8');
    store.transaction((db) => {
      db.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,active_run_id,current_permission_profile_id,created_at,updated_at)
        VALUES ('startup-bot','Startup Bot','enabled',?,'mock/default','startup-run','startup-profile',?,?)`).run(join(dataDir, 'startup-bot'), now, now);
      db.prepare(`INSERT INTO permission_profiles(id,bot_id,version,profile,created_at)
        VALUES ('startup-profile','startup-bot',1,'{"tools":["write"]}',?)`).run(now);
      db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,
        input_snapshot,checkpoint,model_call_count,deadline_at,created_at,updated_at)
        VALUES ('startup-run','startup-bot','startup-profile',1,1,'running','interactive','{}','{}',?,32,?,?,?)`)
        .run(JSON.stringify({ version: 1, runId: 'startup-run', phase: 'execute_tool', step: 0,
          invocationId: 'startup-invocation', pendingToolCallId: 'startup-tool', updatedAt: now }), deadline, now, now);
      db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,
        request_digest,request_snapshot,response,created_at,settled_at)
        VALUES ('startup-invocation','startup-run',1,'mock','default','completed','succeeded','reported',?,'{}',?,?,?)`)
        .run('c'.repeat(64), JSON.stringify({ text: '', toolCalls: [{ providerToolCallId: 'provider-tool-1',
          name: 'write', arguments: { path: 'notes.txt', content } }] }), now, now);
      db.prepare(`INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,provider_tool_call_id,ordinal,tool_name,arguments,request_digest,
        status,idempotency_class,created_at,updated_at)
        VALUES ('startup-tool','startup-bot','startup-run','startup-invocation','provider-tool-1',1,'write',?,?,'intent_committed','conditional_idempotent',?,?)`)
        .run(JSON.stringify({ path: 'notes.txt', content }), 'd'.repeat(64), now, now);
      db.prepare(`INSERT INTO messages(id,bot_id,run_id,tool_call_id,model_invocation_id,message_ordinal,role,source,content,visibility,
        content_trust,instruction_authority,provenance,created_at)
        VALUES ('startup-tool-reference','startup-bot','startup-run','startup-tool','startup-invocation',1,'tool','tool_reference',NULL,
          'staged','unknown','data','[]',?)`).run(now);
    });

    const executionId = 'startup-execution';
    const requestId = 'startup-request';
    const resourceGroupKey = 'startup-resource-group';
    registerExecutionAnchor(store, {
      executionId, requestId, botId: 'startup-bot', toolCallId: 'startup-tool', workerIdentity: 'startup-worker',
      purpose: 'tool_attempt', attemptOrdinal: 1, permissionProfileId: 'startup-profile', effectiveProfile,
      effectiveProfileDigest, permissionDigest, sandboxProfileDigest,
      anchor: { deploymentId: 'test-deployment', executionId, backend: 'test', hostBootId: 'test-boot',
        resourceGroupKey, workerIdentity: 'startup-worker', supervisorPublicKey: publicKey },
      latestStartAt: now + 10_000, executionDeadlineAt: deadline, now,
    });
    const record = (evidenceType: 'resource_prepared' | 'process_started' | 'process_stopped' | 'launch_gate_closed' | 'resource_group_closed',
      createdAt: number, payload: Record<string, unknown>) => {
      const signature = signBytes(null, Buffer.from(canonicalJson({ version: 1, executionId, evidenceType, createdAt, payload })), keys.privateKey).toString('base64');
      recordSupervisorEvidence(store, executionId, { evidenceType, payload, signature, now: createdAt });
    };
    beginExecutionPreparation(store, executionId, now + 1);
    record('resource_prepared', now + 2, { executionId, resourceGroupKey, workerIdentity: 'startup-worker', boundaryVerified: true });
    markExecutionPrepared(store, executionId, now + 3);
    issueLaunchAuthorization(store, executionId, { permissionDigest, sandboxProfileDigest, now: now + 4 });
    consumeLaunchAuthorization(store, executionId, { requestId, workerIdentity: 'startup-worker', requestDigest: 'd'.repeat(64),
      permissionDigest, sandboxProfileDigest, now: now + 5 });
    record('process_started', now + 6, { executionId, resourceGroupKey, workerIdentity: 'startup-worker', processIdentityVerified: true, startedAt: now + 6 });
    markExecutionStarted(store, executionId, now + 7);
    revokeLaunchAuthorization(store, executionId);
    const plan = store.transaction((db) => persistExecutionMutationPlan(db, {
      executionId, requestId, toolCallId: 'startup-tool', tool: 'write', relativePath: 'notes.txt',
      targetIdentityDigest: 'b'.repeat(64), beforeContentDigest, beforeMetadataDigest: 'e'.repeat(64),
      afterContentDigest, afterMetadataDigest: 'f'.repeat(64), protocolVersion: 1, now: now + 8,
    }));
    const closure = { executionId, resourceGroupKey, workerIdentity: 'startup-worker', authorizationInvalidated: true,
      noPendingLaunchActions: true, resourcesClosed: true, systemdUnitInactive: true, processStopped: true };
    record('launch_gate_closed', now + 8, closure);
    record('resource_group_closed', now + 9, closure);
    record('process_stopped', now + 10, { executionId, resourceGroupKey, workerIdentity: 'startup-worker', processStopped: true, stoppedAt: now + 10 });
    closeExecution(store, executionId, { outcome: 'succeeded', effectStatus: 'confirmed', now: now + 11 });

    const anchorIdentity = store.read((db) => db.prepare('SELECT anchor_identity FROM execution_instances WHERE id=?').get(executionId)?.anchor_identity);
    const result = { planDigest: plan.planDigest, receipt: {
      version: 1, executionId, requestId, tool: 'write', relativePath: 'notes.txt',
      targetIdentityDigest: 'b'.repeat(64), beforeContentDigest, beforeMetadataDigest: 'e'.repeat(64),
      afterContentDigest, afterMetadataDigest: 'f'.repeat(64), appliedMarker: true, createdAt: now + 10,
    } };
    const evidenceReferences = store.read((db) => (db.prepare(`SELECT id FROM execution_evidence WHERE execution_id=? AND source='supervisor' ORDER BY evidence_type`)
      .all(executionId) as Array<{ id: string }>).map((row) => row.id));
    const unsigned = {
      version: 1 as const, executionId, requestId,
      anchorDigest: digest(canonicalJson(JSON.parse(String(anchorIdentity)))), profileDigest: effectiveProfileDigest,
      outcome: 'succeeded' as const, effectStatus: 'confirmed' as const, result,
      resultDigest: digest(canonicalJson(result)), evidenceReferences, createdAt: now + 12,
    };
    const receipt = { ...unsigned, signature: signBytes(null, Buffer.from(canonicalJson(unsigned)), keys.privateKey).toString('base64') };
    const spool = new ExecutionReceiptSpool(join(dataDir, 'execution', 'receipts'));
    await spool.reserveExecution(executionId);
    const reservationName = (await readdir(spool.directory)).find((name) => name.endsWith('.reserve'));
    if (!reservationName) throw new Error('Receipt reservation was not created.');
    await writeFile(join(spool.directory, reservationName), JSON.stringify(receipt).padEnd(1_048_576, ' '));
    store.close();

    const fixture = fileURLToPath(new URL('./fixtures/receipt-adoption-crash.mjs', import.meta.url));
    const crashChild = async (phase: 'publish' | 'adopt' | 'cleanup', expectedOutput: string): Promise<void> => {
      const child = spawn(process.execPath, ['--import', 'tsx', fixture, dataDir, executionId, phase], { timeout: 30000 });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      const [, signal] = await once(child, 'close');
      expect(signal, stderr).toBe('SIGKILL');
      expect(stdout).toBe(expectedOutput);
    };
    await crashChild('publish', 'receipt-linked');
    expect(await spool.read(executionId)).toMatchObject({ executionId });
    const damagedReceiptPath = join(spool.directory, 'damaged.receipt');
    const damagedReceiptBytes = '{invalid-json';
    await writeFile(damagedReceiptPath, damagedReceiptBytes, { mode: 0o600 });

    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port: await availablePort() }, dataDir, logLevel: 'silent',
      default_provider: 'mock', providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    await gateway.stop();
    gateway = undefined;

    const recovered = await GatewayStore.open(dataDir);
    try {
      expect(recovered.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get('startup-run')?.status)).toBe('failed');
      expect(recovered.read((db) => JSON.parse(String(db.prepare('SELECT checkpoint FROM runs WHERE id=?').get('startup-run')?.checkpoint))))
        .toMatchObject({ phase: 'consume_result', pendingToolCallId: null, step: 1 });
      expect(recovered.read((db) => db.prepare('SELECT status,selected_execution_id,current_execution_id FROM tool_calls WHERE id=?').get('startup-tool')))
        .toEqual({ status: 'succeeded', selected_execution_id: executionId, current_execution_id: null });
      expect(recovered.read((db) => db.prepare('SELECT adopted_at,spool_deleted_at FROM execution_receipts WHERE execution_id=?').get(executionId)))
        .toMatchObject({ adopted_at: expect.any(Number), spool_deleted_at: expect.any(Number) });
      await expect(stat(join(dataDir, 'execution', 'receipts'))).resolves.toBeDefined();
      expect(await spool.read(executionId)).toBeUndefined();
      await expect(stat(damagedReceiptPath)).resolves.toMatchObject({ size: Buffer.byteLength(damagedReceiptBytes) });
    } finally { recovered.close(); }
  }, 30000);
});

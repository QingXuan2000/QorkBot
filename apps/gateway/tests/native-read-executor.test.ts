import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { assertRunExecutionSettlementSafe } from '../src/modules/execution/settlement-safety.js';
import { NativeReadExecutor } from '../src/modules/execution/native-read-executor.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { WorkerPool } from '../src/worker/pool.js';
import { createApprovalInTransaction } from '../src/modules/runtime/agent-loop-storage.js';

const engineBinary = fileURLToPath(new URL('../native/bin/qorkbot-engine', import.meta.url));
const workerEntry = fileURLToPath(new URL('../dist/worker/index.js', import.meta.url));
let dataDirectory: string | undefined;
let workspace: string | undefined;
let store: GatewayStore | undefined;
let workerPool: WorkerPool | undefined;
let externalDirectory: string | undefined;


function seedReadScenario(toolName = 'read', toolPath = 'hello.txt', mode?: 'process' | 'gnu', authorized = true,
  mutationContent = 'Atomic update\n') {
  const botId = randomUUID();
  const runId = randomUUID();
  const toolCallId = randomUUID();
  const invocationId = randomUUID();
  const profileId = randomUUID();
  const providerToolCallId = randomUUID();
  const args = toolName === 'glob' || toolName === 'grep' ? { pattern: toolPath }
    : toolName === 'write' || toolName === 'edit' ? { path: toolPath, content: mutationContent } : { path: toolPath };
  const requestDigest = createHash('sha256').update(JSON.stringify(args)).digest('hex');
  const now = Date.now();
  const content = 'Registry-backed isolated read\n';
  writeFileSync(join(workspace!, 'hello.txt'), content, { mode: 0o400 });
  store!.transaction((db) => {
    db.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,active_run_id,current_permission_profile_id,created_at,updated_at)
      VALUES (?,?,'enabled',?,'mock/default',?,?,?,?)`).run(botId, botId, workspace!, runId, profileId, now, now);
    db.prepare('INSERT INTO permission_profiles(id,bot_id,version,profile,created_at) VALUES (?,?,1,?,?)')
      .run(profileId, botId, JSON.stringify({ mode: 'trusted' }), now);
    db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,
      deadline_at,created_at,updated_at) VALUES (?,?,?,1,1,'running','interactive','{}',?,?,?)`)
      .run(runId, botId, profileId, now + 60_000, now, now);
    db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,
      request_digest,request_snapshot,response,created_at) VALUES (?,?,1,'fixture','fixture','completed','succeeded','reported',?,'{}',?,?)`)
      .run(invocationId, runId, 'a'.repeat(64), JSON.stringify({ text: '', toolCalls: [
        { providerToolCallId, name: toolName, arguments: args },
      ] }), now);
    db.prepare(`INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,provider_tool_call_id,ordinal,tool_name,arguments,
      request_digest,status,idempotency_class,created_at,updated_at)
      VALUES (?,?,?,?,?,1,?,?,?,'intent_committed',?,?,?)`)
      .run(toolCallId, botId, runId, invocationId, providerToolCallId, toolName, JSON.stringify(args), requestDigest,
        toolName === 'write' || toolName === 'edit' ? 'conditional_idempotent' : 'read_only', now, now);
    db.prepare(`INSERT INTO messages(id,bot_id,run_id,tool_call_id,model_invocation_id,message_ordinal,role,source,content,
      visibility,content_trust,instruction_authority,provenance,created_at)
      VALUES (?,?,?, ?,?,1,'tool','tool_reference',NULL,'staged','unknown','data','[]',?)`)
      .run(randomUUID(), botId, runId, toolCallId, invocationId, now);
    db.prepare('UPDATE runs SET checkpoint=? WHERE id=?').run(JSON.stringify({ version: 1, runId, phase: 'execute_tool',
      step: 0, invocationId, pendingToolCallId: toolCallId, updatedAt: now }), runId);
  });
  return { botId, runId, toolCallId, args, requestDigest, content };
}

afterEach(async () => {
  if (workerPool) { await workerPool.close(); workerPool = undefined; }
  store?.close();
  store = undefined;
  if (dataDirectory) rmSync(dataDirectory, { recursive: true, force: true });
  if (workspace) rmSync(workspace, { recursive: true, force: true });
  if (externalDirectory) rmSync(externalDirectory, { recursive: true, force: true });
  externalDirectory = undefined;
  dataDirectory = undefined;
  workspace = undefined;
});

describe('Native read execution through Registry and Receipt adoption', () => {
  const integration = it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry));

  integration.each(['outside', 'sensitive'] as const)('reads an approved %s file through the native boundary', async (kind) => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-approved-data-'));
    workspace = mkdtempSync(join(tmpdir(), 'qorkbot-approved-workspace-'));
    externalDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-approved-external-'));
    const target = kind === 'outside' ? join(externalDirectory, 'file.txt') : '.env';
    writeFileSync(kind === 'outside' ? target : join(workspace, target), 'approved content');
    store = await GatewayStore.open(dataDirectory);
    const scenario = seedReadScenario('read', target);
    store.transaction(db => {
      const checkpoint = db.prepare('SELECT checkpoint FROM runs WHERE id=?').get(scenario.runId)?.checkpoint;
      const now = Date.now();
      createApprovalInTransaction(db, { runId: scenario.runId, toolCallId: scenario.toolCallId,
        requestDigest: scenario.requestDigest, toolName: 'read', now, deadlineAt: now + 60_000 });
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('test-approver','user','Approver','{}','active',?)").run(now);
      db.prepare("UPDATE approvals SET status='consumed',decision='approved',approver_principal_id='test-approver',decided_at=?,consumed_at=? WHERE tool_call_id=?")
        .run(now, now, scenario.toolCallId);
      db.prepare("UPDATE tool_calls SET status='intent_committed' WHERE id=?").run(scenario.toolCallId);
      db.prepare("UPDATE runs SET status='running',checkpoint=? WHERE id=?").run(String(checkpoint), scenario.runId);
    });
    workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1,
      receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });
    const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId: scenario.toolCallId });
    expect(result).toMatchObject({ toolName: 'read', content: 'approved content' });
  }, 45_000);

  integration('applies an authorized single-file write through the persistent mutation Sandbox and Receipt path', async () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-mutation-data-'));
    workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-mutation-workspace-'));
    store = await GatewayStore.open(dataDirectory);
    const content = 'x'.repeat(65_536);
    const { runId, toolCallId } = seedReadScenario('write', 'hello.txt', undefined, true, content);
    workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000,
      receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });

    const result = await new NativeReadExecutor(store, dataDirectory, workerPool).executeMutation({ toolCallId });

    expect(result).toMatchObject({ toolName: 'write', path: 'hello.txt',
      contentDigest: createHash('sha256').update(content).digest('hex'), noOp: false });
    expect(readFileSync(join(workspace, 'hello.txt'), 'utf8')).toBe(content);
    expect(store.read((db) => db.prepare(`SELECT t.status AS toolStatus,e.outcome AS outcome,e.effect_status AS effectStatus,
      r.adopted_at AS adoptedAt,r.spool_deleted_at AS spoolDeletedAt FROM tool_calls t
      JOIN execution_instances e ON e.id=t.selected_execution_id
      JOIN execution_receipts r ON r.execution_id=t.selected_execution_id WHERE t.id=?`).get(toolCallId)))
      .toMatchObject({ toolStatus: 'succeeded', outcome: 'succeeded', effectStatus: 'confirmed',
        adoptedAt: expect.any(Number), spoolDeletedAt: expect.any(Number) });
    const preparedEvidence = store.read((db) => db.prepare(`SELECT ev.payload FROM tool_calls t
      JOIN execution_evidence ev ON ev.execution_id=t.selected_execution_id
      WHERE t.id=? AND ev.source='supervisor' AND ev.evidence_type='resource_prepared'`).get(toolCallId)?.payload);
    expect(JSON.parse(String(preparedEvidence))).toMatchObject({ boundaryVerified: true, singleFileLimitBytes: 65_536 });
    expect(() => store!.read((db) => assertRunExecutionSettlementSafe(db, runId))).not.toThrow();
    expect(workerPool.activeCount).toBe(0);
  }, 45_000);

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'persists a one-shot launch, verifies Supervisor closure and atomically adopts a read-only result', async () => {
      dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-read-data-'));
      workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-read-workspace-'));
      store = await GatewayStore.open(dataDirectory);
      const { runId, toolCallId, content } = seedReadScenario();

      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000, receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });
      const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId });
      expect(result).toMatchObject({ content, bytesRead: Buffer.byteLength(content) });
      expect(store.read((db) => db.prepare(`SELECT t.status,t.selected_execution_id AS selectedExecutionId,
          t.current_execution_id AS currentExecutionId,e.launch_status AS launchStatus,e.lifecycle_status AS lifecycleStatus,
          e.outcome,e.effect_status AS effectStatus,r.adopted_at AS adoptedAt,r.spool_deleted_at AS spoolDeletedAt
        FROM tool_calls t JOIN execution_instances e ON e.id=t.selected_execution_id
        JOIN execution_receipts r ON r.execution_id=e.id WHERE t.id=?`).get(toolCallId)))
        .toMatchObject({ status: 'succeeded', selectedExecutionId: result.executionId, currentExecutionId: null,
          launchStatus: 'closed', lifecycleStatus: 'stopped', outcome: 'succeeded', effectStatus: 'none' });
      expect(store.read((db) => db.prepare('SELECT adopted_at AS adoptedAt,spool_deleted_at AS spoolDeletedAt FROM execution_receipts WHERE execution_id=?')
        .get(result.executionId))).toMatchObject({ adoptedAt: expect.any(Number), spoolDeletedAt: expect.any(Number) });
      expect(() => store!.read((db) => assertRunExecutionSettlementSafe(db, runId))).not.toThrow();
    }, 45_000,
  );

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'starts the launch window after waiting for a reusable Worker', async () => {
      dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-read-queue-deadline-data-'));
      workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-read-queue-deadline-workspace-'));
      store = await GatewayStore.open(dataDirectory);
      const { toolCallId, content } = seedReadScenario();
      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000,
        receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });
      const heldLease = await workerPool.acquire();
      await new Promise((resolve) => setTimeout(resolve, 10_100));
      heldLease.release();

      const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId });
      expect(result).toMatchObject({ content, bytesRead: Buffer.byteLength(content) });
      expect(store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE id=?').get(toolCallId)))
        .toEqual({ status: 'succeeded' });
    }, 45_000,
  );

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'matches a bounded workspace glob through the real Engine and adopts its Receipt', async () => {
      dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-glob-data-'));
      workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-glob-workspace-'));
      store = await GatewayStore.open(dataDirectory);
      const { toolCallId } = seedReadScenario('glob', '**/*.txt');
      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000, receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });
      const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId });
      expect(result).toMatchObject({ toolName: 'glob', matches: ['hello.txt'] });
      expect(store.read((db) => db.prepare('SELECT status,logical_result FROM tool_calls WHERE id=?').get(toolCallId)))
        .toEqual({ status: 'succeeded', logical_result: JSON.stringify({ matches: ['hello.txt'] }) });
      expect(store.read((db) => db.prepare('SELECT adopted_at,spool_deleted_at FROM execution_receipts WHERE execution_id=?').get(result.executionId)))
        .toMatchObject({ adopted_at: expect.any(Number), spool_deleted_at: expect.any(Number) });
    }, 45_000,
  );

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'searches workspace text through the real Engine and adopts matching lines', async () => {
      dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-grep-data-'));
      workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-grep-workspace-'));
      store = await GatewayStore.open(dataDirectory);
      const { toolCallId } = seedReadScenario('grep', 'Registry-backed');
      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000, receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });
      const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId });
      const matches = [{ line: 1, path: 'hello.txt', text: 'Registry-backed isolated read' }];
      expect(result).toMatchObject({ toolName: 'grep', matches });
      expect(store.read((db) => db.prepare('SELECT status,logical_result FROM tool_calls WHERE id=?').get(toolCallId)))
        .toEqual({ status: 'succeeded', logical_result: JSON.stringify({ matches }) });
      expect(store.read((db) => db.prepare('SELECT adopted_at,spool_deleted_at FROM execution_receipts WHERE execution_id=?').get(result.executionId)))
        .toMatchObject({ adopted_at: expect.any(Number), spool_deleted_at: expect.any(Number) });
    }, 45_000,
  );

});

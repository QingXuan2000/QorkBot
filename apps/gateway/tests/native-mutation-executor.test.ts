import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import type { ControlPlaneCapacityProtection } from '../src/modules/ops/control-plane-capacity-protection.js';
import type { WorkspaceProjectQuotaVerifier } from '../src/modules/ops/workspace-project-quota.js';
import { NativeMutationExecutor } from '../src/modules/execution/native-mutation-executor.js';
import { registerWorkspaceUsageStorageCommands, WorkspaceUsageService } from '../src/modules/ops/workspace-usage.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { StorageWriteCommandProcessor } from '../src/modules/store/storage-write-processor.js';
import { StorageWriteCommandQueue } from '../src/modules/store/storage-write-command-queue.js';
import type { WorkerPool } from '../src/worker/pool.js';

let dataDir: string;
let workspace: string;
let store: GatewayStore;
let writes: StorageWriteCommandQueue;
let usage: WorkspaceUsageService;

async function setup(minimumFreeBytes: number) {
  dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-native-mutation-gate-'));
  workspace = join(dataDir, 'workspace');
  await mkdir(workspace);
  await writeFile(join(workspace, 'target.txt'), 'before');
  store = await GatewayStore.open(join(dataDir, 'data'));
  const processor = new StorageWriteCommandProcessor(store);
  registerWorkspaceUsageStorageCommands(processor);
  writes = new StorageWriteCommandQueue(processor);
  usage = new WorkspaceUsageService(store, pino({ level: 'silent' }), {
    softLimitBytes: 1024,
    stopThresholdBytes: 4096,
    maxFiles: 100,
    maxSingleFileBytes: 65_536,
    scanIntervalMs: 60_000,
    minimumFreeBytes,
  }, writes);

  const botId = randomUUID();
  const runId = randomUUID();
  const toolCallId = randomUUID();
  const profileId = randomUUID();
  const invocationId = randomUUID();
  const now = Date.now();
  store.transaction((db) => {
    db.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,active_run_id,current_permission_profile_id,created_at,updated_at)
      VALUES (?,?,'enabled',?,'mock/default',?,?,?,?)`).run(botId, botId, workspace, runId, profileId, now, now);
    db.prepare('INSERT INTO permission_profiles(id,bot_id,version,profile,created_at) VALUES (?,?,1,?,?)')
      .run(profileId, botId, JSON.stringify({ tools: { write: true } }), now);
    db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,
      trigger_snapshot,deadline_at,created_at,updated_at) VALUES (?,?,?,1,1,'running','interactive','{}',?,?,?)`)
      .run(runId, botId, profileId, now + 60_000, now, now);
    db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,
      request_digest,request_snapshot,response,created_at) VALUES (?,?,1,'fixture','fixture','completed','succeeded',
      'reported',?,'{}',?,?)`).run(invocationId, runId, 'a'.repeat(64), '{}', now);
    db.prepare(`INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,provider_tool_call_id,ordinal,tool_name,arguments,
      request_digest,status,idempotency_class,created_at,updated_at)
      VALUES (?,?,?,?,?,1,'write',?,?,'intent_committed','conditional_idempotent',?,?)`)
      .run(toolCallId, botId, runId, invocationId, randomUUID(), JSON.stringify({ path: 'target.txt', content: 'after' }), 'b'.repeat(64), now, now);
    db.prepare(`INSERT INTO messages(id,bot_id,run_id,tool_call_id,model_invocation_id,message_ordinal,role,source,content,
      visibility,content_trust,instruction_authority,provenance,created_at)
      VALUES (?,?,?, ?,?,1,'tool','tool_reference',NULL,'staged','unknown','data','[]',?)`)
      .run(randomUUID(), botId, runId, toolCallId, invocationId, now);
    db.prepare('UPDATE runs SET checkpoint=? WHERE id=?').run(JSON.stringify({ version: 1, runId, phase: 'execute_tool',
      step: 0, invocationId, pendingToolCallId: toolCallId, updatedAt: now }), runId);
  });
  return { botId, toolCallId };
}

afterEach(async () => {
  await usage?.stop();
  await writes?.close({ rejectQueuedStreaming: false });
  store?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('Native Mutation Executor capacity gates', () => {
  it('rejects insufficient workspace headroom before consulting control-plane capacity or launching an Execution', async () => {
    const { toolCallId } = await setup(Number.MAX_SAFE_INTEGER);
    const ensureProtection = vi.fn(async () => ({ status: 'protected' }));
    const verifyQuota = vi.fn(async () => true);
    const executor = new NativeMutationExecutor(store, dataDir, {} as WorkerPool, writes,
      { ensureProtection } as unknown as ControlPlaneCapacityProtection, usage, { verify: verifyQuota } as unknown as WorkspaceProjectQuotaVerifier);

    await expect(executor.execute({ toolCallId })).rejects.toThrow('native_mutation_workspace_capacity_unavailable');

    expect(ensureProtection).not.toHaveBeenCalled();
    expect(verifyQuota).toHaveBeenCalledTimes(1);
    expect(await readFile(join(workspace, 'target.txt'), 'utf8')).toBe('before');
    expect(store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE id=?').get(toolCallId)?.status)).toBe('intent_committed');
    expect(store.read((db) => db.prepare('SELECT COUNT(*) AS count FROM execution_instances').get()?.count)).toBe(0);
  });

  it('rejects an unprotected control plane after workspace preflight and before launching an Execution', async () => {
    const { toolCallId } = await setup(1);
    const ensureProtection = vi.fn(async () => ({ status: 'unavailable' }));
    const verifyQuota = vi.fn(async () => true);
    const executor = new NativeMutationExecutor(store, dataDir, {} as WorkerPool, writes,
      { ensureProtection } as unknown as ControlPlaneCapacityProtection, usage, { verify: verifyQuota } as unknown as WorkspaceProjectQuotaVerifier);

    await expect(executor.execute({ toolCallId })).rejects.toThrow('native_mutation_capacity_unavailable');

    expect(verifyQuota).toHaveBeenCalledTimes(1);
    expect(ensureProtection).toHaveBeenCalledTimes(1);
    expect(await readFile(join(workspace, 'target.txt'), 'utf8')).toBe('before');
    expect(store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE id=?').get(toolCallId)?.status)).toBe('intent_committed');
    expect(store.read((db) => db.prepare('SELECT COUNT(*) AS count FROM execution_instances').get()?.count)).toBe(0);
  });

  it('rejects missing or mismatched project quota before scanning capacity or launching an Execution', async () => {
    const { toolCallId } = await setup(1);
    const ensureProtection = vi.fn(async () => ({ status: 'protected' }));
    const ensureHeadroom = vi.spyOn(usage, 'ensureMutationHeadroom');
    const verifyQuota = vi.fn(async () => false);
    const executor = new NativeMutationExecutor(store, dataDir, {} as WorkerPool, writes,
      { ensureProtection } as unknown as ControlPlaneCapacityProtection, usage,
      { verify: verifyQuota } as unknown as WorkspaceProjectQuotaVerifier);

    await expect(executor.execute({ toolCallId })).rejects.toThrow('native_mutation_workspace_quota_unavailable');

    expect(verifyQuota).toHaveBeenCalledTimes(1);
    expect(ensureHeadroom).not.toHaveBeenCalled();
    expect(ensureProtection).not.toHaveBeenCalled();
    expect(await readFile(join(workspace, 'target.txt'), 'utf8')).toBe('before');
    expect(store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE id=?').get(toolCallId)?.status)).toBe('intent_committed');
    expect(store.read((db) => db.prepare('SELECT COUNT(*) AS count FROM execution_instances').get()?.count)).toBe(0);
  });

  it('checks every enabled Bot quota binding before mutation capability publication', async () => {
    const { botId } = await setup(1);
    const verifyMany = vi.fn(async (targets: { botId: string; workspacePath: string }[]) => ({
      verified: targets.length > 0, checkedBotCount: targets.length, failedBotIds: [],
    }));
    const verify = vi.fn(async () => true);
    const executor = new NativeMutationExecutor(store, dataDir, {} as WorkerPool, writes,
      {} as ControlPlaneCapacityProtection, usage,
      { verifyMany, verify } as unknown as WorkspaceProjectQuotaVerifier);

    await expect(executor.verifyEnabledWorkspaceQuotas()).resolves.toEqual({
      verified: true, checkedBotCount: 1, failedBotIds: [],
    });
    expect(verifyMany).toHaveBeenCalledWith([{ botId, workspacePath: workspace }], 65_536);
    await expect(executor.verifyBotWorkspaceQuota(botId)).resolves.toBe(true);
    expect(verify).toHaveBeenCalledWith(botId, workspace, 65_536);

    store.transaction((db) => db.prepare("UPDATE bots SET lifecycle_status='paused' WHERE id=?").run(botId));
    await expect(executor.verifyEnabledWorkspaceQuotas()).resolves.toEqual({
      verified: false, checkedBotCount: 0, failedBotIds: [],
    });
    expect(verifyMany).toHaveBeenLastCalledWith([], 65_536);
    await expect(executor.verifyBotWorkspaceQuota(botId)).resolves.toBe(false);
    expect(verify).toHaveBeenCalledTimes(1);
  });

});

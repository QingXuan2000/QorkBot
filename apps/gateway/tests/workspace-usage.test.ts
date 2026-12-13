import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { WorkspaceUsageService, registerWorkspaceUsageStorageCommands } from '../src/modules/ops/workspace-usage.js';
import { StorageWriteCommandProcessor } from '../src/modules/store/storage-write-processor.js';
import { StorageWriteCommandQueue } from '../src/modules/store/storage-write-command-queue.js';

let dataDir: string;
let store: GatewayStore | undefined;
let writes: StorageWriteCommandQueue | undefined;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-workspace-usage-'));
  store = await GatewayStore.open(dataDir);
  const processor = new StorageWriteCommandProcessor(store);
  registerWorkspaceUsageStorageCommands(processor);
  writes = new StorageWriteCommandQueue(processor);
});

afterEach(async () => {
  await writes?.close();
  writes = undefined;
  store?.close();
  store = undefined;
  await rm(dataDir, { recursive: true, force: true });
});

function addBot(id: string, workspacePath: string): void {
  const now = Date.now();
  store!.transaction((db) => {
    db.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,current_permission_profile_id,created_at,updated_at)
      VALUES (?,?,'enabled',?,'mock/default',?,?,?)`).run(id, id, workspacePath, `${id}-profile`, now, now);
    db.prepare('INSERT INTO permission_profiles(id,bot_id,version,profile,created_at) VALUES (?,?,1,?,?)')
      .run(`${id}-profile`, id, '{}', now);
  });
}

function service(overrides: Partial<ConstructorParameters<typeof WorkspaceUsageService>[2]> = {}): WorkspaceUsageService {
  return new WorkspaceUsageService(store!, pino({ level: 'silent' }), {
    softLimitBytes: 4,
    stopThresholdBytes: 8,
    maxFiles: 100,
    maxSingleFileBytes: 128,
    scanIntervalMs: 60_000,
    minimumFreeBytes: 1,
    ...overrides,
  }, writes!, () => 1_800_000_000_000);
}

describe('best-effort workspace usage accounting', () => {
  it('counts nested files, records threshold status, and does not follow symlinks', async () => {
    const workspace = join(dataDir, 'bot-workspace');
    const outside = join(dataDir, 'outside.txt');
    await mkdir(join(workspace, 'nested'), { recursive: true });
    await writeFile(join(workspace, 'nested', 'a.txt'), '12345');
    await writeFile(join(workspace, 'b.txt'), '123');
    await writeFile(outside, 'outside content is ignored');
    await symlink(outside, join(workspace, 'outside-link'));
    addBot('usage-bot', workspace);
    const submit = vi.spyOn(writes!, 'submitCommand');

    await service().reconcile();

    expect(submit).toHaveBeenCalledWith('ops.workspace_usage.upsert_batch', expect.any(Object), { priority: 'streaming' });
    expect(store!.read((db) => db.prepare('SELECT scan_status AS status,total_bytes AS bytes,file_count AS files,directory_count AS directories,scanned_entries AS entries FROM workspace_usage WHERE bot_id=?').get('usage-bot')))
      .toMatchObject({ status: 'stop_threshold', bytes: expect.any(Number), files: 2, directories: 1, entries: 4 });
  });

  it('bounds scanned entries and marks missing workspaces unavailable', async () => {
    const workspace = join(dataDir, 'bounded-workspace');
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'a'), 'a');
    await writeFile(join(workspace, 'b'), 'b');
    addBot('bounded-bot', workspace);
    addBot('missing-bot', join(dataDir, 'missing'));

    await service({ maxFiles: 1 }).reconcile();

    const records = store!.read((db) => db.prepare('SELECT bot_id AS botId,scan_status AS status,scanned_entries AS entries,error_code AS errorCode FROM workspace_usage ORDER BY bot_id').all());
    expect(records).toEqual([
      { botId: 'bounded-bot', status: 'over_limit', entries: 1, errorCode: 'workspace_entry_limit_exceeded' },
      { botId: 'missing-bot', status: 'unavailable', entries: 0, errorCode: 'workspace_missing' },
    ]);
  });

  it('rejects invalid policies above the documented entry bound', () => {
    expect(() => service({ maxFiles: 200_001 })).toThrow(/policy is invalid/);
  });

  it('refreshes usage and reserves worst-case atomic replacement growth below the stop threshold', async () => {
    const workspace = join(dataDir, 'mutation-capacity-workspace');
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'target.txt'), '12345');
    addBot('mutation-capacity-bot', workspace);
    const usage = service();

    expect(await usage.ensureMutationHeadroom('mutation-capacity-bot', 2)).toBe(true);
    expect(await usage.ensureMutationHeadroom('mutation-capacity-bot', 3)).toBe(false);
    expect(await usage.ensureMutationHeadroom('mutation-capacity-bot', 129)).toBe(false);
    expect(await service({ minimumFreeBytes: Number.MAX_SAFE_INTEGER }).ensureMutationHeadroom('mutation-capacity-bot', 0)).toBe(false);
  });

  it('fails closed for missing workspace usage and over-limit workspaces', async () => {
    const workspace = join(dataDir, 'mutation-over-limit-workspace');
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'target.txt'), '123456789');
    addBot('mutation-over-limit-bot', workspace);
    addBot('mutation-missing-bot', join(dataDir, 'missing-mutation-workspace'));
    const usage = service();

    expect(await usage.ensureMutationHeadroom('mutation-over-limit-bot', 0)).toBe(false);
    expect(await usage.ensureMutationHeadroom('mutation-missing-bot', 1)).toBe(false);
    expect(await usage.ensureMutationHeadroom('unknown-bot', 1)).toBe(false);
  });
});

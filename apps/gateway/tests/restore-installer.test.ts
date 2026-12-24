import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import pino from 'pino';
import { loadConfig } from '../src/config.js';
import { GatewayInstanceLock, GatewayInstanceAlreadyActiveError } from '../src/modules/core/instance-lock.js';
import { startGateway } from '../src/kernel/gateway.js';
import { createBackupManifest, writeBackupManifest } from '../src/modules/ops/backup-manifest.js';
import { installBackupOffline } from '../src/modules/ops/restore-installer.js';
import { readRestoreState } from '../src/modules/ops/restore-state.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';

let rootDir: string;
let dataDir: string;
let backupDir: string;
let configPath: string;
let workspacePath: string;
let oldEpoch: string;
let backupSchemaVersion: number;

const backupId = '1283b32a-c4e9-4c0c-8a83-257e27e93034';
const configText = (dataPath: string) => `dataDir: ${JSON.stringify(dataPath)}\ndefault_provider: mock\nproviders:\n  mock:\n    api_mode: mock\n    models:\n      default: {}\n    default_model: default\ntools:\n  mode: mock\n`;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'qorkbot-restore-install-'));
  dataDir = join(rootDir, 'data');
  backupDir = join(rootDir, 'backup');
  configPath = join(rootDir, 'config', 'gateway.yaml');
  workspacePath = join(rootDir, 'workspace', 'demo-bot');
  await Promise.all([mkdir(dataDir), mkdir(backupDir), mkdir(join(rootDir, 'config'), { recursive: true }), mkdir(workspacePath, { recursive: true })]);
  await writeFile(configPath, `${configText(dataDir)}# current version\n`);
  await writeFile(join(workspacePath, 'old.txt'), 'old workspace\n');
  await mkdir(join(dataDir, 'evidence'), { recursive: true });
  await writeFile(join(dataDir, 'evidence', 'old-receipt.json'), '{}\n');

  await mkdir(join(backupDir, 'config'), { recursive: true });
  await mkdir(join(backupDir, 'workspaces', Buffer.from('demo-bot').toString('base64url')), { recursive: true });
  await mkdir(join(backupDir, 'evidence'), { recursive: true });
  await writeFile(join(backupDir, 'config', 'gateway.yaml'), configText(dataDir));
  await writeFile(join(backupDir, 'config', 'workspaces.json'), JSON.stringify([
    { botId: 'demo-bot', sourcePath: workspacePath, payloadPath: `workspaces/${Buffer.from('demo-bot').toString('base64url')}` },
  ]) + '\n');
  await writeFile(join(backupDir, 'workspaces', Buffer.from('demo-bot').toString('base64url'), 'README.md'), 'restored workspace\n');

  const sourceDataDir = join(rootDir, 'source-data');
  const sourceStore = await GatewayStore.open(sourceDataDir);
  oldEpoch = sourceStore.getDataEpoch();
  sourceStore.transaction((db) => {
    const now = Date.now();
    db.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,created_at,updated_at)
      VALUES ('demo-bot','Demo Bot','enabled',?,'mock/default',?,?)`).run(workspacePath, now, now);
  });
  await sourceStore.backupTo(join(backupDir, 'gateway.db'));
  backupSchemaVersion = sourceStore.getDiagnostics().schemaVersion;
  sourceStore.close();
  await writeBackupManifest(backupDir, await createBackupManifest(backupDir, {
    backupId, applicationVersion: '0.1.0', schemaVersion: backupSchemaVersion, dataEpoch: oldEpoch,
  }));
});

afterEach(async () => { await rm(rootDir, { recursive: true, force: true }); });

async function config() {
  return loadConfig({ configPath, env: { QORKBOT_DATA_DIR: dataDir } });
}

describe('offline Restore installer', () => {
  const crashCases = [
    ['journal', 'after_plan'],
    ...['configuration', 'workspace', 'evidence'].flatMap(component =>
      ['after_stage', 'after_previous_rename', 'after_install_rename'].map(point => [component, point])),
    ['database', 'after_database_prepare'],
    ['database-wal', 'after_previous_rename'],
    ['database-shm', 'after_previous_rename'],
    ['database', 'after_previous_rename'],
    ['database', 'after_install_rename'],
    ['journal', 'before_quarantine'],
    ['journal', 'after_quarantine'],
  ];
  it.each(crashCases)('recovers after SIGKILL at %s/%s', async (component, point) => {
    for (const suffix of ['', '-wal', '-shm']) {
      await writeFile(join(dataDir, 'gateway.db' + suffix), 'original' + suffix);
    }
    const fixture = fileURLToPath(new URL('./fixtures/restore-crash.mjs', import.meta.url));
    const child = spawnSync(process.execPath, ['--import', 'tsx', fixture, backupDir, configPath, component!, point!],
      { encoding: 'utf8', timeout: 30000 });
    expect(child.error).toBeUndefined();
    expect(child.signal, child.stderr).toBe('SIGKILL');
    expect(child.stdout).toBe(component + '/' + point);
    const interrupted = await readRestoreState(dataDir);
    expect(interrupted?.stage).toBe(point === 'after_quarantine' ? 'quarantined' : 'installing');
    const reloaded = await config();
    if (point === 'after_quarantine') {
      await expect(installBackupOffline(backupDir, reloaded)).rejects.toThrow('already been installed');
    } else {
      const result = await installBackupOffline(backupDir, reloaded);
      expect(result.dataEpochAfter).toBe(interrupted?.dataEpochAfter);
    }
    expect(await readRestoreState(dataDir)).toMatchObject({ stage: 'quarantined', backupId });
    expect(await readFile(configPath, 'utf8')).toBe(configText(dataDir));
    expect(await readFile(join(workspacePath, 'README.md'), 'utf8')).toBe('restored workspace\n');
    expect(await readdir(join(dataDir, 'evidence'))).toEqual([]);
    for (const suffix of ['', '-wal', '-shm']) {
      expect(await readFile(join(dataDir, `.database${suffix}.qorkbot-restore-${backupId}.previous`), 'utf8')).toBe('original' + suffix);
    }
    const store = await GatewayStore.open(dataDir);
    try {
      expect(store.getDataEpoch()).toBe(interrupted?.dataEpochAfter);
      expect(store.getDataEpoch()).not.toBe(oldEpoch);
      expect(store.getSystemMode()).toBe('paused');
    } finally { store.close(); }
  }, 45000);

  it('installs the complete payload, rotates epoch, pauses, and quarantines the restored dataset', async () => {
    await writeFile(join(dataDir, 'gateway.db-wal'), 'stale WAL bytes');
    await writeFile(join(dataDir, 'gateway.db-shm'), 'stale SHM bytes');
    const result = await installBackupOffline(backupDir, await config());
    expect(result.backupId).toBe(backupId);
    expect(result.stage).toBe('quarantined');
    expect(result.dataEpochBefore).toBe(oldEpoch);
    expect(result.dataEpochAfter).not.toBe(oldEpoch);
    expect(result.restoredComponents).toContain('database');
    expect(result.workspaceTargets).toEqual([{ botId: 'demo-bot', path: workspacePath }]);
    expect(await readFile(configPath, 'utf8')).toBe(configText(dataDir));
    expect(await readFile(join(workspacePath, 'README.md'), 'utf8')).toBe('restored workspace\n');
    expect(await readdir(join(dataDir, 'evidence'))).toEqual([]);
    await expect(stat(join(dataDir, 'gateway.db-wal'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(dataDir, '.database-wal.qorkbot-restore-' + backupId + '.previous'), 'utf8')).resolves.toBe('stale WAL bytes');
    await expect(readFile(join(dataDir, '.database-shm.qorkbot-restore-' + backupId + '.previous'), 'utf8')).resolves.toBe('stale SHM bytes');
    expect(await readRestoreState(dataDir)).toMatchObject({ stage: 'quarantined', backupId, dataEpochAfter: result.dataEpochAfter });

    const restoredStore = await GatewayStore.open(dataDir);
    expect(restoredStore.getDataEpoch()).toBe(result.dataEpochAfter);
    expect(restoredStore.getSystemMode()).toBe('paused');
    restoredStore.close();
  });

  it('remaps Workspaces into an explicit target root and updates the restored Bot database', async () => {
    const workspaceRoot = join(rootDir, 'restored-workspaces');
    await mkdir(workspaceRoot);
    const result = await installBackupOffline(backupDir, await config(), { workspaceRoot });
    const targetWorkspace = join(workspaceRoot, 'demo-bot');

    expect(result.workspaceTargets).toEqual([{ botId: 'demo-bot', path: targetWorkspace }]);
    expect(await readFile(join(targetWorkspace, 'README.md'), 'utf8')).toBe('restored workspace\n');
    expect(await readFile(join(workspacePath, 'old.txt'), 'utf8')).toBe('old workspace\n');
    const restoredStore = await GatewayStore.open(dataDir);
    expect(restoredStore.read((db) => db.prepare('SELECT workspace_path FROM bots WHERE id=?').get('demo-bot')))
      .toEqual({ workspace_path: targetWorkspace });
    restoredStore.close();
  });

  it('rejects a workspace root that is a symlink or overlaps the Data Directory', async () => {
    const workspaceRoot = join(rootDir, 'real-workspaces');
    const workspaceAlias = join(rootDir, 'workspace-alias');
    await mkdir(workspaceRoot);
    await symlink(workspaceRoot, workspaceAlias);
    await expect(installBackupOffline(backupDir, await config(), { workspaceRoot: workspaceAlias }))
      .rejects.toThrow('existing real directory without symlink traversal');
    const overlappingRoot = join(dataDir, 'evidence');
    await expect(installBackupOffline(backupDir, await config(), { workspaceRoot: overlappingRoot }))
      .rejects.toThrow('Restore workspace root must be under the Data Directory workspaces directory or outside the Data Directory');
    await expect(readRestoreState(dataDir)).resolves.toBeUndefined();
  });

  it('refuses to install while a Gateway owns the same Data Directory lock', async () => {
    const lock = await GatewayInstanceLock.acquire(dataDir);
    try {
      await expect(installBackupOffline(backupDir, await config())).rejects.toBeInstanceOf(GatewayInstanceAlreadyActiveError);
    } finally { await lock.release(); }
  });

  it('resumes when interrupted after an atomic target rename but before the journal update', async () => {
    let injected = false;
    const activeConfig = await config();
    await expect(installBackupOffline(backupDir, activeConfig, { faultPoint: (component, point) => {
      if (!injected && component === 'configuration' && point === 'after_install_rename') {
        injected = true;
        throw new Error('injected_restore_interruption');
      }
    } })).rejects.toThrow('injected_restore_interruption');
    const interruptedState = await readRestoreState(dataDir);
    expect(interruptedState).toMatchObject({ stage: 'installing' });
    expect(interruptedState?.completedComponents).not.toContain('configuration');
    await expect(startGateway({ config: activeConfig, logger: pino({ level: 'silent' }) }))
      .rejects.toThrow('Restore installation is incomplete');
    await expect(stat(join(dataDir, 'gateway.db'))).rejects.toMatchObject({ code: 'ENOENT' });

    const resumed = await installBackupOffline(backupDir, activeConfig);
    expect(resumed.stage).toBe('quarantined');
    expect(resumed.restoredComponents).toContain('database');
    expect(await readRestoreState(dataDir)).toMatchObject({ stage: 'quarantined', backupId });
  });

  it('rebuilds a staged configuration after interruption before its phase is journaled', async () => {
    let injected = false;
    const activeConfig = await config();
    await expect(installBackupOffline(backupDir, activeConfig, { faultPoint: (component, point) => {
      if (!injected && component === 'configuration' && point === 'after_stage') {
        injected = true;
        throw new Error('injected_restore_stage_interruption');
      }
    } })).rejects.toThrow('injected_restore_stage_interruption');

    const state = await readRestoreState(dataDir);
    expect(state?.operations.find((operation) => operation.component === 'configuration')?.phase).toBe('planned');
    await expect(readFile(join(rootDir, 'config', `.configuration.qorkbot-restore-${backupId}.stage`), 'utf8'))
      .resolves.toBe(configText(dataDir));
    const resumed = await installBackupOffline(backupDir, activeConfig);
    expect(resumed.stage).toBe('quarantined');
    expect(await readFile(configPath, 'utf8')).toBe(configText(dataDir));
  });

  it('rebuilds the staged SQLite snapshot after interruption before its phase is journaled', async () => {
    let injected = false;
    const activeConfig = await config();
    await expect(installBackupOffline(backupDir, activeConfig, { faultPoint: (component, point) => {
      if (!injected && component === 'database' && point === 'after_database_prepare') {
        injected = true;
        throw new Error('injected_restore_database_stage_interruption');
      }
    } })).rejects.toThrow('injected_restore_database_stage_interruption');

    const state = await readRestoreState(dataDir);
    expect(state?.operations.find((operation) => operation.component === 'database')?.phase).toBe('planned');
    const stagedDatabase = await stat(join(dataDir, `.database.qorkbot-restore-${backupId}.stage`));
    expect(stagedDatabase.isFile()).toBe(true);
    const resumed = await installBackupOffline(backupDir, activeConfig);
    expect(resumed.stage).toBe('quarantined');
    expect(resumed.workspaceTargets).toEqual([{ botId: 'demo-bot', path: workspacePath }]);
  });

  it('resumes when interrupted after preserving the original target but before journal update', async () => {
    let injected = false;
    const activeConfig = await config();
    await expect(installBackupOffline(backupDir, activeConfig, { faultPoint: (component, point) => {
      if (!injected && component === 'configuration' && point === 'after_previous_rename') {
        injected = true;
        throw new Error('injected_restore_previous_rename');
      }
    } })).rejects.toThrow('injected_restore_previous_rename');
    expect(await readRestoreState(dataDir)).toMatchObject({ stage: 'installing' });
    expect(await readFile(join(rootDir, 'config', `.configuration.qorkbot-restore-${backupId}.previous`), 'utf8'))
      .toContain('# current version');

    expect(await readFile(configPath, 'utf8')).toContain('# current version');
    const resumed = await installBackupOffline(backupDir, await config());
    expect(await readFile(join(rootDir, 'config', `.configuration.qorkbot-restore-${backupId}.previous`), 'utf8'))
      .toContain('# current version');
    expect(resumed.stage).toBe('quarantined');
    expect(await readFile(configPath, 'utf8')).toBe(configText(dataDir));
  });

  it('resumes when interrupted after installing SQLite but before journal update', async () => {
    let injected = false;
    await expect(installBackupOffline(backupDir, await config(), { faultPoint: (component, point) => {
      if (!injected && component === 'database' && point === 'after_install_rename') {
        injected = true;
        throw new Error('injected_restore_database_rename');
      }
    } })).rejects.toThrow('injected_restore_database_rename');
    expect(await readRestoreState(dataDir)).toMatchObject({ stage: 'installing' });

    const resumed = await installBackupOffline(backupDir, await config());
    expect(resumed.stage).toBe('quarantined');
    expect(resumed.dataEpochAfter).not.toBe(oldEpoch);
    expect(await readRestoreState(dataDir)).toMatchObject({ stage: 'quarantined', backupId });
  });

  it('quarantines queued and owned runs in the restored database with counts and audit events', async () => {
    const sourceStore = await GatewayStore.open(join(rootDir, 'source-data'));
    const now = Date.now();
    sourceStore.transaction((db) => {
      const insert = db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,created_at,updated_at)
        VALUES (?,?,NULL,?,1,?,'interactive','{}',?,?)`);
      insert.run('running-run', 'demo-bot', 1, 'running', now - 1, now - 1);
      insert.run('queued-run', 'demo-bot', 2, 'queued', now, now);
      db.prepare('UPDATE bots SET active_run_id=?,next_admission_sequence=3,updated_at=? WHERE id=?')
        .run('running-run', now, 'demo-bot');
    });
    await sourceStore.backupTo(join(backupDir, 'gateway.db'));
    sourceStore.close();
    await writeBackupManifest(backupDir, await createBackupManifest(backupDir, {
      backupId, applicationVersion: '0.1.0', schemaVersion: backupSchemaVersion, dataEpoch: oldEpoch,
    }));

    const result = await installBackupOffline(backupDir, await config());
    expect(result).toMatchObject({ stage: 'quarantined', historicalRunsInManualReview: 1, queuedRunsAborted: 1 });
    const restoredStore = await GatewayStore.open(dataDir);
    try {
      expect(restoredStore.read((db) => db.prepare('SELECT id,status FROM runs ORDER BY id').all()))
        .toEqual([{ id: 'queued-run', status: 'aborted' }, { id: 'running-run', status: 'manual_review' }]);
      expect(restoredStore.read((db) => db.prepare('SELECT active_run_id FROM bots WHERE id=?').get('demo-bot')))
        .toEqual({ active_run_id: null });
      expect(restoredStore.read((db) => db.prepare('SELECT type FROM events WHERE run_id=? ORDER BY type').all('queued-run')))
        .toEqual([{ type: 'run.aborted' }]);
      expect(restoredStore.read((db) => db.prepare('SELECT type,payload FROM events WHERE run_id=?').all('running-run')))
        .toMatchObject([{ type: 'run.restore_quarantined', payload: expect.stringContaining('running') }]);
      expect(restoredStore.getSystemMode()).toBe('paused');
    } finally { restoredStore.close(); }
  });

  it('refuses an archived config that would replace the active default provider', async () => {
    const conflictingConfig = configText(dataDir).replace('default_provider: mock', 'default_provider: deepseek')
      .replace('  mock:\n    api_mode: mock\n    models:\n      default: {}\n    default_model: default',
        '  deepseek:\n    api: https://api.example.invalid/v1\n    key_env: TEST_API_KEY\n    api_mode: chat_completions\n    models:\n      default: {}\n    default_model: default');
    await writeFile(join(backupDir, 'config', 'gateway.yaml'), conflictingConfig);
    await writeBackupManifest(backupDir, await createBackupManifest(backupDir, {
      backupId, applicationVersion: '0.1.0', schemaVersion: backupSchemaVersion, dataEpoch: oldEpoch,
    }));
    await expect(installBackupOffline(backupDir, await config())).rejects.toThrow('refusing to replace the user\'s provider choice');
    await expect(readRestoreState(dataDir)).resolves.toBeUndefined();
  });

  it('refuses an archived config whose original Data Directory differs from the active one', async () => {
    const sourceDataDir = join(rootDir, 'source-host-data');
    await writeFile(join(backupDir, 'config', 'gateway.yaml'), configText(sourceDataDir));
    await writeBackupManifest(backupDir, await createBackupManifest(backupDir, {
      backupId, applicationVersion: '0.1.0', schemaVersion: backupSchemaVersion, dataEpoch: oldEpoch,
    }));

    await expect(installBackupOffline(backupDir, await config()))
      .rejects.toThrow('Backup configuration names a different Data Directory');
    await expect(readRestoreState(dataDir)).resolves.toBeUndefined();
  });
});

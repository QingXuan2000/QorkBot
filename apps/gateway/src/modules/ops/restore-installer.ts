import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, chown, copyFile, link, lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig, type GatewayConfig } from '../../config.js';
import { GatewayInstanceLock } from '../core/instance-lock.js';
import { assertOwnershipInvariant, GatewayStore } from '../store/sqlite-store.js';
import { gatewayMigrations } from '../store/migrations/index.js';
import { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';
import { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import { verifyBackupManifest, type BackupManifest } from './backup-manifest.js';
import { persistRestoreState, readRestoreState, type RestoreInstallOperation, type RestoreState } from './restore-state.js';
import { registerOfflineRestoreStorageCommands } from './restore-storage-commands.js';
import { WorkspaceProjectQuotaVerifier } from './workspace-project-quota.js';

interface WorkspaceMapping { botId: string; sourcePath: string; payloadPath: string }
interface PlannedTarget { component: string; source: string | null; targetPath: string; directory: boolean; payloadPrefix: string; removeTarget?: boolean }

export interface OfflineRestoreResult {
  backupId: string;
  stage: 'quarantined';
  dataEpochBefore: string;
  dataEpochAfter: string;
  restoredComponents: string[];
  historicalRunsInManualReview: number;
  queuedRunsAborted: number;
  preservedPreviousPaths: string[];
  workspaceTargets: Array<{ botId: string; path: string }>;
}

export type RestoreInstallFaultPoint = (component: string, point: 'after_plan' | 'before_quarantine' | 'after_quarantine' | 'after_stage' | 'after_database_prepare' | 'after_previous_rename' | 'after_install_rename') => void | Promise<void>;
export interface OfflineRestoreOptions {
  workspaceRoot?: string;
  faultPoint?: RestoreInstallFaultPoint;
}

function containsPath(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isDataWorkspace(dataDir: string, path: string): boolean {
  const root = join(dataDir, 'workspaces');
  return path !== root && containsPath(root, path);
}

function decodeWorkspaceMappings(value: unknown): WorkspaceMapping[] {
  if (!Array.isArray(value)) throw new Error('Backup workspace mapping must be an array.');
  const ids = new Set<string>();
  const paths = new Set<string>();
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object') throw new Error('Backup workspace mapping contains an invalid entry.');
    const mapping = entry as Partial<WorkspaceMapping>;
    if (typeof mapping.botId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(mapping.botId)
      || typeof mapping.sourcePath !== 'string' || !isAbsolute(mapping.sourcePath)
      || typeof mapping.payloadPath !== 'string'
      || mapping.payloadPath !== `workspaces/${Buffer.from(mapping.botId, 'utf8').toString('base64url')}`
      || ids.has(mapping.botId) || paths.has(resolve(mapping.sourcePath))) {
      throw new Error('Backup workspace mapping contains an unsafe or duplicate destination.');
    }
    ids.add(mapping.botId);
    paths.add(resolve(mapping.sourcePath));
    return mapping as WorkspaceMapping;
  });
}

async function copyTree(sourcePath: string, destinationPath: string, existingRoot = false, owner?: { uid: number; gid: number }): Promise<void> {
  const source = resolve(sourcePath);
  const sourceInfo = await lstat(source);
  if (sourceInfo.isSymbolicLink() || !sourceInfo.isDirectory()) throw new Error(`Restore source must be a real directory: ${source}`);
  if (!existingRoot) await mkdir(destinationPath, { recursive: false, mode: 0o700 });
  if (existingRoot && !owner) {
    const root = await lstat(destinationPath);
    owner = { uid: root.uid, gid: root.gid };
  }
  if (owner && process.getuid?.() === 0) await chown(destinationPath, owner.uid, owner.gid);
  for (const name of await readdir(source)) {
    const from = join(source, name);
    const to = join(destinationPath, name);
    const info = await lstat(from);
    if (info.isSymbolicLink()) throw new Error(`Restore source contains a symlink: ${from}`);
    if (info.isDirectory()) await copyTree(from, to, false, owner);
    else if (info.isFile()) {
      await copyFile(from, to, constants.COPYFILE_EXCL);
      if (owner && process.getuid?.() === 0) await chown(to, owner.uid, owner.gid);
      await chmod(to, info.mode & 0o777);
      const file = await open(to, constants.O_RDONLY);
      try { await file.sync(); } finally { await file.close(); }
    } else throw new Error(`Restore source contains a special file: ${from}`);
  }
  await chmod(destinationPath, sourceInfo.mode & 0o777);
  const directory = await open(destinationPath, constants.O_RDONLY);
  try { await directory.sync(); } finally { await directory.close(); }
}

async function planTarget(targetPath: string, component: string, backupId: string, directory: boolean, preparedQuotaStage = false): Promise<RestoreInstallOperation> {
  const parent = dirname(targetPath);
  if (await realpath(parent) !== parent) throw new Error(`Restore target parent must not traverse symlinks: ${parent}`);
  const stagePath = join(parent, `.${component}.qorkbot-restore-${backupId}.stage`);
  const previousPath = join(parent, `.${component}.qorkbot-restore-${backupId}.previous`);
  if ((!preparedQuotaStage && await safeLstat(stagePath)) || await safeLstat(previousPath)) throw new Error(`Restore staging path already exists for ${component}.`);
  let originalInfo: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    originalInfo = await lstat(targetPath);
    if (originalInfo.isSymbolicLink() || (directory ? !originalInfo.isDirectory() : !originalInfo.isFile())) {
      throw new Error(`Restore target has an unsafe or incompatible type: ${targetPath}`);
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return {
    component, targetPath, stagedPath: stagePath, previousPath,
    hadOriginal: Boolean(originalInfo), originalDevice: originalInfo ? Number(originalInfo.dev) : null, originalInode: originalInfo ? Number(originalInfo.ino) : null,
    directory, removeTarget: false, phase: 'planned',
  };
}

async function stagePlannedTarget(source: string | null, operation: RestoreInstallOperation, quotaBotId?: string,
  serviceOwner?: { uid: number; gid: number }): Promise<void> {
  if (operation.removeTarget || operation.phase === 'installed') return;
  const stagePath = operation.stagedPath;
  const existingStage = await safeLstat(stagePath);
  if (quotaBotId) {
    if (!existingStage || !await new WorkspaceProjectQuotaVerifier().verifyRestoreStage(quotaBotId, stagePath, operation.targetPath)) {
      throw new Error(`Restore requires a verified project quota staging directory for Bot ${quotaBotId}.`);
    }
    if ((await readdir(stagePath)).length) {
      throw new Error(`Quota staging directory is not empty; inspect it before retrying Restore: ${stagePath}`);
    }
    if (!source) throw new Error('Quota staging requires a workspace source.');
    await copyTree(source, stagePath, true);
    return;
  }
  if (existingStage) {
    if (existingStage.isSymbolicLink() || (operation.directory ? !existingStage.isDirectory() : !existingStage.isFile())) {
      throw new Error(`Restore staging path has an unsafe or incompatible type: ${stagePath}`);
    }
    await rm(stagePath, { recursive: operation.directory, force: false });
  }
  try {
    if (source === null) {
      await mkdir(stagePath, { mode: 0o700 });
      if (serviceOwner && process.getuid?.() === 0) await chown(stagePath, serviceOwner.uid, serviceOwner.gid);
    }
    else if (operation.directory) await copyTree(source, stagePath, false, serviceOwner);
    else {
      await copyFile(source, stagePath, constants.COPYFILE_EXCL);
      const original = operation.component === 'configuration' ? await lstat(operation.targetPath) : undefined;
      if (original && process.getuid?.() === 0) await chown(stagePath, original.uid, original.gid);
      await chmod(stagePath, original ? original.mode & 0o777 : 0o600);
      const file = await open(stagePath, constants.O_RDONLY);
      try { await file.sync(); } finally { await file.close(); }
    }
  } catch (error) {
    await rm(stagePath, { recursive: operation.directory, force: true }).catch(() => undefined);
    throw error;
  }
}

async function persistUpdatedState(dataDir: string, state: RestoreState, operations: RestoreInstallOperation[]): Promise<RestoreState> {
  const completedComponents = operations.filter((operation) => operation.phase === 'installed').map((operation) => operation.component);
  const updated: RestoreState = { ...state, operations, completedComponents, updatedAt: new Date().toISOString() };
  await persistRestoreState(dataDir, updated);
  return updated;
}

async function reconcileCompletedRenames(dataDir: string, stateInput: RestoreState): Promise<RestoreState> {
  const operations = [...stateInput.operations];
  let changed = false;
  for (let index = 0; index < operations.length; index += 1) {
    const operation = operations[index]!;
    if (operation.phase === 'installed') continue;
    const target = await safeLstat(operation.targetPath);
    const staged = await safeLstat(operation.stagedPath);
    const previous = await safeLstat(operation.previousPath);
    if (target?.isSymbolicLink() || staged?.isSymbolicLink() || previous?.isSymbolicLink()) {
      throw new Error(`Restore journal path became a symlink: ${operation.component}`);
    }
    if (operation.hadOriginal && previous
      && (previous.dev !== operation.originalDevice || previous.ino !== operation.originalInode)) {
      throw new Error(`Preserved Restore target identity does not match the journal: ${operation.component}`);
    }
    const removed = operation.removeTarget && !target && (!operation.hadOriginal || Boolean(previous));
    const configStillLinked = operation.component === 'configuration' && previous && target
      && previous.dev === target.dev && previous.ino === target.ino;
    const installed = !operation.removeTarget && !staged && Boolean(target) && !configStillLinked
      && (operation.hadOriginal ? Boolean(previous) : !previous);
    if (removed || installed) {
      operations[index] = { ...operation, phase: 'installed' };
      changed = true;
    } else if (operation.hadOriginal && !target && staged && previous && operation.phase !== 'previous_saved') {
      operations[index] = { ...operation, phase: 'previous_saved' };
      changed = true;
    }
  }
  return changed ? persistUpdatedState(dataDir, stateInput, operations) : stateInput;
}

async function applyOperations(dataDir: string, stateInput: RestoreState, lock: GatewayInstanceLock, faultPoint?: RestoreInstallFaultPoint): Promise<RestoreState> {
  let state = stateInput;
  for (let index = 0; index < state.operations.length; index += 1) {
    lock.assertHeld();
    const operation = state.operations[index]!;
    const exists = async (path: string) => {
      try { return await lstat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
    };
    let target = await exists(operation.targetPath);
    let staged = await exists(operation.stagedPath);
    let previous = await exists(operation.previousPath);
    if (target?.isSymbolicLink() || staged?.isSymbolicLink() || previous?.isSymbolicLink()) {
      throw new Error(`Restore journal path became a symlink: ${operation.component}`);
    }
    if (operation.hadOriginal && previous
      && (previous.dev !== operation.originalDevice || previous.ino !== operation.originalInode)) {
      throw new Error(`Preserved Restore target identity does not match the journal: ${operation.component}`);
    }
    if (operation.phase === 'installed') {
      if (operation.removeTarget ? Boolean(target || staged) : !target || staged) throw new Error(`Installed Restore component does not match its journal: ${operation.component}`);
      continue;
    }
    if (operation.removeTarget) {
      if (target && !operation.hadOriginal) throw new Error(`Unexpected sidecar appeared during Restore: ${operation.targetPath}`);
      if (target && !previous) {
        if (target.dev !== operation.originalDevice || target.ino !== operation.originalInode) throw new Error(`SQLite sidecar identity changed during Restore: ${operation.component}`);
        await rename(operation.targetPath, operation.previousPath);
        await syncParent(operation.targetPath);
        await faultPoint?.(operation.component, 'after_previous_rename');
        const next = [...state.operations];
        next[index] = { ...operation, phase: 'previous_saved' };
        state = await persistUpdatedState(dataDir, state, next);
        target = undefined;
        previous = await exists(operation.previousPath);
      }
      if (!target && (!operation.hadOriginal || previous)) {
        const next = [...state.operations];
        next[index] = { ...operation, phase: 'installed' };
        state = await persistUpdatedState(dataDir, state, next);
        continue;
      }
      throw new Error(`Restore sidecar cannot be removed safely: ${operation.component}`);
    }
    // The offline CLI must be able to reload YAML at every crash boundary.
    const keepConfig = operation.component === 'configuration';
    if (staged && target) {
      if (!operation.hadOriginal || (previous && !keepConfig)) throw new Error(`Restore component paths are ambiguous: ${operation.component}`);
      if (target.dev !== operation.originalDevice || target.ino !== operation.originalInode) throw new Error(`Restore target identity changed during installation: ${operation.component}`);
      if (!previous) {
        if (keepConfig) await link(operation.targetPath, operation.previousPath);
        else await rename(operation.targetPath, operation.previousPath);
        await syncParent(operation.targetPath);
        await faultPoint?.(operation.component, 'after_previous_rename');
      }
      const next = [...state.operations];
      next[index] = { ...operation, phase: 'previous_saved' };
      state = await persistUpdatedState(dataDir, state, next);
    }
    staged = await exists(operation.stagedPath);
    target = await exists(operation.targetPath);
    previous = await exists(operation.previousPath);
    const originalConfig = keepConfig && target && previous && target.isFile()
      && target.dev === previous.dev && target.ino === previous.ino
      && target.dev === operation.originalDevice && target.ino === operation.originalInode;
    if (staged && (!target || originalConfig) && (operation.hadOriginal ? Boolean(previous) : !previous)) {
      lock.assertHeld();
      await rename(operation.stagedPath, operation.targetPath);
      await syncParent(operation.targetPath);
      await faultPoint?.(operation.component, 'after_install_rename');
      const next = [...state.operations];
      next[index] = { ...operation, phase: 'installed' };
      state = await persistUpdatedState(dataDir, state, next);
      continue;
    }
    if (!staged && target && (operation.hadOriginal ? Boolean(previous) : !previous)) {
      const next = [...state.operations];
      next[index] = { ...operation, phase: 'installed' };
      state = await persistUpdatedState(dataDir, state, next);
      continue;
    }
    throw new Error(`Restore component cannot be resumed safely: ${operation.component}`);
  }
  return state;
}

async function syncParent(path: string): Promise<void> {
  const parent = await open(dirname(path), constants.O_RDONLY);
  try { await parent.sync(); } finally { await parent.close(); }
}

function validateTargetSeparation(targets: PlannedTarget[], dataDir: string, backupRoot: string): void {
  const external = targets.filter((target) => !['database', 'database-wal', 'database-shm', 'evidence'].includes(target.component));
  for (let i = 0; i < external.length; i += 1) {
    const target = resolve(external[i]!.targetPath);
    const allowedDataWorkspace = external[i]!.component.startsWith('workspace-') && isDataWorkspace(dataDir, target);
    if ((containsPath(dataDir, target) && !allowedDataWorkspace) || containsPath(target, dataDir)
      || containsPath(backupRoot, target) || containsPath(target, backupRoot)) {
      throw new Error(`Restore target overlaps the Data Directory or backup: ${target}`);
    }
    for (let j = 0; j < i; j += 1) {
      const other = resolve(external[j]!.targetPath);
      if (containsPath(other, target) || containsPath(target, other)) throw new Error('Restore targets overlap each other.');
    }
  }
}

async function hashFile(path: string): Promise<{ sizeBytes: number; sha256: string }> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let sizeBytes = 0;
  try {
    if (!(await file.stat()).isFile()) throw new Error(`Restore payload is not a regular file: ${path}`);
    while (true) {
      const { bytesRead } = await file.read(buffer, 0, buffer.byteLength, null);
      if (!bytesRead) break;
      sizeBytes += bytesRead;
      if (!Number.isSafeInteger(sizeBytes)) throw new Error(`Restore payload is too large: ${path}`);
      hash.update(buffer.subarray(0, bytesRead));
    }
    return { sizeBytes, sha256: hash.digest('hex') };
  } finally { await file.close(); }
}

async function inventoryDirectory(root: string): Promise<Array<{ path: string; sizeBytes: number; sha256: string }>> {
  const files: Array<{ path: string; sizeBytes: number; sha256: string }> = [];
  const visit = async (directory: string, prefix: string): Promise<void> => {
    for (const name of (await readdir(directory)).sort()) {
      const path = join(directory, name);
      const info = await lstat(path);
      const relativePath = prefix ? `${prefix}/${name}` : name;
      if (info.isSymbolicLink()) throw new Error(`Restore target contains a symlink: ${path}`);
      if (info.isDirectory()) await visit(path, relativePath);
      else if (info.isFile()) files.push({ path: relativePath, ...(await hashFile(path)) });
      else throw new Error(`Restore target contains a special file: ${path}`);
    }
  };
  await visit(root, '');
  return files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

async function assertTargetMatchesBackup(target: PlannedTarget, manifest: BackupManifest): Promise<void> {
  const prefix = target.payloadPrefix;
  if (target.component === 'database') return;
  if (!target.directory) {
    const expected = manifest.files.find((entry) => entry.path === prefix);
    if (!expected) throw new Error(`Backup manifest does not contain ${prefix}.`);
    const actual = await hashFile(target.targetPath);
    if (actual.sizeBytes !== expected.sizeBytes || actual.sha256 !== expected.sha256) {
      throw new Error(`Installed Restore component differs from the verified backup: ${target.component}`);
    }
    return;
  }
  const expectedPrefix = prefix;
  const expected = manifest.files.filter((entry) => entry.path.startsWith(expectedPrefix))
    .map((entry) => ({ path: entry.path.slice(expectedPrefix.length), sizeBytes: entry.sizeBytes, sha256: entry.sha256 }))
    .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const actual = await inventoryDirectory(target.targetPath);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`Installed Restore component differs from the verified backup: ${target.component}`);
}

function verifyInstalledDatabase(path: string, expectedEpoch: string, workspaceTargets: Array<{ botId: string; path: string }>): void {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const journal = String(Object.values(db.prepare('PRAGMA journal_mode').get() ?? {})[0] ?? '').toLowerCase();
    if (journal !== 'delete') throw new Error('Installed Restore database must use DELETE journal mode.');
    const integrity = db.prepare('PRAGMA integrity_check').all().map((row) => String(Object.values(row)[0]));
    if (integrity.length !== 1 || integrity[0] !== 'ok') throw new Error('Installed Restore database failed SQLite integrity_check.');
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Installed Restore database has foreign-key violations.');
    assertOwnershipInvariant(db);
    const epochRow = db.prepare("SELECT value FROM system_state WHERE state_key='data_epoch'").get() as { value?: unknown } | undefined;
    if (JSON.parse(String(epochRow?.value)) !== expectedEpoch) throw new Error('Installed Restore database Data Epoch does not match Restore State.');
    const installedWorkspaces = db.prepare("SELECT id,workspace_path AS path FROM bots WHERE lifecycle_status <> 'deleted' ORDER BY id")
      .all() as Array<{ id: string; path: string }>;
    const expectedWorkspaces = [...workspaceTargets].sort((a, b) => a.botId.localeCompare(b.botId))
      .map(({ botId, path: workspacePath }) => ({ id: botId, path: workspacePath }));
    if (JSON.stringify(installedWorkspaces) !== JSON.stringify(expectedWorkspaces)) {
      throw new Error('Installed Restore database Workspace mappings do not match the Restore plan.');
    }
  } finally { db.close(); }
}

async function prepareDatabase(backupDir: string, dataDir: string, backupId: string, expectedEpoch: string, newEpoch: string, workspaceTargets: Array<{ botId: string; path: string }>): Promise<{ stagedPath: string; oldEpoch: string; newEpoch: string; manualReviewRuns: number; abortedQueuedRuns: number }> {
  const scratch = join(dataDir, `.qorkbot-restore-${backupId}-db`);
  const scratchInfo = await safeLstat(scratch);
  if (scratchInfo) {
    if (scratchInfo.isSymbolicLink() || !scratchInfo.isDirectory()) throw new Error('Restore database scratch path is unsafe.');
    await rm(scratch, { recursive: true, force: false });
  }
  const stagedDatabase = join(dataDir, `.database.qorkbot-restore-${backupId}.stage`);
  const stagedInfo = await safeLstat(stagedDatabase);
  if (stagedInfo) {
    if (stagedInfo.isSymbolicLink() || !stagedInfo.isFile()) throw new Error('Restore database stage path is unsafe.');
    await rm(stagedDatabase, { force: false });
  }
  await mkdir(scratch, { mode: 0o700 });
  const originalDatabase = join(scratch, 'gateway.db');
  let store: GatewayStore | undefined;
  let writes: StorageWriteCommandQueue | undefined;
  try {
    await copyFile(join(backupDir, 'gateway.db'), originalDatabase, constants.COPYFILE_EXCL);
    store = await GatewayStore.open(scratch);
    const oldEpoch = store.getDataEpoch();
    if (oldEpoch !== expectedEpoch) throw new Error('Restored database Data Epoch differs from the verified backup manifest.');
    const processor = new StorageWriteCommandProcessor(store);
    registerOfflineRestoreStorageCommands(processor);
    writes = new StorageWriteCommandQueue(processor);
    const prepared = await writes.submitCommand('ops.restore.install_prepare', { expectedEpoch, newEpoch, workspaceTargets });
    if (prepared.outcome !== 'committed' || !prepared.result || typeof prepared.result !== 'object') {
      throw new Error('restore_database_prepare_not_committed');
    }
    const counts = prepared.result as { manualReviewRuns?: unknown; abortedQueuedRuns?: unknown };
    if (!Number.isSafeInteger(counts.manualReviewRuns) || !Number.isSafeInteger(counts.abortedQueuedRuns)) {
      throw new Error('restore_database_prepare_result_invalid');
    }
    await store.backupTo(stagedDatabase);
    const dataOwner = await lstat(dataDir);
    const databaseOwner = await lstat(stagedDatabase);
    if (databaseOwner.uid !== dataOwner.uid || databaseOwner.gid !== dataOwner.gid) {
      await chown(stagedDatabase, dataOwner.uid, dataOwner.gid);
    }
    await chmod(stagedDatabase, 0o600);
    await writes.close();
    writes = undefined;
    await store.close();
    store = undefined;
    return { stagedPath: stagedDatabase, oldEpoch, newEpoch, manualReviewRuns: Number(counts.manualReviewRuns),
      abortedQueuedRuns: Number(counts.abortedQueuedRuns) };
  } finally {
    await writes?.close().catch(() => undefined);
    store?.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function installBackupOffline(backupInput: string, config: GatewayConfig, options: OfflineRestoreOptions = {}): Promise<OfflineRestoreResult> {
  if (!config.configPath) throw new Error('Gateway configuration path is unavailable; refusing an incomplete Restore.');
  const lock = await GatewayInstanceLock.acquire(config.dataDir);
  try {
    lock.assertHeld();
    const dataDir = lock.canonicalDataDir;
    const dataOwner = await lstat(dataDir);
    const serviceOwner = { uid: dataOwner.uid, gid: dataOwner.gid };
    if (process.getuid?.() === 0) {
      // The lock may have been created by this privileged offline installer.
      const lockFile = await open(join(dataDir, '.qorkbot-gateway.lock'), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        if (!(await lockFile.stat()).isFile()) throw new Error('Restore lock is not a regular file.');
        await lockFile.chown(serviceOwner.uid, serviceOwner.gid);
      } finally { await lockFile.close(); }
    }
    const backupRoot = await realpath(backupInput);
    let workspaceRoot: string | undefined;
    if (options.workspaceRoot !== undefined) {
      if (!isAbsolute(options.workspaceRoot)) throw new Error('Restore workspace root must be an absolute path.');
      workspaceRoot = resolve(options.workspaceRoot);
      const workspaceRootInfo = await lstat(workspaceRoot);
      if (workspaceRootInfo.isSymbolicLink() || !workspaceRootInfo.isDirectory() || await realpath(workspaceRoot) !== workspaceRoot) {
        throw new Error('Restore workspace root must be an existing real directory without symlink traversal.');
      }
    }
    const verification = await verifyBackupManifest(backupRoot);
    if (containsPath(dataDir, backupRoot) || containsPath(backupRoot, dataDir)) {
      throw new Error('Restore backup must be outside the Gateway Data Directory.');
    }
    const allowedWorkspaceRoot = workspaceRoot && (workspaceRoot === join(dataDir, 'workspaces') || isDataWorkspace(dataDir, workspaceRoot));
    if (workspaceRoot && ((containsPath(dataDir, workspaceRoot) && !allowedWorkspaceRoot) || containsPath(workspaceRoot, dataDir)
      || containsPath(backupRoot, workspaceRoot) || containsPath(workspaceRoot, backupRoot))) {
      throw new Error('Restore workspace root must be under the Data Directory workspaces directory or outside the Data Directory, and separate from the backup.');
    }
    const supportedSchemaVersion = Math.max(...gatewayMigrations.map((migration) => migration.version));
    if (verification.manifest.schemaVersion > supportedSchemaVersion) {
      throw new Error(`Backup schema ${verification.manifest.schemaVersion} is newer than this Gateway supports (${supportedSchemaVersion}).`);
    }
    const existingState = await readRestoreState(dataDir);
    if (existingState && existingState.backupId !== verification.manifest.backupId) {
      throw new Error('A different Restore is already in progress or quarantined.');
    }
    if (existingState?.stage === 'quarantined') throw new Error('This backup has already been installed and is quarantined.');

    const archivedConfigEnv = { ...process.env };
    delete archivedConfigEnv.QORKBOT_DATA_DIR;
    const archivedConfig = await loadConfig({
      configPath: join(backupRoot, 'config', 'gateway.yaml'),
      env: archivedConfigEnv,
    });
    if (archivedConfig.default_provider !== config.default_provider) {
      throw new Error(`Backup default_provider (${archivedConfig.default_provider}) differs from the active setting (${config.default_provider}); refusing to replace the user's provider choice.`);
    }
    if (archivedConfig.dataDir !== dataDir) throw new Error('Backup configuration names a different Data Directory; refusing a split Restore.');

    const mappingsFile = await open(join(backupRoot, 'config', 'workspaces.json'), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let mappingsRaw: unknown;
    try { mappingsRaw = JSON.parse(await mappingsFile.readFile({ encoding: 'utf8' })); }
    finally { await mappingsFile.close(); }
    const mappings = decodeWorkspaceMappings(mappingsRaw);
    const workspaceTargets = mappings.map((mapping) => ({
      botId: mapping.botId,
      path: resolve(workspaceRoot ? join(workspaceRoot, mapping.botId) : mapping.sourcePath),
    }));
    const quotaRestore = archivedConfig.tools.mode === 'sandboxed_mutation';
    const quotaBots = new Map(quotaRestore ? workspaceTargets.map(({ botId, path }) => [path, botId] as const) : []);
    const targets: PlannedTarget[] = [
      { component: 'configuration', source: join(backupRoot, 'config', 'gateway.yaml'), targetPath: resolve(config.configPath), directory: false, payloadPrefix: 'config/gateway.yaml' },
      ...mappings.map((mapping, index) => ({ component: `workspace-${createHash('sha256').update(mapping.botId).digest('hex').slice(0, 24)}`, source: join(backupRoot, mapping.payloadPath), targetPath: workspaceTargets[index]!.path, directory: true, payloadPrefix: `${mapping.payloadPath}/` })),
      { component: 'evidence', source: join(backupRoot, 'evidence'), targetPath: join(dataDir, 'evidence'), directory: true, payloadPrefix: 'evidence/' },
    ];
    validateTargetSeparation(targets, dataDir, backupRoot);
    const dbTarget = join(dataDir, 'gateway.db');
    const allTargets: PlannedTarget[] = [
      ...targets,
      { component: 'database-wal', source: null, targetPath: `${dbTarget}-wal`, directory: false, payloadPrefix: '', removeTarget: true },
      { component: 'database-shm', source: null, targetPath: `${dbTarget}-shm`, directory: false, payloadPrefix: '', removeTarget: true },
      { component: 'database', source: null, targetPath: dbTarget, directory: false, payloadPrefix: 'gateway.db' },
    ];
    for (const target of allTargets) {
      const parent = dirname(target.targetPath);
      const parentInfo = await lstat(parent);
      if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory() || await realpath(parent) !== parent) {
        throw new Error(`Restore target parent must be an existing real directory: ${parent}`);
      }
    }

    let state = existingState;
    let manualReviewRuns = 0;
    let abortedQueuedRuns = 0;
    if (!state) {
      const operations: RestoreInstallOperation[] = [];
      for (const target of targets) {
        if (target.component === 'evidence') {
          try { const info = await lstat(target.source!); if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Backup evidence must be a real directory.'); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
        const botId = quotaBots.get(target.targetPath);
        const operation = await planTarget(target.targetPath, target.component, verification.manifest.backupId, target.directory, !!botId);
        if (botId && !await new WorkspaceProjectQuotaVerifier().verifyRestoreStage(botId, operation.stagedPath, target.targetPath)) {
          throw new Error(`Prepare the registered project quota staging directory before Restore: ${operation.stagedPath}`);
        }
        if (botId && (await readdir(operation.stagedPath)).length) {
          throw new Error(`Restore staging directory must be empty before installation: ${operation.stagedPath}`);
        }
        operations.push(operation);
      }
      for (const target of allTargets.filter((entry) => entry.removeTarget)) {
        const operation = await planTarget(target.targetPath, target.component, verification.manifest.backupId, false);
        operations.push({ ...operation, removeTarget: true, phase: operation.hadOriginal ? 'planned' : 'installed' });
      }
      operations.push(await planTarget(dbTarget, 'database', verification.manifest.backupId, false));
      const now = new Date().toISOString();
      state = {
        format: 'qorkbot-restore-state', version: 1, backupId: verification.manifest.backupId,
        stage: 'installing', createdAt: now, updatedAt: now,
        dataEpochBefore: verification.manifest.dataEpoch, dataEpochAfter: randomUUID(),
        historicalRunsInManualReview: 0, queuedRunsAborted: 0,
        completedComponents: operations.filter((operation) => operation.phase === 'installed').map((operation) => operation.component), operations,
      };
      await persistRestoreState(dataDir, state, true);
      await options.faultPoint?.('journal', 'after_plan');
    } else {
      if (state.dataEpochBefore !== verification.manifest.dataEpoch || !state.dataEpochAfter) throw new Error('Restore journal Epochs do not match this backup.');
      const expectedTargets = allTargets.map((target) => [target.component, resolve(target.targetPath)]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      const journalTargets = state.operations.map((operation) => [operation.component, resolve(operation.targetPath)]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      if (JSON.stringify(expectedTargets) !== JSON.stringify(journalTargets)) throw new Error('Restore journal targets do not match this backup/configuration.');
      for (const operation of state.operations) {
        const expectedStage = join(dirname(operation.targetPath), `.${operation.component}.qorkbot-restore-${state.backupId}.stage`);
        const expectedPrevious = join(dirname(operation.targetPath), `.${operation.component}.qorkbot-restore-${state.backupId}.previous`);
        if (operation.stagedPath !== expectedStage || operation.previousPath !== expectedPrevious) {
          throw new Error(`Restore journal contains an unsafe path for component ${operation.component}.`);
        }
      }
    }

    state = await reconcileCompletedRenames(dataDir, state);
    for (const target of targets) {
      const index = state.operations.findIndex((operation) => operation.component === target.component);
      const operation = state.operations[index]!;
      if (operation.phase === 'installed') continue;
      const quotaBotId = quotaBots.get(target.targetPath);
      if (quotaBotId && (operation.phase === 'staged' || operation.phase === 'previous_saved')) {
        if (!await new WorkspaceProjectQuotaVerifier().verifyRestoreStage(quotaBotId, operation.stagedPath, target.targetPath)) {
          throw new Error(`Restore staging quota changed for Bot ${quotaBotId}.`);
        }
        await assertTargetMatchesBackup({ ...target, targetPath: operation.stagedPath }, verification.manifest);
        continue;
      }
      let source = target.source;
      if (target.component === 'evidence' && !await safeLstat(source!)) source = null;
      await stagePlannedTarget(source, operation, quotaBotId, serviceOwner);
      await options.faultPoint?.(target.component, 'after_stage');
      const previous = await safeLstat(operation.previousPath);
      const next = [...state.operations];
      next[index] = { ...operation, phase: previous && operation.hadOriginal ? 'previous_saved' : 'staged' };
      state = await persistUpdatedState(dataDir, state, next);
    }
    const databaseIndex = state.operations.findIndex((operation) => operation.component === 'database');
    const databaseOperation = state.operations[databaseIndex]!;
    if (databaseOperation.phase !== 'installed') {
      const databaseStage = await prepareDatabase(backupRoot, dataDir, verification.manifest.backupId, state.dataEpochBefore!, state.dataEpochAfter!, workspaceTargets);
      await options.faultPoint?.('database', 'after_database_prepare');
      manualReviewRuns = databaseStage.manualReviewRuns;
      abortedQueuedRuns = databaseStage.abortedQueuedRuns;
      const previous = await safeLstat(databaseOperation.previousPath);
      const next = [...state.operations];
      next[databaseIndex] = { ...databaseOperation, phase: previous && databaseOperation.hadOriginal ? 'previous_saved' : 'staged' };
      state = {
        ...state, operations: next,
        historicalRunsInManualReview: manualReviewRuns, queuedRunsAborted: abortedQueuedRuns,
        updatedAt: new Date().toISOString(),
      };
      await persistRestoreState(dataDir, state);
    }
    manualReviewRuns = state.historicalRunsInManualReview;
    abortedQueuedRuns = state.queuedRunsAborted;

    state = await applyOperations(dataDir, state, lock, options.faultPoint);
    lock.assertHeld();
    const installedDatabase = allTargets.find((target) => target.component === 'database')!;
    verifyInstalledDatabase(installedDatabase.targetPath, state.dataEpochAfter!, workspaceTargets);
    if (quotaRestore) {
      const verifier = new WorkspaceProjectQuotaVerifier();
      for (const { botId, path } of workspaceTargets) {
        if (!await verifier.verify(botId, path, 0)) throw new Error(`Restored workspace quota is unverified for Bot ${botId}.`);
      }
    }
    for (const target of targets) await assertTargetMatchesBackup(target, verification.manifest);
    manualReviewRuns = state.historicalRunsInManualReview;
    abortedQueuedRuns = state.queuedRunsAborted;
    const finalArchiveVerification = await verifyBackupManifest(backupRoot);
    if (finalArchiveVerification.manifest.backupId !== state.backupId) throw new Error('Restore backup identity changed during installation.');
    await options.faultPoint?.('journal', 'before_quarantine');
    const quarantined: RestoreState = {
      ...state, stage: 'quarantined', completedComponents: state.operations.map((operation) => operation.component),
      updatedAt: new Date().toISOString(),
    };
    await persistRestoreState(dataDir, quarantined);
    await options.faultPoint?.('journal', 'after_quarantine');
    return {
      backupId: quarantined.backupId, stage: 'quarantined',
      dataEpochBefore: quarantined.dataEpochBefore!, dataEpochAfter: quarantined.dataEpochAfter!,
      restoredComponents: quarantined.completedComponents,
      historicalRunsInManualReview: manualReviewRuns,
      queuedRunsAborted: abortedQueuedRuns,
      preservedPreviousPaths: quarantined.operations.filter((operation) => operation.hadOriginal).map((operation) => operation.previousPath),
      workspaceTargets,
    };
  } finally { await lock.release(); }
}

async function safeLstat(path: string) {
  try { return await lstat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

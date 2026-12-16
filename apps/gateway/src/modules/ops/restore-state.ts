import { constants } from 'node:fs';
import { lstat, open, mkdir, rename, unlink, rm, realpath, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export type RestoreStage = 'installing' | 'quarantined';

export interface RestoreInstallOperation {
  component: string;
  targetPath: string;
  stagedPath: string;
  previousPath: string;
  hadOriginal: boolean;
  originalDevice: number | null;
  originalInode: number | null;
  directory: boolean;
  removeTarget: boolean;
  phase: 'planned' | 'staged' | 'previous_saved' | 'installed';
}

export interface RestoreState {
  format: 'qorkbot-restore-state';
  version: 1;
  backupId: string;
  stage: RestoreStage;
  createdAt: string;
  updatedAt: string;
  dataEpochBefore: string | null;
  dataEpochAfter: string | null;
  historicalRunsInManualReview: number;
  queuedRunsAborted: number;
  completedComponents: string[];
  operations: RestoreInstallOperation[];
}

function statePath(dataDir: string): string {
  return join(dataDir, 'admin', 'restore-state.json');
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value;
}

export function validateRestoreState(value: unknown): RestoreState {
  if (!value || typeof value !== 'object') throw new Error('Restore State is invalid.');
  const state = value as Partial<RestoreState>;
  if (state.format !== 'qorkbot-restore-state' || state.version !== 1
    || typeof state.backupId !== 'string' || !/^[0-9a-f-]{36}$/i.test(state.backupId)
    || !['installing', 'quarantined'].includes(String(state.stage))
    || !validTimestamp(state.createdAt) || !validTimestamp(state.updatedAt)
    || !(state.dataEpochBefore === null || typeof state.dataEpochBefore === 'string' && state.dataEpochBefore.length > 0)
    || !(state.dataEpochAfter === null || typeof state.dataEpochAfter === 'string' && state.dataEpochAfter.length > 0)
    || !Number.isSafeInteger(state.historicalRunsInManualReview) || Number(state.historicalRunsInManualReview) < 0
    || !Number.isSafeInteger(state.queuedRunsAborted) || Number(state.queuedRunsAborted) < 0
    || !Array.isArray(state.completedComponents)
    || state.completedComponents.some((component) => typeof component !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(component))
    || new Set(state.completedComponents).size !== state.completedComponents.length
    || !Array.isArray(state.operations)
    || state.operations.some((operation) => !operation || typeof operation !== 'object'
      || typeof operation.component !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(operation.component)
      || ![operation.targetPath, operation.stagedPath, operation.previousPath].every((path) => typeof path === 'string' && path.length > 0 && path.length <= 4096 && path.startsWith('/'))
      || typeof operation.hadOriginal !== 'boolean'
      || !(operation.originalDevice === null || Number.isSafeInteger(operation.originalDevice) && operation.originalDevice >= 0)
      || !(operation.originalInode === null || Number.isSafeInteger(operation.originalInode) && operation.originalInode >= 0)
      || operation.hadOriginal !== (operation.originalDevice !== null && operation.originalInode !== null)
      || typeof operation.directory !== 'boolean' || typeof operation.removeTarget !== 'boolean'
      || !['planned', 'staged', 'previous_saved', 'installed'].includes(String(operation.phase)))
    || new Set(state.operations.map((operation) => operation.component)).size !== state.operations.length
    || new Set(state.operations.map((operation) => operation.targetPath)).size !== state.operations.length) {
    throw new Error('Restore State is invalid or unsupported.');
  }
  if (state.stage === 'quarantined' && !state.dataEpochAfter) {
    throw new Error('Quarantined Restore State must record the installed Data Epoch.');
  }
  if (state.stage === 'quarantined' && state.operations.some((operation) => operation.phase !== 'installed')) {
    throw new Error('Quarantined Restore State must have all installation components installed.');
  }
  const operationCompletions = state.operations.filter((operation) => operation.phase === 'installed').map((operation) => operation.component).sort();
  if (JSON.stringify([...state.completedComponents].sort()) !== JSON.stringify(operationCompletions)) {
    throw new Error('Restore State completed components do not match its installation journal.');
  }
  return state as RestoreState;
}

export async function readRestoreState(dataDir: string): Promise<RestoreState | undefined> {
  const path = statePath(dataDir);
  const directoryPath = dirname(path);
  let directoryInfo;
  try { directoryInfo = await lstat(directoryPath); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
    throw new Error('Restore State directory must be a real directory.');
  }
  let info;
  try { info = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) {
    throw new Error('Restore State must be a bounded regular file.');
  }
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    return validateRestoreState(JSON.parse(await file.readFile({ encoding: 'utf8' })));
  } catch (error) {
    throw new Error('Restore State could not be read safely; Gateway startup remains blocked.', { cause: error });
  } finally { await file.close(); }
}

/** Atomically persists the external journal used by the offline restore installer. */
export async function persistRestoreState(dataDir: string, value: RestoreState, create = false): Promise<void> {
  const state = validateRestoreState(value);
  const directoryPath = dirname(statePath(dataDir));
  await mkdir(directoryPath, { recursive: true, mode: 0o700 });
  const directoryInfo = await lstat(directoryPath);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
    throw new Error('Restore State directory must be a real directory.');
  }
  const path = statePath(dataDir);
  if (create) {
    try { await lstat(path); throw new Error('An unresolved Restore State already exists.'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  } else {
    const current = await readRestoreState(dataDir);
    if (!current || current.backupId !== state.backupId) throw new Error('Restore State changed unexpectedly.');
  }
  const temporary = join(directoryPath, `.restore-state-${state.backupId}.tmp`);
  const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { await file.writeFile(`${JSON.stringify(state, null, 2)}\n`); await file.sync(); }
  finally { await file.close(); }
  try {
    await rename(temporary, path);
    const directory = await open(directoryPath, constants.O_RDONLY);
    try { await directory.sync(); } finally { await directory.close(); }
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export async function clearRestoreState(dataDir: string, backupId: string): Promise<void> {
  const path = statePath(dataDir);
  const current = await readRestoreState(dataDir);
  if (!current || current.backupId !== backupId || current.stage !== 'quarantined') {
    throw new Error('Only the matching completed Restore Quarantine can be cleared.');
  }
  const completedPath = join(dirname(path), `restore-completed-${backupId}.json`);
  try { await lstat(completedPath); throw new Error('Completed Restore evidence already exists.'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  await rename(path, completedPath);
  const directory = await open(dirname(path), constants.O_RDONLY);
  try { await directory.sync(); } finally { await directory.close(); }
}

/** Reads preserved Restore evidence without following a symlink or accepting an unbounded file. */
export async function readCompletedRestoreState(dataDir: string, backupId: string): Promise<RestoreState | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(backupId)) throw new Error('Restore backup ID is invalid.');
  const path = join(dataDir, 'admin', `restore-completed-${backupId}.json`);
  let info;
  try { info = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) {
    throw new Error('Completed Restore evidence must be a bounded regular file.');
  }
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const state = validateRestoreState(JSON.parse(await file.readFile({ encoding: 'utf8' })));
    if (state.backupId !== backupId || state.stage !== 'quarantined') throw new Error('Completed Restore evidence identity is inconsistent.');
    return state;
  } catch (error) {
    throw new Error('Completed Restore evidence could not be verified.', { cause: error });
  } finally { await file.close(); }
}

/** Removes only inode-matched targets recorded by a completed, accepted Restore journal. */
export async function cleanupRestorePreviousPaths(dataDir: string, backupId: string): Promise<{ removed: string[]; alreadyAbsent: string[] }> {
  if (await readRestoreState(dataDir)) throw new Error('Restore Quarantine must be resolved before previous paths can be cleaned.');
  const state = await readCompletedRestoreState(dataDir, backupId);
  if (!state) throw new Error('Completed Restore evidence was not found.');
  const removed: string[] = [];
  const alreadyAbsent: string[] = [];
  for (const operation of state.operations) {
    if (!operation.hadOriginal) continue;
    const expectedPrevious = join(dirname(operation.targetPath), `.${operation.component}.qorkbot-restore-${backupId}.previous`);
    if (operation.previousPath !== expectedPrevious || operation.phase !== 'installed') {
      throw new Error(`Completed Restore path journal is inconsistent: ${operation.component}`);
    }
    if (await realpath(dirname(operation.previousPath)) !== dirname(operation.previousPath)) {
      throw new Error(`Preserved Restore path traverses a symlink: ${operation.component}`);
    }
    let previous;
    try { previous = await lstat(operation.previousPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { alreadyAbsent.push(operation.previousPath); continue; }
      throw error;
    }
    if (previous.isSymbolicLink() || previous.dev !== operation.originalDevice || previous.ino !== operation.originalInode
      || (operation.directory ? !previous.isDirectory() : !previous.isFile())) {
      throw new Error(`Preserved Restore path identity changed: ${operation.component}`);
    }
    let entries = 1;
    let bytes = previous.isFile() ? previous.size : 0;
    const scan = async (directory: string): Promise<void> => {
      for (const name of await readdir(directory)) {
        entries += 1;
        if (entries > 200_000) throw new Error(`Preserved Restore path exceeds the 200000-entry cleanup bound: ${operation.component}`);
        const child = join(directory, name);
        const info = await lstat(child);
        if (info.isSymbolicLink() || !(info.isDirectory() || info.isFile())) {
          throw new Error(`Preserved Restore path contains a symlink or special file: ${operation.component}`);
        }
        if (info.isFile()) {
          bytes += info.size;
          if (!Number.isSafeInteger(bytes) || bytes > 8_589_934_592) {
            throw new Error(`Preserved Restore path exceeds the 8 GiB cleanup bound: ${operation.component}`);
          }
        } else await scan(child);
      }
    };
    if (previous.isDirectory()) await scan(operation.previousPath);
    else if (bytes > 8_589_934_592) throw new Error(`Preserved Restore path exceeds the 8 GiB cleanup bound: ${operation.component}`);
    await rm(operation.previousPath, { recursive: operation.directory, force: false, maxRetries: 0 });
    removed.push(operation.previousPath);
  }
  return { removed, alreadyAbsent };
}

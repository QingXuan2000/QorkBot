import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, readdir, realpath, rename, rm, statfs, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { GatewayConfig } from '../../config.js';
import type { GatewayStore, PersistentSystemMode } from '../store/sqlite-store.js';
import type { IntervalScheduler } from '../runtime/scheduler.js';
import type { AgentLoop } from '../runtime/agent-loop.js';
import type { PersistentAlertService } from './alerts.js';
import type { WorkspaceUsageService } from './workspace-usage.js';
import type { WalMaintenanceService } from './wal-maintenance.js';
import type { EventRetentionService } from './event-retention.js';
import type { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import { createBackupManifest, verifyBackupManifest, writeBackupManifest } from './backup-manifest.js';

type FingerprintEntry = { path: string; kind: 'directory' | 'file'; sizeBytes: number; mode: number; sha256?: string };
type BackupStage = 'requested' | 'quiescing' | 'copying' | 'complete';

export interface BackupMaintenanceIntent {
  format: 'qorkbot-backup-intent';
  version: 1;
  backupId: string;
  stage: BackupStage;
  destination: string;
  destinationDevice: number;
  destinationInode: number;
  previousSystemMode: PersistentSystemMode;
  createdAt: string;
  updatedAt: string;
}

export interface QuiescentBackupResult {
  backupId: string;
  destination: string;
  manifest: Awaited<ReturnType<typeof createBackupManifest>>;
  verifiedFiles: number;
  totalBytes: number;
  previousSystemMode: PersistentSystemMode;
}

export interface InterruptedBackupResolution {
  backupId: string;
  action: 'keep' | 'discard';
  destination: string;
  verifiedFiles?: number;
  totalBytes?: number;
  resumedSystemMode: PersistentSystemMode;
}

function maintenanceIntentPath(dataDir: string): string {
  return join(dataDir, 'admin', 'backup-intent.json');
}

function validateIntent(value: unknown): BackupMaintenanceIntent {
  if (!value || typeof value !== 'object') throw new Error('Backup maintenance intent is invalid.');
  const intent = value as Partial<BackupMaintenanceIntent>;
  if (intent.format !== 'qorkbot-backup-intent' || intent.version !== 1
    || typeof intent.backupId !== 'string' || !/^[0-9a-f-]{36}$/i.test(intent.backupId)
    || !['requested', 'quiescing', 'copying', 'complete'].includes(String(intent.stage))
    || typeof intent.destination !== 'string' || !isAbsolute(intent.destination)
    || !Number.isSafeInteger(intent.destinationDevice) || !Number.isSafeInteger(intent.destinationInode)
    || !['ready', 'paused'].includes(String(intent.previousSystemMode))
    || typeof intent.createdAt !== 'string' || !Number.isFinite(Date.parse(intent.createdAt))
    || typeof intent.updatedAt !== 'string' || !Number.isFinite(Date.parse(intent.updatedAt))) {
    throw new Error('Backup maintenance intent is invalid.');
  }
  return intent as BackupMaintenanceIntent;
}

export async function readBackupMaintenanceIntent(dataDir: string): Promise<BackupMaintenanceIntent | undefined> {
  const path = maintenanceIntentPath(dataDir);
  let info;
  try { info = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) throw new Error('Backup maintenance intent must be a bounded regular file.');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try { return validateIntent(JSON.parse(await file.readFile({ encoding: 'utf8' }))); }
  catch (error) { throw new Error('Backup maintenance intent could not be read safely.', { cause: error }); }
  finally { await file.close(); }
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, constants.O_RDONLY);
  try { await directory.sync(); } finally { await directory.close(); }
}

async function persistIntent(dataDir: string, intent: BackupMaintenanceIntent, create: boolean): Promise<void> {
  const path = maintenanceIntentPath(dataDir);
  const temporary = join(dirname(path), `.backup-intent-${intent.backupId}.tmp`);
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
  if (!create) {
    const current = await readBackupMaintenanceIntent(dataDir);
    if (!current || current.backupId !== intent.backupId) throw new Error('Backup maintenance intent changed unexpectedly.');
    await unlink(temporary).catch((error) => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
  } else {
    try { await lstat(path); throw new Error('An unresolved backup maintenance intent already exists.'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }

  const file = await open(temporary, flags, 0o600);
  try {
    await file.writeFile(`${JSON.stringify(intent, null, 2)}\n`);
    await file.sync();
  } finally { await file.close(); }
  await rename(temporary, path);
  await syncDirectory(dirname(path));
}

async function clearIntent(dataDir: string, backupId: string): Promise<void> {
  const path = maintenanceIntentPath(dataDir);
  const intent = await readBackupMaintenanceIntent(dataDir);
  if (!intent || intent.backupId !== backupId) throw new Error('Backup maintenance intent changed before cleanup.');
  await unlink(path);
  await syncDirectory(dirname(path));
}

async function hashRegularFile(path: string): Promise<{ sizeBytes: number; sha256: string }> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let sizeBytes = 0;
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error(`Backup input is not a regular file: ${path}`);
    while (true) {
      const { bytesRead } = await file.read(buffer, 0, buffer.byteLength, null);
      if (!bytesRead) break;
      sizeBytes += bytesRead;
      if (!Number.isSafeInteger(sizeBytes)) throw new Error(`Backup input exceeds the supported size: ${path}`);
      hash.update(buffer.subarray(0, bytesRead));
    }
    return { sizeBytes, sha256: hash.digest('hex') };
  } finally { await file.close(); }
}

async function fingerprintTree(rootPath: string): Promise<FingerprintEntry[]> {
  const root = resolve(rootPath);
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error(`Backup source must be a real directory: ${root}`);
  const entries: FingerprintEntry[] = [];
  const visit = async (directory: string, relativePrefix: string): Promise<void> => {
    const names = await readdir(directory);
    names.sort();
    for (const name of names) {
      const absolute = join(directory, name);
      const relativePath = relativePrefix ? `${relativePrefix}/${name}` : name;
      const info = await lstat(absolute);
      if (info.isSymbolicLink()) throw new Error(`Backup source contains a symlink: ${absolute}`);
      if (info.isDirectory()) {
        entries.push({ path: relativePath, kind: 'directory', sizeBytes: 0, mode: info.mode & 0o777 });
        await visit(absolute, relativePath);
      } else if (info.isFile()) {
        const digest = await hashRegularFile(absolute);
        entries.push({ path: relativePath, kind: 'file', ...digest, mode: info.mode & 0o777 });
      } else {
        throw new Error(`Backup source contains a special file: ${absolute}`);
      }
    }
  };
  await visit(root, '');
  return entries;
}

async function copyTree(sourcePath: string, destinationPath: string, afterFile?: () => void): Promise<void> {
  const source = resolve(sourcePath);
  const destination = resolve(destinationPath);
  const sourceInfo = await lstat(source);
  if (sourceInfo.isSymbolicLink() || !sourceInfo.isDirectory()) throw new Error(`Backup source must be a real directory: ${source}`);
  await mkdir(destination, { recursive: false, mode: sourceInfo.mode & 0o777 });
  for (const name of (await readdir(source)).sort()) {
    const from = join(source, name);
    const to = join(destination, name);
    const info = await lstat(from);
    if (info.isSymbolicLink()) throw new Error(`Backup source contains a symlink: ${from}`);
    if (info.isDirectory()) await copyTree(from, to, afterFile);
    else if (info.isFile()) {
      await copyFile(from, to, constants.COPYFILE_EXCL);
      await chmodIfNeeded(to, info.mode & 0o777);
      afterFile?.();
    } else throw new Error(`Backup source contains a special file: ${from}`);
  }
}

async function chmodIfNeeded(path: string, mode: number): Promise<void> {
  await chmod(path, mode);
}

async function copyFileControlled(source: string, destination: string, mode = 0o600): Promise<void> {
  const info = await lstat(source);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Backup input must be a regular file: ${source}`);
  await copyFile(source, destination, constants.COPYFILE_EXCL);
  await chmodIfNeeded(destination, mode);
}

function sameFingerprint(left: readonly FingerprintEntry[], right: readonly FingerprintEntry[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function encodedWorkspaceId(botId: string): string {
  return Buffer.from(botId, 'utf8').toString('base64url');
}

export class QuiescentBackupService {
  #active = false;

  constructor(
    private readonly config: GatewayConfig,
    private readonly store: GatewayStore,
    private readonly scheduler: IntervalScheduler,
    private readonly agentLoop: AgentLoop,
    private readonly persistentAlerts: PersistentAlertService,
    private readonly workspaceUsage: WorkspaceUsageService,
    private readonly walMaintenance: WalMaintenanceService,
    private readonly eventRetention: EventRetentionService,
    private readonly modelWrites: StorageWriteCommandQueue,
    private readonly faultPoint?: (point: string) => void,
  ) {}

  async getIntent(): Promise<BackupMaintenanceIntent | undefined> {
    return readBackupMaintenanceIntent(this.config.dataDir);
  }

  get isActive(): boolean { return this.#active; }

  async resolveInterrupted(backupId: string, action: 'keep' | 'discard'): Promise<InterruptedBackupResolution> {
    if (this.#active) throw new Error('A Gateway backup is currently running.');
    const intent = await this.getIntent();
    if (!intent || intent.backupId !== backupId) throw new Error('Backup maintenance intent does not match the requested backup.');
    await this.#validateRecordedDestination(intent);
    let verification: Awaited<ReturnType<typeof verifyBackupManifest>> | undefined;
    if (action === 'keep') {
      verification = await verifyBackupManifest(intent.destination);
      if (verification.manifest.backupId !== intent.backupId) throw new Error('Backup manifest ID does not match the interrupted backup intent.');
    } else {
      let destinationInfo: Awaited<ReturnType<typeof lstat>> | undefined;
      try { destinationInfo = await lstat(intent.destination); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (destinationInfo) {
        if (!destinationInfo.isDirectory() || destinationInfo.isSymbolicLink()) {
          throw new Error('Interrupted backup destination is not a real directory.');
        }
        if (intent.destinationDevice !== 0 || intent.destinationInode !== 0) {
          if (destinationInfo.dev !== intent.destinationDevice || destinationInfo.ino !== intent.destinationInode) {
            throw new Error('Interrupted backup destination identity changed; refusing to delete it.');
          }
          await rm(intent.destination, { recursive: true, force: false });
        }
      }
    }
    await this.modelWrites.submitCommand('system.mode.transition', { mode: intent.previousSystemMode });
    await clearIntent(this.config.dataDir, intent.backupId);
    if (intent.previousSystemMode === 'ready') {
      this.scheduler.resume();
      await this.agentLoop.recoverOwnedRuns();
      void this.agentLoop.dispatchQueuedRuns();
    }
    this.persistentAlerts.resume();
    this.workspaceUsage.resume();
    await this.walMaintenance.resume();
    this.eventRetention.resume();
    return {
      backupId: intent.backupId,
      action,
      destination: intent.destination,
      ...(verification ? { verifiedFiles: verification.verifiedFiles, totalBytes: verification.totalBytes } : {}),
      resumedSystemMode: intent.previousSystemMode,
    };
  }

  async create(destinationInput: string, quiesceTimeoutMs = 30_000): Promise<QuiescentBackupResult> {
    if (this.#active) throw new Error('A Gateway backup is already running.');
    this.#active = true;
    try { return await this.#create(destinationInput, quiesceTimeoutMs); }
    finally { this.#active = false; }
  }

  async #create(destinationInput: string, quiesceTimeoutMs: number): Promise<QuiescentBackupResult> {
    if (!Number.isSafeInteger(quiesceTimeoutMs) || quiesceTimeoutMs < 100 || quiesceTimeoutMs > 120_000) {
      throw new RangeError('Backup quiescence timeout must be between 100 and 120000 ms.');
    }
    if (!this.config.configPath) throw new Error('Gateway configuration path is unavailable; refusing an incomplete backup.');
    if (!this.store.isHealthy) throw new Error('Gateway Store is unhealthy; refusing a backup.');
    if (await this.getIntent()) throw new Error('An unresolved backup maintenance intent already exists.');
    const previousSystemMode = this.store.getSystemMode();
    const destination = await this.#validateDestination(destinationInput);
    const now = new Date().toISOString();
    const intent: BackupMaintenanceIntent = {
      format: 'qorkbot-backup-intent',
      version: 1,
      backupId: randomUUID(),
      stage: 'requested',
      destination,
      destinationDevice: 0,
      destinationInode: 0,
      previousSystemMode,
      createdAt: now,
      updatedAt: now,
    };
    try { await persistIntent(this.config.dataDir, intent, true); }
    catch (error) { throw error; }
    this.faultPoint?.('requested');
    let completed = false;
    let destinationInfo: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      this.scheduler.pause();
      await this.persistentAlerts.pause();
      await this.workspaceUsage.pause();
      await this.walMaintenance.pause();
      await this.eventRetention.pause();
      await this.modelWrites.submitCommand('system.mode.transition', { mode: 'paused' });
      await mkdir(destination, { mode: 0o700 });
      await chmod(destination, 0o700);
      destinationInfo = await lstat(destination);
      let current: BackupMaintenanceIntent = {
        ...intent,
        destinationDevice: destinationInfo.dev,
        destinationInode: destinationInfo.ino,
        stage: 'quiescing',
        updatedAt: new Date().toISOString(),
      };
      await persistIntent(this.config.dataDir, current, false);
      this.faultPoint?.('quiescing');
      await this.#waitForQuiescence(quiesceTimeoutMs);
      current = { ...current, stage: 'copying', updatedAt: new Date().toISOString() };
      await persistIntent(this.config.dataDir, current, false);

      this.faultPoint?.('copying');
      const configSource = resolve(this.config.configPath);
      const configSourceFingerprint = await hashRegularFile(configSource);
      await mkdir(join(destination, 'config'), { mode: 0o700 });
      await copyFileControlled(configSource, join(destination, 'config', 'gateway.yaml'));
      const copiedConfigFingerprint = await hashRegularFile(join(destination, 'config', 'gateway.yaml'));
      if (copiedConfigFingerprint.sha256 !== configSourceFingerprint.sha256 || copiedConfigFingerprint.sizeBytes !== configSourceFingerprint.sizeBytes) {
        throw new Error('Gateway configuration copy does not match the source.');
      }
      const workspaceRows = this.store.read((db) => db.prepare("SELECT id,workspace_path AS workspacePath FROM bots WHERE lifecycle_status <> 'deleted' ORDER BY id").all()) as Array<{ id: string; workspacePath: string }>;
      const workspaceMappings: Array<{ botId: string; sourcePath: string; payloadPath: string }> = [];
      if (workspaceRows.length) await mkdir(join(destination, 'workspaces'), { mode: 0o700 });
      const sourceFingerprints = new Map<string, FingerprintEntry[]>();
      for (const bot of workspaceRows) {
        const sourcePath = resolve(bot.workspacePath);
        const payloadPath = `workspaces/${encodedWorkspaceId(bot.id)}`;
        const fingerprint = await fingerprintTree(sourcePath);
        sourceFingerprints.set(sourcePath, fingerprint);
        await copyTree(sourcePath, join(destination, payloadPath), () => this.faultPoint?.('workspace_file'));
        workspaceMappings.push({ botId: bot.id, sourcePath, payloadPath });
      }
      await writeFileSecure(join(destination, 'config', 'workspaces.json'), `${JSON.stringify(workspaceMappings, null, 2)}\n`);

      this.faultPoint?.('workspaces');
      const evidenceSource = join(this.config.dataDir, 'evidence');
      const inspectEvidence = async () => {
        try { return await lstat(evidenceSource); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          return undefined;
        }
      };
      const evidenceInfo = await inspectEvidence();
      let evidenceFingerprint: FingerprintEntry[] | undefined;
      if (evidenceInfo) {
        if (evidenceInfo.isSymbolicLink() || !evidenceInfo.isDirectory()) throw new Error('Recovery evidence path must be a real directory.');
        evidenceFingerprint = await fingerprintTree(evidenceSource);
        await copyTree(evidenceSource, join(destination, 'evidence'));
      }

      await this.store.backupTo(join(destination, 'gateway.db'));
      this.faultPoint?.('snapshot');
      const finalConfigFingerprint = await hashRegularFile(configSource);
      if (finalConfigFingerprint.sha256 !== configSourceFingerprint.sha256 || finalConfigFingerprint.sizeBytes !== configSourceFingerprint.sizeBytes) {
        throw new Error('Gateway configuration changed during backup; refusing an inconsistent backup.');
      }
      for (const [sourcePath, before] of sourceFingerprints) {
        const after = await fingerprintTree(sourcePath);
        const payload = await fingerprintTree(join(destination, workspaceMappings.find((entry) => resolve(entry.sourcePath) === sourcePath)!.payloadPath));
        if (!sameFingerprint(before, after) || !sameFingerprint(before, payload)) {
          throw new Error(`Workspace changed during backup; refusing an inconsistent backup: ${sourcePath}`);
        }
      }
      const finalEvidence = await inspectEvidence();
      if (finalEvidence?.dev !== evidenceInfo?.dev || finalEvidence?.ino !== evidenceInfo?.ino) {
        throw new Error('Recovery evidence directory changed during backup.');
      }
      if (evidenceFingerprint) {
        const sourceAfter = await fingerprintTree(evidenceSource);
        const stagedEvidence = await fingerprintTree(join(destination, 'evidence'));
        if (!sameFingerprint(evidenceFingerprint, sourceAfter) || !sameFingerprint(evidenceFingerprint, stagedEvidence)) {
          throw new Error('Recovery evidence changed during backup; refusing an inconsistent backup.');
        }
      }
      const manifest = await createBackupManifest(destination, {
        applicationVersion: await this.#applicationVersion(),
        schemaVersion: this.store.getDiagnostics().schemaVersion,
        dataEpoch: this.store.getDataEpoch(),
        backupId: intent.backupId,
      });
      await writeBackupManifest(destination, manifest);
      this.faultPoint?.('manifest');
      const verified = await verifyBackupManifest(destination);
      current = { ...current, stage: 'complete', updatedAt: new Date().toISOString() };
      await persistIntent(this.config.dataDir, current, false);
      this.faultPoint?.('complete');
      await this.modelWrites.submitCommand('system.mode.transition', { mode: previousSystemMode });
      this.faultPoint?.('mode_restored');
      await clearIntent(this.config.dataDir, intent.backupId);
      if (previousSystemMode === 'ready') {
        this.scheduler.resume();
        await this.agentLoop.recoverOwnedRuns();
        void this.agentLoop.dispatchQueuedRuns();
      }
      this.persistentAlerts.resume();
      this.workspaceUsage.resume();
      await this.walMaintenance.resume();
      this.eventRetention.resume();
      completed = true;
      return {
        backupId: intent.backupId,
        destination,
        manifest,
        verifiedFiles: verified.verifiedFiles,
        totalBytes: verified.totalBytes,
        previousSystemMode,
      };
    } finally {
      if (!completed) {
        const currentIntent = await readBackupMaintenanceIntent(this.config.dataDir).catch(() => undefined);
        if (currentIntent?.backupId === intent.backupId && currentIntent.stage !== 'complete') {
          const cleaned = destinationInfo
            ? await this.#removeOwnedDestination(destination, destinationInfo).catch(() => false)
            : false;
          if (cleaned) {
            try {
              await this.modelWrites.submitCommand('system.mode.transition', { mode: previousSystemMode });
              await clearIntent(this.config.dataDir, intent.backupId);
              if (previousSystemMode === 'ready') await this.agentLoop.recoverOwnedRuns();
              if (previousSystemMode === 'ready') {
                this.scheduler.resume();
                void this.agentLoop.dispatchQueuedRuns();
              }
              this.persistentAlerts.resume();
              this.workspaceUsage.resume();
              await this.walMaintenance.resume();
              this.eventRetention.resume();
            } catch { /* Leave the intent in place so startup remains fail-closed. */ }
          }
        }
      }
    }
  }

  async #validateDestination(input: string): Promise<string> {
    if (!isAbsolute(input.trim())) throw new Error('Backup destination must be an absolute path.');
    const destination = resolve(input.trim());
    const parent = dirname(destination);
    const parentInfo = await lstat(parent);
    if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) throw new Error('Backup destination parent must be a real directory.');
    const realParent = await realpath(parent);
    const canonicalDestination = join(realParent, relative(parent, destination));
    const canonicalDataDir = await realpath(this.config.dataDir);
    const assertOutside = (root: string) => {
      const path = relative(root, canonicalDestination);
      if (path !== '..' && !path.startsWith('..' + sep)) {
        throw new Error('Backup destination must be outside the Gateway Data Directory and active Workspaces.');
      }
    };
    assertOutside(canonicalDataDir);
    const workspaces = this.store.read(db => db.prepare("SELECT workspace_path FROM bots WHERE lifecycle_status <> 'deleted'").all());
    for (const workspace of workspaces) assertOutside(await realpath(String(workspace.workspace_path)));
    try { await lstat(canonicalDestination); throw new Error('Backup destination already exists; refusing to overwrite it.'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const filesystem = await statfs(parent);
    if (!Number.isSafeInteger(filesystem.bavail * filesystem.bsize) || filesystem.bavail * filesystem.bsize <= 0) {
      throw new Error('Backup destination free-space state is unavailable.');
    }
    return canonicalDestination;
  }

  async #validateRecordedDestination(intent: BackupMaintenanceIntent): Promise<void> {
    if (resolve(intent.destination) !== intent.destination) throw new Error('Interrupted backup destination is not canonical.');
    const parent = dirname(intent.destination);
    const parentInfo = await lstat(parent);
    if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink() || await realpath(parent) !== parent) {
      throw new Error('Interrupted backup destination parent changed; refusing recovery.');
    }
    const dataDir = await realpath(this.config.dataDir);
    const relativeToData = relative(dataDir, intent.destination);
    if (relativeToData !== '..' && !relativeToData.startsWith('..' + sep)) {
      throw new Error('Interrupted backup destination is inside the Gateway Data Directory.');
    }
    let destinationInfo;
    try { destinationInfo = await lstat(intent.destination); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    if (!destinationInfo.isDirectory() || destinationInfo.isSymbolicLink()) throw new Error('Interrupted backup destination is not a real directory.');
    if ((intent.destinationDevice !== 0 || intent.destinationInode !== 0)
      && (destinationInfo.dev !== intent.destinationDevice || destinationInfo.ino !== intent.destinationInode)) {
      throw new Error('Interrupted backup destination identity changed; refusing recovery.');
    }
  }

  async #waitForQuiescence(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const ownedStatuses = ['running', 'awaiting_approval', 'cancelling', 'recovering', 'manual_review'];
    while (true) {
      const placeholders = ownedStatuses.map(() => '?').join(',');
      const count = Number(this.store.read((db) => db.prepare(`SELECT COUNT(*) AS count FROM runs WHERE status IN (${placeholders})`).get(...ownedStatuses)?.count ?? 0));
      if (count === 0) return;
      if (Date.now() >= deadline) throw new Error(`Gateway did not reach a quiescent boundary; ${count} owned or unresolved Run(s) remain.`);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(100, Math.max(1, deadline - Date.now()))));
    }
  }

  async #removeOwnedDestination(path: string, createdInfo: Awaited<ReturnType<typeof lstat>>): Promise<boolean> {
    const current = await lstat(path);
    if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== createdInfo.dev || current.ino !== createdInfo.ino) return false;
    await rm(path, { recursive: true, force: false });
    return true;
  }

  async #applicationVersion(): Promise<string> {
    const packagePath = new URL('../../../package.json', import.meta.url);
    const file = await open(packagePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const metadata = JSON.parse(await file.readFile({ encoding: 'utf8' })) as { version?: unknown };
      if (typeof metadata.version !== 'string' || !metadata.version.trim()) throw new Error('Gateway application version is unavailable.');
      return metadata.version;
    } finally { await file.close(); }
  }
}

async function writeFileSecure(path: string, content: string): Promise<void> {
  const file = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { await file.writeFile(content); await file.sync(); } finally { await file.close(); }
}

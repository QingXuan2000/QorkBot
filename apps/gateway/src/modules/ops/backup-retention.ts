import { createHash } from 'node:crypto';
import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { readBackupManifest, verifyBackupManifest } from './backup-manifest.js';

export const defaultBackupRetentionCount = 7;
const maxBackupDirectories = 1_024;
const maxCleanupFiles = 200_000;
const maxCleanupBytes = 8_589_934_592;

export interface BackupRetentionReference {
  backupId: string;
  destination: string;
  createdAt: string;
  manifestSha256: string;
}

export interface BackupRetentionPlanItem {
  backupId: string;
  destination: string;
  createdAt: string;
  disposition: 'keep' | 'protected' | 'eligible' | 'audit_missing';
}

export interface BackupRetentionPlan {
  root: string;
  keepLast: number;
  validManifestCount: number;
  items: BackupRetentionPlanItem[];
  retainedUnknown: Array<{ name: string; reason: string }>;
}

const jsonManifest = (manifest: Awaited<ReturnType<typeof readBackupManifest>>): string => JSON.stringify(manifest);

function containsPath(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

async function validateRoot(rootInput: string, dataDirInput: string): Promise<{ root: string; info: Awaited<ReturnType<typeof lstat>> }> {
  if (!isAbsolute(rootInput)) throw new Error('Backup retention root must be an absolute path.');
  const root = resolve(rootInput);
  const dataDir = resolve(dataDirInput);
  if (containsPath(dataDir, root)) throw new Error('Backup retention root must not be inside the Gateway Data Directory.');
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(root) !== root) {
    throw new Error('Backup retention root must be an existing real directory without symlink traversal.');
  }
  return { root, info };
}

async function inspectBackupDirectories(root: string, dataDir: string): Promise<{
  entries: Array<{ backupId: string; destination: string; createdAt: string; manifestSha256: string; dev: number; ino: number }>;
  retainedUnknown: Array<{ name: string; reason: string }>;
}> {
  const directoryEntries = await readdir(root, { withFileTypes: true });
  if (directoryEntries.length > maxBackupDirectories) throw new Error(`Backup retention root exceeds the ${maxBackupDirectories}-entry scan limit.`);
  const entries: Array<{ backupId: string; destination: string; createdAt: string; manifestSha256: string; dev: number; ino: number }> = [];
  const retainedUnknown: Array<{ name: string; reason: string }> = [];
  for (const entry of directoryEntries) {
    const destination = resolve(root, entry.name);
    let info;
    try { info = await lstat(destination); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { retainedUnknown.push({ name: entry.name, reason: 'changed_during_scan' }); continue; }
      throw error;
    }
    if (entry.isSymbolicLink() || info.isSymbolicLink() || !info.isDirectory()) {
      retainedUnknown.push({ name: entry.name, reason: 'not_a_real_backup_directory' });
      continue;
    }
    if (containsPath(destination, dataDir) || containsPath(dataDir, destination)) {
      retainedUnknown.push({ name: entry.name, reason: 'overlaps_gateway_data_directory' });
      continue;
    }
    try {
      const manifest = await readBackupManifest(destination);
      entries.push({ backupId: manifest.backupId, destination, createdAt: manifest.createdAt,
        manifestSha256: createHash('sha256').update(jsonManifest(manifest)).digest('hex'), dev: info.dev, ino: info.ino });
    } catch (error) {
      retainedUnknown.push({ name: entry.name, reason: error instanceof Error ? error.message.slice(0, 200) : 'invalid_manifest' });
    }
  }
  entries.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.backupId.localeCompare(right.backupId));
  return { entries, retainedUnknown };
}

export async function planBackupRetention(input: {
  backupRoot: string;
  dataDir: string;
  references: readonly BackupRetentionReference[];
  protectedBackupIds?: ReadonlySet<string>;
  keepLast?: number;
}): Promise<BackupRetentionPlan> {
  const keepLast = input.keepLast ?? defaultBackupRetentionCount;
  if (!Number.isSafeInteger(keepLast) || keepLast < 1 || keepLast > 100) throw new RangeError('Backup retention keepLast must be between 1 and 100.');
  const { root } = await validateRoot(input.backupRoot, input.dataDir);
  const { entries, retainedUnknown } = await inspectBackupDirectories(root, resolve(input.dataDir));
  if (new Set(entries.map((entry) => entry.backupId)).size !== entries.length) throw new Error('Backup retention root contains duplicate backup IDs.');
  const referenced = new Map(input.references.map((reference) => [reference.backupId, reference]));
  const protectedIds = input.protectedBackupIds ?? new Set<string>();
  const mostRecent = new Set(entries.slice(0, keepLast).map((entry) => entry.backupId));
  const items = entries.map((entry): BackupRetentionPlanItem => {
    if (protectedIds.has(entry.backupId)) return { backupId: entry.backupId, destination: entry.destination, createdAt: entry.createdAt, disposition: 'protected' };
    if (mostRecent.has(entry.backupId)) return { backupId: entry.backupId, destination: entry.destination, createdAt: entry.createdAt, disposition: 'keep' };
    const audit = referenced.get(entry.backupId);
    if (!audit || resolve(audit.destination) !== entry.destination || audit.createdAt !== entry.createdAt || audit.manifestSha256 !== entry.manifestSha256) {
      return { backupId: entry.backupId, destination: entry.destination, createdAt: entry.createdAt, disposition: 'audit_missing' };
    }
    return { backupId: entry.backupId, destination: entry.destination, createdAt: entry.createdAt, disposition: 'eligible' };
  });
  return { root, keepLast, validManifestCount: entries.length, items, retainedUnknown };
}

export async function pruneBackupArchive(input: {
  backupRoot: string;
  dataDir: string;
  backupId: string;
  references: readonly BackupRetentionReference[];
  protectedBackupIds?: ReadonlySet<string>;
  keepLast?: number;
}): Promise<{ backupId: string; destination: string; verifiedFiles: number; totalBytes: number }> {
  if (!/^[0-9a-f-]{36}$/i.test(input.backupId)) throw new Error('Backup ID is invalid.');
  const plan = await planBackupRetention({ ...input, keepLast: input.keepLast ?? defaultBackupRetentionCount });
  const candidate = plan.items.find((item) => item.backupId === input.backupId);
  if (!candidate) throw new Error('Backup archive was not found in the retention root.');
  if (candidate.disposition !== 'eligible') throw new Error(`Backup archive is retained by policy: ${candidate.disposition}.`);

  const before = await lstat(candidate.destination);
  if (!before.isDirectory() || before.isSymbolicLink() || await realpath(dirname(candidate.destination)) !== plan.root) {
    throw new Error('Backup archive path changed or traverses a symlink.');
  }
  const verification = await verifyBackupManifest(candidate.destination, { maxFiles: maxCleanupFiles, maxTotalBytes: maxCleanupBytes });
  if (verification.manifest.backupId !== input.backupId) throw new Error('Backup manifest ID does not match the requested archive.');
  const audit = input.references.find((reference) => reference.backupId === input.backupId);
  if (!audit || resolve(audit.destination) !== candidate.destination || audit.createdAt !== verification.manifest.createdAt
    || audit.manifestSha256 !== createHash('sha256').update(jsonManifest(verification.manifest)).digest('hex')) {
    throw new Error('Backup manifest no longer matches its audited creation record.');
  }
  if (verification.manifest.files.length > maxCleanupFiles || verification.totalBytes > maxCleanupBytes) {
    throw new Error(`Backup archive exceeds bounded cleanup (${maxCleanupFiles} files, ${maxCleanupBytes} bytes).`);
  }
  const after = await lstat(candidate.destination);
  if (after.dev !== before.dev || after.ino !== before.ino || !after.isDirectory() || after.isSymbolicLink()) {
    throw new Error('Backup archive identity changed during verification.');
  }
  await rm(candidate.destination, { recursive: true, force: false, maxRetries: 0 });
  return {
    backupId: input.backupId,
    destination: candidate.destination,
    verifiedFiles: verification.verifiedFiles,
    totalBytes: verification.totalBytes,
  };
}

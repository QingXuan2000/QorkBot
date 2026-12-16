import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, readdir, rename, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertOwnershipInvariant } from '../store/sqlite-store.js';

export const backupManifestFileName = 'backup-manifest.json';
const manifestFormat = 'qorkbot-backup';
const manifestVersion = 1;
const maxManifestBytes = 16 * 1024 * 1024;

export type BackupPayloadRole = 'database' | 'configuration' | 'workspace' | 'recovery_evidence';

export interface BackupManifestEntry {
  path: string;
  role: BackupPayloadRole;
  sizeBytes: number;
  sha256: string;
}

export interface BackupManifest {
  format: typeof manifestFormat;
  version: typeof manifestVersion;
  backupId: string;
  createdAt: string;
  applicationVersion: string;
  schemaVersion: number;
  dataEpoch: string;
  files: BackupManifestEntry[];
}

export interface BackupManifestMetadata {
  applicationVersion: string;
  schemaVersion: number;
  dataEpoch: string;
  backupId?: string;
  createdAt?: string;
}

export interface BackupManifestVerification {
  manifest: BackupManifest;
  verifiedFiles: number;
  totalBytes: number;
}

function assertMetadata(metadata: BackupManifestMetadata): void {
  if (!metadata || typeof metadata.applicationVersion !== 'string' || !metadata.applicationVersion.trim()) {
    throw new TypeError('Backup applicationVersion is required.');
  }
  if (!Number.isSafeInteger(metadata.schemaVersion) || metadata.schemaVersion < 1) {
    throw new TypeError('Backup schemaVersion must be a positive integer.');
  }
  if (typeof metadata.dataEpoch !== 'string' || !metadata.dataEpoch.trim()) {
    throw new TypeError('Backup dataEpoch is required.');
  }
  if (metadata.backupId !== undefined && !/^[0-9a-f-]{36}$/i.test(metadata.backupId)) {
    throw new TypeError('Backup backupId must be a UUID.');
  }
  if (metadata.createdAt !== undefined && (!Number.isFinite(Date.parse(metadata.createdAt)) || new Date(metadata.createdAt).toISOString() !== metadata.createdAt)) {
    throw new TypeError('Backup createdAt must be a canonical ISO timestamp.');
  }
}

function relativePosix(root: string, filePath: string): string {
  return relative(root, filePath).split(sep).join('/');
}

function validateRelativePath(path: unknown): asserts path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096
    || path.startsWith('/') || path.includes('\\') || path.split('/').some((part) => !part || part === '.' || part === '..')
    || path === backupManifestFileName) {
    throw new Error('Backup manifest contains an unsafe payload path.');
  }
}

async function collectPayloadFiles(root: string, maxEntries?: number): Promise<Array<{ absolutePath: string; path: string }>> {
  const files: Array<{ absolutePath: string; path: string }> = [];
  let entriesSeen = 0;
  const visit = async (directory: string): Promise<void> => {
    const handle = await opendir(directory);
    for await (const entry of handle) {
      if (directory === root && entry.name === backupManifestFileName) continue;
      entriesSeen += 1;
      if (maxEntries !== undefined && entriesSeen > maxEntries) throw new Error(`Backup payload exceeds the ${maxEntries}-entry verification limit.`);
      const absolutePath = join(directory, entry.name);
      const info = await lstat(absolutePath);
      if (info.isSymbolicLink()) throw new Error(`Backup payload must not contain symlinks: ${relativePosix(root, absolutePath)}`);
      if (info.isDirectory()) {
        await visit(absolutePath);
      } else if (info.isFile()) {
        files.push({ absolutePath, path: relativePosix(root, absolutePath) });
      } else {
        throw new Error(`Backup payload contains a non-regular file: ${relativePosix(root, absolutePath)}`);
      }
    }
  };
  await visit(root);
  files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  return files;
}

function roleForPath(path: string): BackupPayloadRole {
  if (path === 'gateway.db' || path.startsWith('evidence/')) return path === 'gateway.db' ? 'database' : 'recovery_evidence';
  if (path === 'config.yaml' || path.startsWith('config/')) return 'configuration';
  if (path.startsWith('workspaces/')) return 'workspace';
  throw new Error(`Backup payload path has no declared role: ${path}`);
}

async function hashFile(path: string, maxBytes?: number): Promise<{ sizeBytes: number; sha256: string }> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const digest = createHash('sha256');
  let sizeBytes = 0;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error(`Backup payload is not a regular file: ${path}`);
    while (true) {
      const { bytesRead } = await file.read(buffer, 0, buffer.byteLength, null);
      if (bytesRead === 0) break;
      sizeBytes += bytesRead;
      if (!Number.isSafeInteger(sizeBytes)) throw new Error(`Backup payload is too large to verify: ${path}`);
      if (maxBytes !== undefined && sizeBytes > maxBytes) throw new Error(`Backup payload exceeds its declared or permitted size: ${path}`);
      digest.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await file.close();
  }
  return { sizeBytes, sha256: digest.digest('hex') };
}

export async function createBackupManifest(rootPath: string, metadata: BackupManifestMetadata): Promise<BackupManifest> {
  assertMetadata(metadata);
  const root = resolve(rootPath);
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('Backup root must be a real directory.');

  const files = await collectPayloadFiles(root);
  if (files.length === 0) throw new Error('Backup payload is empty.');
  const entries: BackupManifestEntry[] = [];
  for (const file of files) {
    validateRelativePath(file.path);
    const digest = await hashFile(file.absolutePath);
    entries.push({ path: file.path, role: roleForPath(file.path), ...digest });
  }
  return {
    format: manifestFormat,
    version: manifestVersion,
    backupId: metadata.backupId ?? randomUUID(),
    createdAt: metadata.createdAt ?? new Date().toISOString(),
    applicationVersion: metadata.applicationVersion,
    schemaVersion: metadata.schemaVersion,
    dataEpoch: metadata.dataEpoch,
    files: entries,
  };
}

export async function writeBackupManifest(rootPath: string, manifest: BackupManifest): Promise<void> {
  validateManifest(manifest);
  const root = resolve(rootPath);
  const manifestPath = join(root, backupManifestFileName);
  try {
    const existing = await lstat(manifestPath);
    if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('Backup manifest destination must be a regular file.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const temporaryPath = join(root, `.${backupManifestFileName}.${randomUUID()}.tmp`);
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  if (bytes.byteLength > maxManifestBytes) throw new Error('Backup manifest exceeds the supported size limit.');
  let temporaryCreated = false;
  try {
    const file = await open(temporaryPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
    temporaryCreated = true;
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporaryPath, manifestPath);
    temporaryCreated = false;
    const directory = await open(dirname(manifestPath), constants.O_RDONLY);
    try { await directory.sync(); } finally { await directory.close(); }
  } finally {
    if (temporaryCreated) await unlink(temporaryPath).catch(() => undefined);
  }
}

function validateManifest(value: unknown): asserts value is BackupManifest {
  if (!value || typeof value !== 'object') throw new Error('Backup manifest must be an object.');
  const manifest = value as Partial<BackupManifest>;
  if (manifest.format !== manifestFormat || manifest.version !== manifestVersion
    || typeof manifest.backupId !== 'string' || !/^[0-9a-f-]{36}$/i.test(manifest.backupId)
    || typeof manifest.applicationVersion !== 'string' || !manifest.applicationVersion.trim()
    || !Number.isSafeInteger(manifest.schemaVersion) || Number(manifest.schemaVersion) < 1
    || typeof manifest.dataEpoch !== 'string' || !manifest.dataEpoch.trim()
    || typeof manifest.createdAt !== 'string' || !Number.isFinite(Date.parse(manifest.createdAt))
    || new Date(manifest.createdAt).toISOString() !== manifest.createdAt
    || !Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('Backup manifest metadata is invalid or unsupported.');
  }
  let previousPath = '';
  const paths = new Set<string>();
  for (const entry of manifest.files) {
    if (!entry || typeof entry !== 'object') throw new Error('Backup manifest contains an invalid file entry.');
    validateRelativePath(entry.path);
    if (paths.has(entry.path) || entry.path <= previousPath) throw new Error('Backup manifest file paths must be unique and sorted.');
    previousPath = entry.path;
    paths.add(entry.path);
    if (!['database', 'configuration', 'workspace', 'recovery_evidence'].includes(entry.role)
      || roleForPath(entry.path) !== entry.role
      || !Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0
      || typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      throw new Error(`Backup manifest entry is invalid: ${entry.path}`);
    }
  }
  if (!paths.has('gateway.db')) throw new Error('Backup manifest does not contain gateway.db.');
}

export async function verifyBackupManifest(rootPath: string, limits: { maxFiles?: number; maxTotalBytes?: number } = {}): Promise<BackupManifestVerification> {
  const root = resolve(rootPath);
  const manifest = await readBackupManifest(root);
  if (limits.maxFiles !== undefined && (!Number.isSafeInteger(limits.maxFiles) || limits.maxFiles < 1 || manifest.files.length > limits.maxFiles)) {
    throw new Error(`Backup manifest exceeds the ${limits.maxFiles}-file verification limit.`);
  }
  const declaredBytes = manifest.files.reduce((total, entry) => total + entry.sizeBytes, 0);
  if (!Number.isSafeInteger(declaredBytes) || limits.maxTotalBytes !== undefined
    && (!Number.isSafeInteger(limits.maxTotalBytes) || limits.maxTotalBytes < 1 || declaredBytes > limits.maxTotalBytes)) {
    throw new Error(`Backup manifest exceeds the ${limits.maxTotalBytes ?? 'supported'}-byte verification limit.`);
  }

  const diskFiles = await collectPayloadFiles(root, limits.maxFiles);
  const expectedPaths = manifest.files.map((entry) => entry.path);
  const actualPaths = diskFiles.map((entry) => entry.path);
  if (actualPaths.length !== expectedPaths.length || actualPaths.some((path, index) => path !== expectedPaths[index])) {
    throw new Error('Backup payload inventory does not match its manifest.');
  }
  let totalBytes = 0;
  for (let index = 0; index < manifest.files.length; index += 1) {
    const expected = manifest.files[index]!;
    const actual = await hashFile(diskFiles[index]!.absolutePath, expected.sizeBytes);
    if (actual.sizeBytes !== expected.sizeBytes || actual.sha256 !== expected.sha256) {
      throw new Error(`Backup payload verification failed: ${expected.path}`);
    }
    totalBytes += actual.sizeBytes;
    if (!Number.isSafeInteger(totalBytes)) throw new Error('Backup payload size exceeds the supported range.');
  }
  verifyDatabasePayload(join(root, 'gateway.db'), manifest);
  return { manifest, verifiedFiles: manifest.files.length, totalBytes };
}

/** Reads validated manifest metadata without claiming that the payload has been verified. */
export async function readBackupManifest(rootPath: string): Promise<BackupManifest> {
  const root = resolve(rootPath);
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('Backup root must be a real directory.');
  const manifestPath = join(root, backupManifestFileName);
  const info = await lstat(manifestPath);
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxManifestBytes) throw new Error('Backup manifest must be a bounded regular file.');
  const source = await open(manifestPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let manifest: unknown;
  try { manifest = JSON.parse(await source.readFile({ encoding: 'utf8' })); }
  catch (error) { throw new Error('Backup manifest is not valid JSON.', { cause: error }); }
  finally { await source.close(); }
  validateManifest(manifest);
  return manifest;
}

function verifyDatabasePayload(databasePath: string, manifest: BackupManifest): void {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const journal = database.prepare('PRAGMA journal_mode').get();
    if (String(journal && Object.values(journal)[0]).toLowerCase() !== 'delete') {
      throw new Error('Backup SQLite journal mode must be DELETE to keep the snapshot self-contained.');
    }
    const integrity = database.prepare('PRAGMA integrity_check').all();
    const messages = integrity.map((row) => String(Object.values(row)[0]));
    if (messages.length !== 1 || messages[0] !== 'ok') throw new Error(`Backup SQLite integrity check failed: ${messages.join('; ') || 'no result'}`);
    const foreignKeyViolations = database.prepare('PRAGMA foreign_key_check').all();
    if (foreignKeyViolations.length) throw new Error(`Backup SQLite has ${foreignKeyViolations.length} foreign-key violation(s).`);
    const schema = database.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get() as { version?: unknown } | undefined;
    const schemaVersion = Number(schema?.version ?? 0);
    if (schemaVersion !== manifest.schemaVersion) throw new Error('Backup SQLite schema version does not match its manifest.');
    const epochRow = database.prepare("SELECT value FROM system_state WHERE state_key='data_epoch'").get() as { value?: unknown } | undefined;
    let dataEpoch: unknown;
    try { dataEpoch = JSON.parse(String(epochRow?.value)); }
    catch (error) { throw new Error('Backup SQLite Data Epoch is invalid.', { cause: error }); }
    if (typeof dataEpoch !== 'string' || dataEpoch !== manifest.dataEpoch) throw new Error('Backup SQLite Data Epoch does not match its manifest.');
    assertOwnershipInvariant(database);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Backup SQLite')) throw error;
    throw new Error('Backup SQLite validation failed.', { cause: error });
  } finally {
    database.close();
  }
}

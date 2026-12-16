import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBackupManifest, writeBackupManifest } from '../src/modules/ops/backup-manifest.js';
import { planBackupRetention, pruneBackupArchive } from '../src/modules/ops/backup-retention.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';

let rootDir: string;
let dataDir: string;
let baseDir: string;
let archiveIds: string[];
let references: Array<{ backupId: string; destination: string; createdAt: string; manifestSha256: string }>;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'qorkbot-retention-root-'));
  dataDir = join(rootDir, 'data');
  await mkdir(dataDir);
  baseDir = join(rootDir, 'base');
  await mkdir(baseDir);
  const store = await GatewayStore.open(join(rootDir, 'source'));
  await store.backupTo(join(baseDir, 'gateway.db'));
  const schemaVersion = store.getDiagnostics().schemaVersion;
  const dataEpoch = store.getDataEpoch();
  store.close();

  archiveIds = [];
  references = [];
  for (let index = 0; index < 9; index += 1) {
    const backupId = randomUUID();
    const destination = join(rootDir, `backup-${index}`);
    await mkdir(destination, { mode: 0o700 });
    await copyFile(join(baseDir, 'gateway.db'), join(destination, 'gateway.db'));
    const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
    const manifest = await createBackupManifest(destination, {
      applicationVersion: '0.1.0', schemaVersion, dataEpoch, backupId, createdAt,
    });
    await writeBackupManifest(destination, manifest);
    archiveIds.push(backupId);
    references.push({ backupId, destination, createdAt,
      manifestSha256: createHash('sha256').update(JSON.stringify(manifest)).digest('hex') });
  }
  await mkdir(join(rootDir, 'incomplete'));
  await writeFile(join(rootDir, 'incomplete', 'backup-manifest.json'), '{broken');
});

afterEach(async () => { await rm(rootDir, { recursive: true, force: true }); });

describe('C3/C4 backup retention', () => {
  it('keeps seven recent verified manifests, protects recovery references, and reports unknown folders', async () => {
    const plan = await planBackupRetention({ backupRoot: rootDir, dataDir, references,
      protectedBackupIds: new Set([archiveIds[0]!]) });
    expect(plan).toMatchObject({ keepLast: 7, validManifestCount: 9 });
    expect(plan.items.find((item) => item.backupId === archiveIds[0])?.disposition).toBe('protected');
    expect(plan.items.find((item) => item.backupId === archiveIds[1])?.disposition).toBe('eligible');
    expect(plan.items.slice(0, 7).every((item) => item.disposition === 'keep')).toBe(true);
    expect(plan.retainedUnknown).toContainEqual({ name: 'incomplete', reason: 'Backup manifest is not valid JSON.' });
  });

  it('deletes only an explicitly selected eligible archive after full payload verification', async () => {
    const selected = archiveIds[1]!;
    const result = await pruneBackupArchive({ backupRoot: rootDir, dataDir, backupId: selected, references,
      protectedBackupIds: new Set([archiveIds[0]!]) });
    expect(result).toMatchObject({ backupId: selected, verifiedFiles: 1, totalBytes: expect.any(Number) });
    await expect(stat(join(rootDir, 'backup-1'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(pruneBackupArchive({ backupRoot: rootDir, dataDir, backupId: archiveIds[2]!, references }))
      .rejects.toThrow('retained by policy: keep');
    await expect(pruneBackupArchive({ backupRoot: rootDir, dataDir, backupId: archiveIds[0]!, references,
      protectedBackupIds: new Set([archiveIds[0]!]) })).rejects.toThrow('retained by policy: protected');
  });

  it('refuses roots that overlap the live Data Directory and preserves archives whose audit metadata changed', async () => {
    await expect(planBackupRetention({ backupRoot: dataDir, dataDir, references })).rejects.toThrow('must not be inside');
    const staleReferences = references.map((reference) => reference.backupId === archiveIds[1]
      ? { ...reference, manifestSha256: '0'.repeat(64) } : reference);
    await expect(pruneBackupArchive({ backupRoot: rootDir, dataDir, backupId: archiveIds[1]!, references: staleReferences }))
      .rejects.toThrow('retained by policy: audit_missing');
    await expect(stat(join(rootDir, 'backup-1'))).resolves.toBeDefined();
  });
});

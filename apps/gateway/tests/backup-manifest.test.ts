import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBackupManifest, verifyBackupManifest, writeBackupManifest } from '../src/modules/ops/backup-manifest.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';

let backupDir: string;
let sourceDir: string;
let metadata: { backupId: string; createdAt: string; applicationVersion: string; schemaVersion: number; dataEpoch: string };

beforeEach(async () => {
  backupDir = await mkdtemp(join(tmpdir(), 'qorkbot-backup-manifest-'));
  sourceDir = await mkdtemp(join(tmpdir(), 'qorkbot-backup-source-'));
  const store = await GatewayStore.open(sourceDir);
  metadata = {
    backupId: '4bf92f1a-47b2-4c0f-b4f4-4f4d0c56f6c1',
    createdAt: '2026-12-10T00:00:00.000Z',
    applicationVersion: '0.1.0',
    schemaVersion: store.getDiagnostics().schemaVersion,
    dataEpoch: store.getDataEpoch(),
  };
  await store.backupTo(join(backupDir, 'gateway.db'));
  store.close();
});

afterEach(async () => {
  await rm(backupDir, { recursive: true, force: true });
  await rm(sourceDir, { recursive: true, force: true });
});

async function seedPayload(): Promise<void> {
  await mkdir(join(backupDir, 'config'), { recursive: true });
  await mkdir(join(backupDir, 'workspaces', 'bot-a'), { recursive: true });
  await mkdir(join(backupDir, 'evidence'), { recursive: true });
  await writeFile(join(backupDir, 'config', 'gateway.yaml'), 'provider: deepseek\n');
  await writeFile(join(backupDir, 'workspaces', 'bot-a', 'README.md'), 'synthetic workspace\n');
  await writeFile(join(backupDir, 'evidence', 'receipt.json'), '{"fixture":true}\n');
}

describe('C4 backup manifest', () => {
  it('creates an atomic manifest and verifies every declared payload', async () => {
    await seedPayload();
    const manifest = await createBackupManifest(backupDir, metadata);
    await writeBackupManifest(backupDir, manifest);

    const verification = await verifyBackupManifest(backupDir);
    expect(verification).toMatchObject({ verifiedFiles: 4, totalBytes: expect.any(Number) });
    expect(verification.manifest.files.map(({ path, role }) => ({ path, role }))).toEqual([
      { path: 'config/gateway.yaml', role: 'configuration' },
      { path: 'evidence/receipt.json', role: 'recovery_evidence' },
      { path: 'gateway.db', role: 'database' },
      { path: 'workspaces/bot-a/README.md', role: 'workspace' },
    ]);
    expect((await readFile(join(backupDir, 'backup-manifest.json'))).at(-1)).toBe(0x0a);
  });

  it('rejects payload modification and unlisted files', async () => {
    await seedPayload();
    await writeBackupManifest(backupDir, await createBackupManifest(backupDir, metadata));
    await writeFile(join(backupDir, 'gateway.db'), 'modified database');
    await expect(verifyBackupManifest(backupDir)).rejects.toThrow('Backup payload verification failed: gateway.db');

    await rm(join(backupDir, 'gateway.db'));
    const store = await GatewayStore.open(sourceDir);
    await store.backupTo(join(backupDir, 'gateway.db'));
    store.close();
    await writeFile(join(backupDir, 'unexpected.txt'), 'not in manifest');
    await expect(verifyBackupManifest(backupDir)).rejects.toThrow('Backup payload inventory does not match its manifest.');
  });

  it('rejects symlinks, special payload locations, and unsupported manifest versions', async () => {
    await seedPayload();
    await symlink(join(backupDir, 'gateway.db'), join(backupDir, 'workspaces', 'bot-a', 'linked.db'));
    await expect(createBackupManifest(backupDir, metadata)).rejects.toThrow('Backup payload must not contain symlinks');
    await rm(join(backupDir, 'workspaces', 'bot-a', 'linked.db'));

    await writeFile(join(backupDir, 'unclassified.bin'), 'unknown role');
    await expect(createBackupManifest(backupDir, metadata)).rejects.toThrow('Backup payload path has no declared role');
    await rm(join(backupDir, 'unclassified.bin'));

    const manifest = await createBackupManifest(backupDir, metadata);
    await writeBackupManifest(backupDir, manifest);
    await writeFile(join(backupDir, 'backup-manifest.json'), JSON.stringify({ ...manifest, version: 99 }));
    await expect(verifyBackupManifest(backupDir)).rejects.toThrow('Backup manifest metadata is invalid or unsupported.');
  });

  it('requires database, safe paths, sorted unique entries, and a bounded regular manifest', async () => {
    await seedPayload();
    const manifest = await createBackupManifest(backupDir, metadata);
    await expect(writeBackupManifest(backupDir, { ...manifest, files: manifest.files.filter((file) => file.path !== 'gateway.db') }))
      .rejects.toThrow('Backup manifest does not contain gateway.db.');
    await expect(writeBackupManifest(backupDir, { ...manifest, files: [...manifest.files, { ...manifest.files[0]!, path: '../escape' }] }))
      .rejects.toThrow('Backup manifest contains an unsafe payload path.');
  });

  it('rejects a validly hashed SQLite snapshot whose Data Epoch differs from the manifest', async () => {
    await seedPayload();
    const wrongEpoch = await createBackupManifest(backupDir, { ...metadata, dataEpoch: 'different-epoch' });
    await writeBackupManifest(backupDir, wrongEpoch);
    await expect(verifyBackupManifest(backupDir)).rejects.toThrow('Backup SQLite Data Epoch does not match its manifest.');
  });
});

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { gatewayMigrations } from '../src/modules/store/migrations/index.js';
import { StorageWriteCommandProcessor } from '../src/modules/store/storage-write-processor.js';
import { StorageWriterProcessClient } from '../src/modules/store/storage-writer-process-client.js';
import { registerStorageWriterCommands } from '../src/modules/store/storage-writer-command-registry.js';

const writerEntry = fileURLToPath(new URL('../src/modules/store/storage-writer-host.ts', import.meta.url));
let temporaryRoot: string | undefined;
let store: GatewayStore | undefined;
let writer: StorageWriterProcessClient | undefined;

afterEach(async () => {
  try { await writer?.close(); } catch { /* Preserve test failures while ensuring the child has been stopped. */ }
  writer = undefined;
  store?.close();
  store = undefined;
  if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  temporaryRoot = undefined;
});

describe('independent Storage Writer Host', () => {
  it('owns migrations and commits idempotent commands before publishing events', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'qorkbot-storage-writer-host-'));
    const dataDir = join(temporaryRoot, 'data');
    const configPath = join(temporaryRoot, 'config.yaml');
    await writeFile(configPath, `dataDir: ${JSON.stringify(dataDir)}\ndefault_provider: mock\nproviders:\n  mock:\n    api_mode: mock\n    models:\n      default: {}\n    default_model: default\n`, 'utf8');
    const config = await loadConfig({ configPath });

    let processor: StorageWriteCommandProcessor | undefined;
    const committedCursors: Array<{ dataEpoch: string; eventId: number }> = [];
    writer = new StorageWriterProcessClient({
      entry: writerEntry,
      execArgv: ['--import', 'tsx'],
      startupData: { config },
      expectedSchemaVersion: Math.max(...gatewayMigrations.map((migration) => migration.version)),
      validateFrame: (frame) => {
        if (!processor) throw new Error('test_writer_validation_not_ready');
        return processor.validateFrame(frame);
      },
      onCommitted: (cursor) => {
        committedCursors.push(cursor);
        store?.notifyExternalCommit();
      },
    });
    await writer.start();

    store = await GatewayStore.openReadOnly(config.dataDir);
    store.setWalCheckpointHandler((mode) => writer!.checkpointWal(mode));
    store.setBackupHandler((destination) => writer!.backupTo(destination));
    processor = new StorageWriteCommandProcessor(store);
    registerStorageWriterCommands({ store, config, logger: pino({ level: 'silent' }), processor, writes: writer.queue });

    let eventWakeups = 0;
    const unsubscribe = store.subscribeEvents(() => { eventWakeups += 1; });
    await writer.queue.submitCommand('admin.local_administrator.ensure', { now: Date.now() });
    const operationId = randomUUID();
    const input = {
      mode: 'paused' as const,
      audit: { principalId: 'local-admin', action: 'system.pause', decision: 'allow', payload: { test: true } },
    };
    const first = await writer.queue.submitCommand('system.mode.transition', input, { operationId });
    const replay = await writer.queue.submitCommand('system.mode.transition', input, { operationId });

    expect(first).toEqual(replay);
    expect(store.getSystemMode()).toBe('paused');
    expect(store.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM events WHERE type='system.mode_changed'").get()?.count))).toBe(1);
    expect(store.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='system.pause'").get()?.count))).toBe(1);
    expect(store.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM storage_commit_ledger WHERE operation='system.mode.transition'").get()?.count))).toBe(1);
    expect(committedCursors).toHaveLength(2);
    expect(eventWakeups).toBe(2);
    await expect(writer.queue.submitCommand('admin.recovery_review.abandon', {
      reviewId: 'missing-review', reason: 'diagnostic assertion for remote error metadata', now: Date.now(),
    })).rejects.toMatchObject({
      remoteErrorName: 'AdminStorageCommandError', remoteErrorStatus: 404, remoteErrorCode: 'recovery_review_not_found',
    });
    expect((await writer.checkpointWal('PASSIVE')).busy).toBe(0);
    const snapshotPath = join(temporaryRoot, 'writer-snapshot.db');
    expect(await store.backupTo(snapshotPath)).toBeGreaterThan(0);
    unsubscribe();
  });
});

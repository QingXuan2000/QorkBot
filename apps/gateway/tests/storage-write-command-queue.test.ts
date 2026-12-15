import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { encodeStorageWriteRequest, encodeStorageWriteResult, parseStorageWriteRequest, parseStorageWriteResult, storagePayloadSha256 } from '../src/modules/store/async-writer-protocol.js';
import { StorageWriteQueueFullError } from '../src/modules/store/async-writer-queue.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { StorageWriteCommandQueue } from '../src/modules/store/storage-write-command-queue.js';
import { StorageWriteCommandProcessor } from '../src/modules/store/storage-write-processor.js';

let dataDir: string;
let store: GatewayStore;
let processor: StorageWriteCommandProcessor;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-storage-write-command-queue-'));
  store = await GatewayStore.open(dataDir);
  processor = new StorageWriteCommandProcessor(store);
  processor.register('test.increment', (value) => z.strictObject({ amount: z.number().int().positive() }).parse(value), (database, payload) => {
    const prior = database.prepare("SELECT value FROM system_state WHERE state_key='queue_test_counter'").get()?.value;
    const count = (prior === undefined ? 0 : Number(JSON.parse(String(prior)))) + payload.amount;
    database.prepare("INSERT INTO system_state(state_key,value,updated_at) VALUES ('queue_test_counter',?,?) ON CONFLICT(state_key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
      .run(JSON.stringify(count), Date.now());
    database.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (NULL,NULL,'queue.test',?,?)")
      .run(JSON.stringify({ count }), Date.now());
    return { count };
  });
});

afterEach(async () => {
  store?.close();
  await rm(dataDir, { recursive: true, force: true });
});

function frame(operationId: string, payload: unknown, priority: 'critical' | 'streaming' | 'background' = 'critical'): string {
  return encodeStorageWriteRequest({
    protocolVersion: 1, operationId, operation: 'test.increment', payload,
    payloadSha256: storagePayloadSha256(payload), priority,
  });
}

function ack(command: string): string {
  const request = parseStorageWriteRequest(command);
  return encodeStorageWriteResult({ protocolVersion: 1, operationId: request.operationId, outcome: 'committed', result: { ack: true } });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('StorageWriteCommandQueue', () => {
  it('validates before admission and commits through the shared processor with idempotent replay', async () => {
    const notifications: Array<{ dataEpoch: string; eventId: number }> = [];
    let subscriberWakeups = 0;
    const unsubscribe = store.subscribeEvents(() => { subscriberWakeups += 1; });
    const queue = new StorageWriteCommandQueue(processor, {
      onCommitted: (cursor) => {
        expect(store.read((db) => Number(db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM events').get()?.id))).toBeGreaterThanOrEqual(cursor.eventId);
        notifications.push(cursor);
      },
    });
    const operationId = randomUUID();
    const command = frame(operationId, { amount: 3 });
    const first = await queue.submitFrame(command);
    const replay = await queue.submitFrame(command);
    const committed = parseStorageWriteResult(first);
    expect(committed).toMatchObject({ operationId, result: { count: 3 }, eventCursor: { eventId: expect.any(Number) } });
    expect(replay).toBe(first);
    expect(store.read((db) => Number(JSON.parse(String(db.prepare("SELECT value FROM system_state WHERE state_key='queue_test_counter'").get()?.value))))).toBe(3);
    expect(store.read((db) => Number(db.prepare('SELECT count(*) AS count FROM storage_commit_ledger').get()?.count))).toBe(1);
    expect(notifications).toEqual([committed.eventCursor, committed.eventCursor]);
    expect(subscriberWakeups).toBe(1);
    unsubscribe();
    await queue.close();
  });

  it('wakes event subscribers from a committed cursor returned by an external Writer', async () => {
    let subscriberWakeups = 0;
    const unsubscribe = store.subscribeEvents(() => { subscriberWakeups += 1; });
    const dataEpoch = randomUUID();
    const queue = new StorageWriteCommandQueue(processor, {
      executeFrame: (command) => {
        const request = parseStorageWriteRequest(command);
        return encodeStorageWriteResult({
          protocolVersion: 1, operationId: request.operationId, outcome: 'committed', result: { stored: true },
          eventCursor: { dataEpoch, eventId: 7 },
        });
      },
      onCommitted: () => store.notifyExternalCommit(),
    });
    const result = await queue.submitFrame(frame(randomUUID(), { amount: 1 }));
    expect(parseStorageWriteResult(result).eventCursor).toEqual({ dataEpoch, eventId: 7 });
    expect(subscriberWakeups).toBe(1);
    unsubscribe();
    await queue.close();
  });

  it('rejects invalid commands before they occupy bounded queue capacity', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const queue = new StorageWriteCommandQueue(processor, {
      maxItems: 1,
      executeFrame: async (command) => { entered.resolve(); await gate.promise; return ack(command); },
    });
    const active = queue.submitFrame(frame(randomUUID(), { amount: 1 }));
    await entered.promise;
    expect(() => queue.submitFrame(encodeStorageWriteRequest({
      protocolVersion: 1, operationId: randomUUID(), operation: 'test.increment', payload: { amount: 0 },
      payloadSha256: storagePayloadSha256({ amount: 0 }), priority: 'critical',
    }))).toThrow();
    await expect(queue.submitFrame(frame(randomUUID(), { amount: 1 }))).rejects.toBeInstanceOf(StorageWriteQueueFullError);
    gate.resolve();
    await active;
    await queue.close();
  });

  it('preserves priority ordering after the active command and FIFO within priority', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const started: string[] = [];
    const first = frame(randomUUID(), { amount: 1 }, 'streaming');
    const stream = frame(randomUUID(), { amount: 2 }, 'streaming');
    const critical = frame(randomUUID(), { amount: 3 }, 'critical');
    const queue = new StorageWriteCommandQueue(processor, {
      executeFrame: async (command) => {
        started.push(command);
        if (command === first) { entered.resolve(); await gate.promise; }
        return ack(command);
      },
    });
    const firstResult = queue.submitFrame(first);
    await entered.promise;
    const streamResult = queue.submitFrame(stream);
    const criticalResult = queue.submitFrame(critical);
    gate.resolve();
    await Promise.all([firstResult, criticalResult, streamResult]);
    expect(started).toEqual([first, critical, stream]);
    await queue.close();
  });
});

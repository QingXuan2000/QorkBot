import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { encodeStorageWriteRequest, parseStorageWriteResult, storagePayloadSha256 } from '../src/modules/store/async-writer-protocol.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { StorageWriteCommandProcessor } from '../src/modules/store/storage-write-processor.js';

let dataDir: string;
let store: GatewayStore;
let processor: StorageWriteCommandProcessor;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-storage-write-processor-'));
  store = await GatewayStore.open(dataDir);
  processor = new StorageWriteCommandProcessor(store);
});
afterEach(async () => {
  store?.close();
  await rm(dataDir, { recursive: true, force: true });
});

const incrementSchema = z.strictObject({ amount: z.number().int().positive() });
const parseIncrement = (value: unknown) => incrementSchema.parse(value);
const increment = (database: Parameters<Parameters<GatewayStore['transaction']>[0]>[0], payload: { amount: number }) => {
  const prior = database.prepare("SELECT value FROM system_state WHERE state_key='processor_test_counter'").get()?.value;
  const count = prior === undefined ? 0 : Number(JSON.parse(String(prior)));
  const next = count + payload.amount;
  database.prepare("INSERT INTO system_state(state_key,value,updated_at) VALUES (?,?,?) ON CONFLICT(state_key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
    .run('processor_test_counter', JSON.stringify(next), Date.now());
  return { count: next };
};

function frame(operationId: string, operation: string, payload: unknown): string {
  return encodeStorageWriteRequest({
    protocolVersion: 1, operationId, operation, payload,
    payloadSha256: storagePayloadSha256(payload), priority: 'critical',
  });
}

describe('StorageWriteCommandProcessor', () => {
  it('commits handler state and ledger atomically, then replays the saved result and cursor', () => {
    processor.register('test.increment', parseIncrement, increment);
    const operationId = randomUUID();
    const request = frame(operationId, 'test.increment', { amount: 2 });
    const first = processor.executeFrame(request);
    const replay = processor.executeFrame(request);
    expect(parseStorageWriteResult(first)).toMatchObject({
      operationId, outcome: 'committed', result: { count: 2 },
    });
    expect(replay).toBe(first);
    expect(store.read((db) => Number(JSON.parse(String(db.prepare("SELECT value FROM system_state WHERE state_key='processor_test_counter'").get()?.value)))))
      .toBe(2);
    expect(store.read((db) => Number(db.prepare('SELECT count(*) AS count FROM storage_commit_ledger').get()?.count))).toBe(1);
  });

  it('rejects changed payloads for a committed operation ID', () => {
    processor.register('test.increment', parseIncrement, increment);
    const operationId = randomUUID();
    processor.executeFrame(frame(operationId, 'test.increment', { amount: 1 }));
    expect(() => processor.executeFrame(frame(operationId, 'test.increment', { amount: 2 })))
      .toThrow('operation_id_payload_mismatch');
    expect(store.read((db) => Number(JSON.parse(String(db.prepare("SELECT value FROM system_state WHERE state_key='processor_test_counter'").get()?.value)))))
      .toBe(1);
  });

  it('rolls back domain changes when a result cannot fit in the protocol envelope', () => {
    processor.register('test.oversized', (value) => z.strictObject({ marker: z.string() }).parse(value), (database) => {
      database.prepare("INSERT INTO system_state(state_key,value,updated_at) VALUES ('processor_oversized','true',?)").run(Date.now());
      return { result: 'x'.repeat(65_536) };
    });
    const operationId = randomUUID();
    expect(() => processor.executeFrame(frame(operationId, 'test.oversized', { marker: 'write-then-fail' })))
      .toThrow(/65536-byte limit/);
    expect(store.read((db) => db.prepare("SELECT 1 FROM system_state WHERE state_key='processor_oversized'").get())).toBeUndefined();
    expect(store.read((db) => Number(db.prepare('SELECT count(*) AS count FROM storage_commit_ledger').get()?.count))).toBe(0);
  });

  it('requires an explicitly registered operation', () => {
    const operationId = randomUUID();
    expect(() => processor.executeFrame(frame(operationId, 'test.unknown', {}))).toThrow('storage_operation_not_allowed');
  });

  it('rejects duplicate registrations and invalid operation names', () => {
    processor.register('test.increment', parseIncrement, increment);
    expect(() => processor.register('test.increment', parseIncrement, increment)).toThrow('already registered');
    expect(() => processor.register('Not-valid', parseIncrement, increment)).toThrow('invalid');
  });
});

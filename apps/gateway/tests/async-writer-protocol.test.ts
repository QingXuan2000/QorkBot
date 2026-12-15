import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  encodeStorageWriteRequest, encodeStorageWriteResult, MAX_STORAGE_WRITE_REQUEST_BYTES,
  MAX_STORAGE_WRITE_RESULT_BYTES, parseStorageWriteRequest, parseStorageWriteResult, storagePayloadSha256,
} from '../src/modules/store/async-writer-protocol.js';

describe('S7 async writer IPC protocol', () => {
  it('round-trips bounded versioned commands and canonical payload hashes', () => {
    const payload = { amount: 4, nested: { z: true, a: 'value' } };
    const frame = encodeStorageWriteRequest({
      protocolVersion: 1, operationId: randomUUID(), operation: 'runtime.admit', payload,
      payloadSha256: storagePayloadSha256(payload), priority: 'critical',
    });
    expect(parseStorageWriteRequest(frame)).toMatchObject({ protocolVersion: 1, operation: 'runtime.admit', payload });
    expect(storagePayloadSha256({ z: true, a: 1 })).toBe(storagePayloadSha256({ a: 1, z: true }));
    expect(storagePayloadSha256({ optional: undefined })).toBe(storagePayloadSha256({}));
    const background = encodeStorageWriteRequest({ protocolVersion: 1, operationId: randomUUID(), operation: 'ops.alert.reconcile', payload,
      payloadSha256: storagePayloadSha256(payload), priority: 'background' });
    expect(parseStorageWriteRequest(background).priority).toBe('background');
  });

  it('rejects unknown fields, invalid operation names, and mismatched payload hashes', () => {
    const operationId = randomUUID();
    const payload = { amount: 4 };
    const base = { protocolVersion: 1 as const, operationId, operation: 'runtime.admit', payload,
      payloadSha256: storagePayloadSha256(payload), priority: 'critical' as const };
    expect(() => encodeStorageWriteRequest({ ...base, extra: true } as never)).toThrow();
    expect(() => encodeStorageWriteRequest({ ...base, operation: 'Runtime Admit' })).toThrow();
    expect(() => encodeStorageWriteRequest({ ...base, payloadSha256: '0'.repeat(64) })).toThrow(/hash/);
  });

  it('enforces separate request and committed-result byte caps', () => {
    const payload = { text: 'a'.repeat(MAX_STORAGE_WRITE_REQUEST_BYTES) };
    expect(() => encodeStorageWriteRequest({ protocolVersion: 1, operationId: randomUUID(),
      operation: 'runtime.admit', payload, payloadSha256: storagePayloadSha256(payload), priority: 'critical' })).toThrow(/limit/);
    expect(() => encodeStorageWriteResult({ protocolVersion: 1, operationId: randomUUID(), outcome: 'committed',
      result: { text: 'a'.repeat(MAX_STORAGE_WRITE_RESULT_BYTES) } })).toThrow(/limit/);
  });

  it('requires committed event cursors to carry both an epoch and a positive event ID', () => {
    const operationId = randomUUID();
    const encoded = encodeStorageWriteResult({ protocolVersion: 1, operationId, outcome: 'committed', result: { admitted: true },
      eventCursor: { dataEpoch: randomUUID(), eventId: 1 } });
    expect(parseStorageWriteResult(encoded)).toMatchObject({ operationId, outcome: 'committed', eventCursor: { eventId: 1 } });
    expect(() => encodeStorageWriteResult({ protocolVersion: 1, operationId, outcome: 'committed', result: {},
      eventCursor: { dataEpoch: randomUUID(), eventId: 0 } })).toThrow();
  });
});

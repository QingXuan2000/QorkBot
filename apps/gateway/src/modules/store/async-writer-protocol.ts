import { createHash } from 'node:crypto';
import { z } from 'zod';

export const MAX_STORAGE_WRITE_REQUEST_BYTES = 256 * 1024;
export const MAX_STORAGE_WRITE_RESULT_BYTES = 64 * 1024;
export type StorageWritePriority = 'critical' | 'streaming' | 'background';

const operationNameSchema = z.string().regex(/^[a-z][a-z0-9._-]{0,127}$/);
const operationIdSchema = z.string().uuid();
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const storageWriteRequestSchema = z.strictObject({
  protocolVersion: z.literal(1),
  operationId: operationIdSchema,
  operation: operationNameSchema,
  payload: z.unknown(),
  payloadSha256: sha256Schema,
  priority: z.enum(['critical', 'streaming', 'background']),
});

export const storageWriteResultSchema = z.strictObject({
  protocolVersion: z.literal(1),
  operationId: operationIdSchema,
  outcome: z.literal('committed'),
  result: z.unknown(),
  eventCursor: z.strictObject({ dataEpoch: z.string().uuid(), eventId: z.number().safe().positive() }).optional(),
});

export type StorageWriteRequest = z.infer<typeof storageWriteRequestSchema>;
export type StorageWriteResult = z.infer<typeof storageWriteResultSchema>;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => item === undefined ? 'null' : canonicalJson(item)).join(',')}]`;
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError('Storage protocol payload must contain only JSON values.');
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
}

export function storagePayloadSha256(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

function encodeBounded(value: unknown, limit: number, label: string): string {
  let encoded: string;
  try { encoded = JSON.stringify(value); }
  catch { throw new TypeError(`${label} is not JSON serializable.`); }
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > limit) {
    throw new RangeError(`${label} exceeds the ${limit}-byte limit.`);
  }
  return encoded;
}

export function encodeStorageWriteRequest(request: StorageWriteRequest): string {
  const parsed = storageWriteRequestSchema.parse(request);
  if (storagePayloadSha256(parsed.payload) !== parsed.payloadSha256) {
    throw new TypeError('Storage write payload hash does not match the payload.');
  }
  return encodeBounded(parsed, MAX_STORAGE_WRITE_REQUEST_BYTES, 'Storage write request');
}

export function parseStorageWriteRequest(frame: string): StorageWriteRequest {
  if (typeof frame !== 'string' || Buffer.byteLength(frame, 'utf8') > MAX_STORAGE_WRITE_REQUEST_BYTES) {
    throw new RangeError('Storage write request exceeds the message limit.');
  }
  let value: unknown;
  try { value = JSON.parse(frame) as unknown; }
  catch { throw new TypeError('Storage write request is not valid JSON.'); }
  const parsed = storageWriteRequestSchema.parse(value);
  if (storagePayloadSha256(parsed.payload) !== parsed.payloadSha256) {
    throw new TypeError('Storage write payload hash does not match the payload.');
  }
  return parsed;
}

export function encodeStorageWriteResult(result: StorageWriteResult): string {
  const parsed = storageWriteResultSchema.parse(result);
  const jsonResult = encodeBounded(parsed.result, MAX_STORAGE_WRITE_RESULT_BYTES, 'Storage write result payload');
  const normalized = storageWriteResultSchema.parse({ ...parsed, result: JSON.parse(jsonResult) as unknown });
  canonicalJson(normalized.result);
  return encodeBounded(normalized, MAX_STORAGE_WRITE_RESULT_BYTES, 'Storage write result');
}

export function parseStorageWriteResult(frame: string): StorageWriteResult {
  if (typeof frame !== 'string' || Buffer.byteLength(frame, 'utf8') > MAX_STORAGE_WRITE_RESULT_BYTES) {
    throw new RangeError('Storage write result exceeds the message limit.');
  }
  let value: unknown;
  try { value = JSON.parse(frame) as unknown; }
  catch { throw new TypeError('Storage write result is not valid JSON.'); }
  const parsed = storageWriteResultSchema.parse(value);
  canonicalJson(parsed.result);
  return parsed;
}

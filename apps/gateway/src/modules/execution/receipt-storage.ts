import { createHash } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';

const RECEIPT_TEXT_COMPRESSION_THRESHOLD_BYTES = 4_096;
const MAX_RECEIPT_TEXT_BYTES = 1_048_576;
const RECEIPT_TEXT_KIND = 'compressed_execution_receipt_text';
type Row = Record<string, unknown>;

function compressText(value: string): unknown {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.byteLength <= RECEIPT_TEXT_COMPRESSION_THRESHOLD_BYTES || bytes.byteLength > MAX_RECEIPT_TEXT_BYTES) return value;
  const compressed = deflateSync(bytes);
  const envelope = {
    kind: RECEIPT_TEXT_KIND, version: 1, encoding: 'deflate-base64', byteLength: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'), data: compressed.toString('base64'),
  };
  return Buffer.byteLength(JSON.stringify(envelope), 'utf8') < bytes.byteLength * 0.9 ? envelope : value;
}

function inflateText(value: unknown): unknown {
  if (value === undefined || value === null || typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value) || (value as Row).kind !== RECEIPT_TEXT_KIND) {
    throw new Error('Stored Execution Receipt text is invalid.');
  }
  const envelope = value as Row;
  if (envelope.version !== 1 || envelope.encoding !== 'deflate-base64'
    || !Number.isSafeInteger(envelope.byteLength) || Number(envelope.byteLength) < 0
    || Number(envelope.byteLength) > MAX_RECEIPT_TEXT_BYTES
    || typeof envelope.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.sha256)
    || typeof envelope.data !== 'string' || envelope.data.length > MAX_RECEIPT_TEXT_BYTES * 2) {
    throw new Error('Compressed Execution Receipt text metadata is invalid.');
  }
  const compressed = Buffer.from(envelope.data, 'base64');
  if (compressed.toString('base64') !== envelope.data) throw new Error('Compressed Execution Receipt text encoding is invalid.');
  let bytes: Buffer;
  try { bytes = inflateSync(compressed, { maxOutputLength: MAX_RECEIPT_TEXT_BYTES }); }
  catch (error) { throw new Error('Compressed Execution Receipt text cannot be inflated.', { cause: error }); }
  if (bytes.byteLength !== envelope.byteLength || createHash('sha256').update(bytes).digest('hex') !== envelope.sha256) {
    throw new Error('Compressed Execution Receipt text digest does not match.');
  }
  return bytes.toString('utf8');
}

/** Store large execution output strings compactly while leaving JSON1-queried receipt fields intact. */
export function serializeStoredExecutionReceiptPayload(value: Record<string, unknown>): string {
  const result = value.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return JSON.stringify(value);
  const compactResult = { ...(result as Row) };
  for (const key of ['content', 'stdout', 'stderr']) {
    if (typeof compactResult[key] === 'string') compactResult[key] = compressText(compactResult[key] as string);
  }
  return JSON.stringify({ ...value, result: compactResult });
}

/** Read both legacy canonical payloads and the compact storage representation. */
export function parseStoredExecutionReceiptPayload(serialized: string): Record<string, unknown> {
  const value = JSON.parse(serialized) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Stored Execution Receipt payload is invalid.');
  const payload = value as Row;
  const result = payload.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return payload;
  const restoredResult = { ...(result as Row) };
  for (const key of ['content', 'stdout', 'stderr']) {
    if (Object.hasOwn(restoredResult, key)) restoredResult[key] = inflateText(restoredResult[key]);
  }
  return { ...payload, result: restoredResult };
}

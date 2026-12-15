import { describe, expect, it } from 'vitest';
import { parseStoredExecutionReceiptPayload, serializeStoredExecutionReceiptPayload } from '../src/modules/execution/receipt-storage.js';

describe('Execution Receipt storage encoding', () => {
  it('compresses large output text losslessly without changing JSON1 adoption fields', () => {
    const payload = {
      executionId: 'execution-1', outcome: 'succeeded', effectStatus: 'none',
      result: { content: 'read-output-'.repeat(5_000), bytesRead: 60_000, path: 'large.txt' },
    };
    const serialized = serializeStoredExecutionReceiptPayload(payload);
    const stored = JSON.parse(serialized) as { outcome: string; effectStatus: string; result: Record<string, unknown> };
    expect(stored.outcome).toBe('succeeded');
    expect(stored.effectStatus).toBe('none');
    expect(stored.result.path).toBe('large.txt');
    expect(stored.result.content).toMatchObject({ kind: 'compressed_execution_receipt_text', version: 1 });
    expect(Buffer.byteLength(serialized)).toBeLessThan(Buffer.byteLength(JSON.stringify(payload)) / 2);
    expect(parseStoredExecutionReceiptPayload(serialized)).toEqual(payload);
  });

  it('reads legacy JSON and rejects a corrupt compressed receipt field', () => {
    const legacy = { outcome: 'succeeded', result: { content: 'small output', path: 'small.txt' } };
    expect(parseStoredExecutionReceiptPayload(JSON.stringify(legacy))).toEqual(legacy);
    const serialized = serializeStoredExecutionReceiptPayload({ result: { stdout: 'x'.repeat(10_000) } });
    const stored = JSON.parse(serialized) as { result: { stdout: Record<string, unknown> } };
    stored.result.stdout.sha256 = '0'.repeat(64);
    expect(() => parseStoredExecutionReceiptPayload(JSON.stringify(stored))).toThrow(/digest does not match/i);
  });
});

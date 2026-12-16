import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { encodeNativeMessage, MAX_NATIVE_FRAME_BYTES, mutationPlanDigest, NativeProtocolError, parseEngineReady, parseNativeMessage, type NativeMessage } from '../src/worker/protocol.js';

const valid: NativeMessage = {
  type: 'execution.prepare', protocolVersion: 1,
  requestId: 'request-1', executionId: 'execution-1', workerIdentity: 'worker-1',
  botId: 'bot-1', runId: 'run-1', toolCallId: 'tool-call-1', purpose: 'tool_attempt',
  permissionProfileId: 'profile-1', permissionDigest: 'a'.repeat(64),
  sandboxProfileDigest: 'b'.repeat(64), payload: { tool: 'read' },
};
const authorization = {
  version: 1 as const, executionId: 'execution-1', requestId: 'authorization-1', workerIdentity: 'worker-1',
  requestDigest: 'c'.repeat(64), permissionDigest: 'a'.repeat(64), sandboxProfileDigest: 'b'.repeat(64),
  latestStartAt: 4_102_440_000_000, executionDeadlineAt: 4_102_444_800_000, status: 'consumed' as const,
  issuedAt: 1_790_000_000_000, consumedAt: 1_790_000_001_000,
};
const launch: NativeMessage = {
  ...valid, type: 'execution.launch', requestId: 'launch-request-1',
  payload: { authorization },
};

describe('Native execution protocol', () => {
  it('round-trips an architecture envelope as a bounded JSONL frame', () => {
    const frame = encodeNativeMessage(valid);
    expect(frame.toString('utf8').endsWith('\n')).toBe(true);
    expect(parseNativeMessage(frame.toString('utf8').trimEnd())).toEqual(valid);
  });

  it('accepts the same versioned fixture used by the Rust Engine crate', () => {
    const fixture = readFileSync(new URL('../native/protocol-fixtures/execution.prepare.json', import.meta.url), 'utf8');
    expect(parseNativeMessage(fixture)).toMatchObject(valid);
  });

  it('requires a consumed, identity-bound launch authorization', () => {
    const fixture = readFileSync(new URL('../native/protocol-fixtures/execution.launch.json', import.meta.url), 'utf8');
    expect(parseNativeMessage(fixture)).toMatchObject(launch);
    expect(parseNativeMessage(JSON.stringify(launch))).toEqual(launch);
    for (const invalid of [
      { ...launch, payload: {} },
      { ...launch, payload: { authorization: { ...authorization, status: 'issued' } } },
      { ...launch, payload: { authorization: { ...authorization, executionId: 'other-execution' } } },
      { ...launch, payload: { authorization: { ...authorization, workerIdentity: 'other-worker' } } },
      { ...launch, payload: { authorization: { ...authorization, sandboxProfileDigest: 'd'.repeat(64) } } },
      { ...launch, payload: { authorization: { ...authorization, latestStartAt: 1_400 } } },
      { ...launch, payload: { authorization: { ...authorization, executionDeadlineAt: 1_500 } } },
      { ...launch, payload: { authorization: {
        ...authorization,
        issuedAt: Date.now() - 3_000, consumedAt: Date.now() - 2_000,
        latestStartAt: Date.now() - 1_000, executionDeadlineAt: Date.now() + 10_000,
      } } },
    ]) {
      expect(() => parseNativeMessage(JSON.stringify(invalid))).toThrow('invalid_envelope');
    }
  });

  it('validates the Engine startup frame', () => {
    expect(parseEngineReady({ type: 'engine.ready', protocolVersion: 1 })).toEqual({ type: 'engine.ready', protocolVersion: 1 });
    expect(parseEngineReady({ type: 'engine.ready', protocolVersion: 2 })).toBeUndefined();
  });

  it('validates the single-file mutation plan, durable ACK, and applied receipt envelopes', () => {
    const planned: NativeMessage = { ...valid, type: 'execution.mutation_planned', payload: {
      tool: 'write', relativePath: 'notes.txt', targetIdentityDigest: 'c'.repeat(64),
      beforeContentDigest: 'absent', beforeMetadataDigest: null, afterContentDigest: 'd'.repeat(64),
      afterMetadataDigest: 'e'.repeat(64), protocolVersion: 1,
    } };
    const ack: NativeMessage = { ...valid, type: 'execution.mutation_ack', payload: { planDigest: 'f'.repeat(64) } };
    const applied: NativeMessage = { ...valid, type: 'execution.mutation_applied', payload: {
      planDigest: 'f'.repeat(64), receipt: { appliedMarker: true },
    } };
    expect(parseNativeMessage(encodeNativeMessage(planned))).toEqual(planned);
    expect(parseNativeMessage(encodeNativeMessage(ack))).toEqual(ack);
    expect(parseNativeMessage(encodeNativeMessage(applied))).toEqual(applied);
    for (const invalid of [
      { ...planned, payload: { ...planned.payload, relativePath: '../outside' } },
      { ...planned, payload: { ...planned.payload, beforeContentDigest: 'not-a-digest' } },
      { ...ack, payload: { planDigest: 'bad' } },
      { ...applied, payload: { planDigest: 'f'.repeat(64) } },
    ]) expect(() => encodeNativeMessage(invalid as NativeMessage)).toThrow('invalid_envelope');
  });

  it('shares Mutation Plan digest fixtures with the Rust Engine', () => {
    const planned = parseNativeMessage(readFileSync(new URL('../native/protocol-fixtures/execution.mutation_planned.json', import.meta.url), 'utf8'));
    const ack = parseNativeMessage(readFileSync(new URL('../native/protocol-fixtures/execution.mutation_ack.json', import.meta.url), 'utf8'));
    const applied = parseNativeMessage(readFileSync(new URL('../native/protocol-fixtures/execution.mutation_applied.json', import.meta.url), 'utf8'));
    expect(ack.type).toBe('execution.mutation_ack');
    expect(ack.payload.planDigest).toBe(mutationPlanDigest(planned));
    expect(applied).toMatchObject({ type: 'execution.mutation_applied', payload: { planDigest: ack.payload.planDigest } });
  });

  it('rejects unknown versions, identities, digest values, and extra fields', () => {
    expect(() => parseNativeMessage(JSON.stringify({ ...valid, protocolVersion: 2 }))).toThrow(NativeProtocolError);
    expect(() => parseNativeMessage(JSON.stringify({ ...valid, workerIdentity: '' }))).toThrow('invalid_envelope');
    expect(() => parseNativeMessage(JSON.stringify({ ...valid, permissionDigest: 'bad' }))).toThrow('invalid_envelope');
    expect(() => parseNativeMessage(JSON.stringify({ ...valid, secret: 'must not pass' }))).toThrow('invalid_envelope');
  });

  it('rejects malformed JSON and frames beyond the byte limit', () => {
    expect(() => parseNativeMessage('{')).toThrow('invalid_json');
    expect(() => parseNativeMessage('x'.repeat(MAX_NATIVE_FRAME_BYTES + 1))).toThrow('frame_too_large');
  });
});

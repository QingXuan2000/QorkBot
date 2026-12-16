import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { StorageWriteCommandQueue } from '../src/modules/store/storage-write-command-queue.js';
import { persistMutationPlanAndAcknowledge } from '../src/modules/execution/mutation-acknowledger.js';
import { mutationPlanDigest, parseNativeMessage } from '../src/worker/protocol.js';

const fixture = (name: string) => new URL(`../native/protocol-fixtures/${name}.json`, import.meta.url);
const parseFixture = (name: string) => parseNativeMessage(readFileSync(fixture(name), 'utf8'));

function launchAndResponse() {
  const launch = parseFixture('execution.launch');
  const plan = parseFixture('execution.mutation_planned');
  const launchResponse = parseNativeMessage(JSON.stringify({ ...launch, type: 'execution.launch_consumed', payload: { response: plan } }));
  return { launch, plan, launchResponse };
}

function appliedFor(plan: ReturnType<typeof parseFixture>, requestId: string) {
  const ack = parseFixture('execution.mutation_ack');
  const payload = plan.payload;
  const receipt = {
    version: 1,
    executionId: plan.executionId,
    requestId: plan.requestId,
    tool: payload.tool,
    relativePath: payload.relativePath,
    targetIdentityDigest: payload.targetIdentityDigest,
    beforeContentDigest: payload.beforeContentDigest,
    beforeMetadataDigest: payload.beforeMetadataDigest,
    afterContentDigest: payload.afterContentDigest,
    afterMetadataDigest: payload.afterMetadataDigest,
    appliedMarker: true,
    createdAt: 123,
  };
  return parseNativeMessage(JSON.stringify({ ...ack, requestId, type: 'execution.mutation_applied', payload: {
    planDigest: mutationPlanDigest(plan), receipt,
  } }));
}

describe('Gateway Mutation Plan Writer ACK ordering', () => {
  it('commits an exact immutable Plan before asking Worker to apply it', async () => {
    const { launch, plan, launchResponse } = launchAndResponse();
    const events: string[] = [];
    const writer = { submitCommand: vi.fn(async (_command: string, value: Record<string, unknown>) => {
      events.push('writer.commit');
      expect(value.requestId).toBe(plan.requestId);
      expect(value.toolCallId).toBe(plan.toolCallId);
      return { result: { planDigest: mutationPlanDigest(plan), acknowledgedAt: 99, replayed: false } };
    }) } as unknown as StorageWriteCommandQueue;
    const worker = { request: vi.fn(async (ack) => {
      events.push('worker.ack');
      expect(ack.type).toBe('execution.mutation_ack');
      expect(ack.payload.planDigest).toBe(mutationPlanDigest(plan));
      return appliedFor(plan, ack.requestId);
    }) };
    const result = await persistMutationPlanAndAcknowledge({ launch, launchResponse, writer, worker,
      now: 99, requestId: () => 'gateway-mutation-ack-1' });
    expect(events).toEqual(['writer.commit', 'worker.ack']);
    expect(result).toMatchObject({ replayed: false, applied: { type: 'execution.mutation_applied' } });
  });

  it('does not send ACK when Writer returns a different durable digest', async () => {
    const { launch, launchResponse } = launchAndResponse();
    const worker = { request: vi.fn() };
    const writer = { submitCommand: async () => ({ result: {
      planDigest: 'f'.repeat(64), acknowledgedAt: 99, replayed: false,
    } }) } as unknown as StorageWriteCommandQueue;
    await expect(persistMutationPlanAndAcknowledge({ launch, launchResponse, writer, worker,
      requestId: () => 'gateway-mutation-ack-2' })).rejects.toThrow('mutation_plan_writer_ack_invalid');
    expect(worker.request).not.toHaveBeenCalled();
  });

  it('rejects an Applied response whose target receipt does not match the durable Plan', async () => {
    const { launch, plan, launchResponse } = launchAndResponse();
    const writer = { submitCommand: async () => ({ result: {
      planDigest: mutationPlanDigest(plan), acknowledgedAt: 99, replayed: false,
    } }) } as unknown as StorageWriteCommandQueue;
    const worker = { request: vi.fn(async (ack) => {
      const applied = appliedFor(plan, ack.requestId);
      applied.payload.receipt = { ...(applied.payload.receipt as Record<string, unknown>), targetIdentityDigest: 'f'.repeat(64) };
      return applied;
    }) };
    await expect(persistMutationPlanAndAcknowledge({ launch, launchResponse, writer, worker,
      requestId: () => 'gateway-mutation-ack-3' })).rejects.toThrow('mutation_receipt_invalid');
  });
});

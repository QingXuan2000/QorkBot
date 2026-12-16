import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseNativeMessage } from '../src/worker/protocol.js';
import { verifyMutationAppliedReceipt } from '../src/supervisor/mutation-receipt.js';

const planFixture = new URL('../native/protocol-fixtures/execution.mutation_planned.json', import.meta.url);
const ackFixture = new URL('../native/protocol-fixtures/execution.mutation_ack.json', import.meta.url);

function makeMessages(receiptOverrides: Record<string, unknown> = {}, planDigest?: string) {
  const plan = parseNativeMessage(readFileSync(planFixture, 'utf8'));
  const ack = parseNativeMessage(readFileSync(ackFixture, 'utf8'));
  const receipt = {
    version: 1,
    executionId: plan.executionId,
    requestId: plan.requestId,
    tool: plan.payload.tool,
    relativePath: plan.payload.relativePath,
    targetIdentityDigest: plan.payload.targetIdentityDigest,
    beforeContentDigest: plan.payload.beforeContentDigest,
    beforeMetadataDigest: plan.payload.beforeMetadataDigest,
    afterContentDigest: plan.payload.afterContentDigest,
    afterMetadataDigest: plan.payload.afterMetadataDigest,
    appliedMarker: true,
    createdAt: 1,
    ...receiptOverrides,
  };
  const applied = parseNativeMessage(JSON.stringify({ ...ack, type: 'execution.mutation_applied', payload: {
    planDigest: planDigest ?? ack.payload.planDigest, receipt,
  } }));
  return { plan, applied };
}

describe('Supervisor Mutation Receipt binding', () => {
  it('accepts a Receipt whose before and after state matches the pending Plan', () => {
    const { plan, applied } = makeMessages();
    expect(verifyMutationAppliedReceipt(plan, applied)).toMatchObject({
      executionId: plan.executionId,
      requestId: plan.requestId,
      relativePath: plan.payload.relativePath,
      appliedMarker: true,
    });
  });

  it.each([
    ['wrong execution', { executionId: 'other-execution' }],
    ['wrong request', { requestId: 'other-request' }],
    ['wrong target identity', { targetIdentityDigest: 'f'.repeat(64) }],
    ['wrong after digest', { afterContentDigest: 'e'.repeat(64) }],
    ['missing applied marker', { appliedMarker: false }],
    ['unknown receipt field', { extra: true }],
  ])('rejects %s', (_label, overrides) => {
    const { plan, applied } = makeMessages(overrides);
    expect(() => verifyMutationAppliedReceipt(plan, applied)).toThrow('mutation_receipt_invalid');
  });

  it('rejects an Applied frame bound to a different Plan digest', () => {
    const { plan, applied } = makeMessages({}, 'f'.repeat(64));
    expect(() => verifyMutationAppliedReceipt(plan, applied)).toThrow('mutation_receipt_plan_mismatch');
  });
});

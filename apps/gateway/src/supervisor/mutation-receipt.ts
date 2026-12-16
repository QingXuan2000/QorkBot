import type { NativeMessage } from '../worker/protocol.js';
import { mutationPlanDigest } from '../worker/protocol.js';

export interface MutationReceipt {
  version: 1;
  executionId: string;
  requestId: string;
  tool: 'write' | 'edit';
  relativePath: string;
  targetIdentityDigest: string;
  beforeContentDigest: string;
  beforeMetadataDigest: string | null;
  afterContentDigest: string;
  afterMetadataDigest: string | null;
  appliedMarker: true;
  createdAt: number;
}

const receiptKeys = [
  'version', 'executionId', 'requestId', 'tool', 'relativePath', 'targetIdentityDigest',
  'beforeContentDigest', 'beforeMetadataDigest', 'afterContentDigest', 'afterMetadataDigest',
  'appliedMarker', 'createdAt',
].sort();
const sha256 = /^[a-f0-9]{64}$/i;

/** Validates the Engine receipt against the exact Plan held by this Supervisor session. */
export function verifyMutationAppliedReceipt(plan: NativeMessage, applied: NativeMessage): MutationReceipt {
  if (plan.type !== 'execution.mutation_planned' || applied.type !== 'execution.mutation_applied'
    || applied.payload.planDigest !== mutationPlanDigest(plan)) throw new Error('mutation_receipt_plan_mismatch');
  const value = applied.payload.receipt;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('mutation_receipt_invalid');
  const receipt = value as Record<string, unknown>;
  if (Object.keys(receipt).sort().join('\0') !== receiptKeys.join('\0')
    || receipt.version !== 1 || receipt.executionId !== plan.executionId || receipt.requestId !== plan.requestId
    || receipt.tool !== plan.payload.tool || receipt.relativePath !== plan.payload.relativePath
    || receipt.targetIdentityDigest !== plan.payload.targetIdentityDigest
    || receipt.beforeContentDigest !== plan.payload.beforeContentDigest
    || receipt.beforeMetadataDigest !== plan.payload.beforeMetadataDigest
    || receipt.afterContentDigest !== plan.payload.afterContentDigest
    || receipt.afterMetadataDigest !== plan.payload.afterMetadataDigest
    || receipt.appliedMarker !== true || !Number.isSafeInteger(receipt.createdAt) || Number(receipt.createdAt) < 0
    || typeof receipt.targetIdentityDigest !== 'string' || !sha256.test(receipt.targetIdentityDigest)
    || typeof receipt.afterContentDigest !== 'string' || !sha256.test(receipt.afterContentDigest)
    || (receipt.beforeContentDigest !== 'absent' && (typeof receipt.beforeContentDigest !== 'string' || !sha256.test(receipt.beforeContentDigest)))
    || (receipt.beforeMetadataDigest !== null && (typeof receipt.beforeMetadataDigest !== 'string' || !sha256.test(receipt.beforeMetadataDigest)))
    || (receipt.afterMetadataDigest !== null && (typeof receipt.afterMetadataDigest !== 'string' || !sha256.test(receipt.afterMetadataDigest)))) {
    throw new Error('mutation_receipt_invalid');
  }
  return receipt as unknown as MutationReceipt;
}

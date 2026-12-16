import { randomUUID } from 'node:crypto';
import type { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import { launchMutationPlan, mutationPlanDigest, type NativeMessage } from '../../worker/protocol.js';
import { verifyMutationAppliedReceipt } from '../../supervisor/mutation-receipt.js';

export interface MutationWorkerRequest {
  request(message: NativeMessage): Promise<NativeMessage>;
}

/** Commits the Engine Plan through the production Writer before forwarding its ACK to Worker. */
export async function persistMutationPlanAndAcknowledge(input: {
  launch: NativeMessage;
  launchResponse: NativeMessage;
  writer: StorageWriteCommandQueue;
  worker: MutationWorkerRequest;
  now?: number;
  requestId?: () => string;
}): Promise<{ plan: NativeMessage; applied: NativeMessage; replayed: boolean }> {
  const plan = launchMutationPlan(input.launch, input.launchResponse);
  if (!plan) throw new Error('mutation_plan_missing');
  const planDigest = mutationPlanDigest(plan);
  const planResult = await input.writer.submitCommand('execution.mutation.plan.persist', {
    executionId: plan.executionId,
    requestId: plan.requestId,
    toolCallId: plan.toolCallId,
    tool: plan.payload.tool,
    relativePath: plan.payload.relativePath,
    targetIdentityDigest: plan.payload.targetIdentityDigest,
    beforeContentDigest: plan.payload.beforeContentDigest,
    beforeMetadataDigest: plan.payload.beforeMetadataDigest,
    afterContentDigest: plan.payload.afterContentDigest,
    afterMetadataDigest: plan.payload.afterMetadataDigest,
    protocolVersion: plan.payload.protocolVersion,
    now: input.now ?? Date.now(),
  });
  const persisted = planResult.result;
  if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted)
    || (persisted as Record<string, unknown>).planDigest !== planDigest
    || !Number.isSafeInteger((persisted as Record<string, unknown>).acknowledgedAt)
    || typeof (persisted as Record<string, unknown>).replayed !== 'boolean') {
    throw new Error('mutation_plan_writer_ack_invalid');
  }
  const ack: NativeMessage = {
    ...input.launch,
    requestId: (input.requestId ?? randomUUID)(),
    type: 'execution.mutation_ack',
    payload: { planDigest },
  };
  const applied = await input.worker.request(ack);
  verifyMutationAppliedReceipt(plan, applied);
  if (applied.requestId !== ack.requestId || applied.executionId !== ack.executionId
    || applied.workerIdentity !== ack.workerIdentity || applied.botId !== ack.botId
    || applied.runId !== ack.runId || applied.toolCallId !== ack.toolCallId
    || applied.purpose !== ack.purpose || applied.permissionProfileId !== ack.permissionProfileId
    || applied.permissionDigest !== ack.permissionDigest || applied.sandboxProfileDigest !== ack.sandboxProfileDigest) {
    throw new Error('mutation_applied_identity_mismatch');
  }
  return { plan, applied, replayed: (persisted as Record<string, unknown>).replayed as boolean };
}

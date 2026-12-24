import { GatewayRequestError } from '@qorkbot/sdk';

const settledReplyFailureCodes = new Set(['completion_failed', 'context_limit_exceeded']);
const pendingReplyOutcomeCodes = new Set(['approval_wait_timeout', 'reply_snapshot_unavailable']);

export function isSettledReplyFailure(error: unknown): boolean {
  return error instanceof GatewayRequestError && settledReplyFailureCodes.has(error.code);
}

export function isPendingReplyOutcome(error: unknown): boolean {
  return error instanceof GatewayRequestError && pendingReplyOutcomeCodes.has(error.code);
}

export function isDefinitiveSendFailure(error: unknown): boolean {
  if (!(error instanceof GatewayRequestError)) return false;
  if (isSettledReplyFailure(error) || isPendingReplyOutcome(error)) return false;
  return error.status >= 400 && error.status < 500 && error.status !== 408;
}

export function shouldRestoreDraft(error: unknown): boolean {
  return isDefinitiveSendFailure(error)
    || error instanceof GatewayRequestError && error.code === 'context_limit_exceeded';
}

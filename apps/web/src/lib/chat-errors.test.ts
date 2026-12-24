import { describe, expect, it } from 'vitest';
import { GatewayRequestError } from '@qorkbot/sdk';
import {
  isDefinitiveSendFailure,
  isPendingReplyOutcome,
  isSettledReplyFailure,
  shouldRestoreDraft,
} from './chat-errors';

describe('chat error classification', () => {
  it('separates admitted AI failures from rejected sends', () => {
    const completion = new GatewayRequestError(502, 'completion_failed');
    const context = new GatewayRequestError(400, 'context_limit_exceeded');
    const unauthorized = new GatewayRequestError(401, 'unauthorized');

    expect(isSettledReplyFailure(completion)).toBe(true);
    expect(isSettledReplyFailure(context)).toBe(true);
    expect(isDefinitiveSendFailure(completion)).toBe(false);
    expect(isDefinitiveSendFailure(context)).toBe(false);
    expect(isDefinitiveSendFailure(unauthorized)).toBe(true);
  });

  it('keeps approval waits and recoverable snapshots as pending outcomes', () => {
    const approval = new GatewayRequestError(409, 'approval_wait_timeout');
    const snapshot = new GatewayRequestError(409, 'reply_snapshot_unavailable');

    expect(isPendingReplyOutcome(approval)).toBe(true);
    expect(isPendingReplyOutcome(snapshot)).toBe(true);
    expect(isDefinitiveSendFailure(approval)).toBe(false);
    expect(isDefinitiveSendFailure(snapshot)).toBe(false);
  });

  it('restores drafts only when retrying cannot duplicate an admitted reply', () => {
    expect(shouldRestoreDraft(new GatewayRequestError(400, 'context_limit_exceeded'))).toBe(true);
    expect(shouldRestoreDraft(new GatewayRequestError(401, 'unauthorized'))).toBe(true);
    expect(shouldRestoreDraft(new GatewayRequestError(502, 'completion_failed'))).toBe(false);
    expect(shouldRestoreDraft(new GatewayRequestError(409, 'approval_wait_timeout'))).toBe(false);
  });
});

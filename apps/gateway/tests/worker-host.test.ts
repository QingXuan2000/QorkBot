import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { WorkerHost } from '../src/worker/host.js';
import { mutationPlanDigest, type NativeMessage } from '../src/worker/protocol.js';
import { canonicalJson, supervisorEvidenceSigningBytes } from '../src/supervisor/evidence.js';

const supervisorKeys = generateKeyPairSync('ed25519');
const supervisorPublicKey = supervisorKeys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

const message: NativeMessage = {
  type: 'execution.prepare', protocolVersion: 1,
  requestId: 'request-1', executionId: 'execution-1', workerIdentity: 'worker-1',
  botId: 'bot-1', runId: 'run-1', toolCallId: 'tool-call-1', purpose: 'tool_attempt',
  permissionProfileId: 'profile-1', permissionDigest: 'a'.repeat(64),
  sandboxProfileDigest: 'b'.repeat(64), payload: { tool: 'read', resourceGroupKey: 'resource-group-1', supervisorPublicKey },
};

function closureEvidence(request: NativeMessage, evidenceType: 'launch_gate_closed' | 'resource_group_closed' | 'process_stopped', payload: Record<string, unknown>) {
  const createdAt = 1_800_000_000_000;
  const fullPayload = { executionId: request.executionId, workerIdentity: request.workerIdentity, resourceGroupKey: 'resource-group-1', ...payload };
  return {
    version: 1 as const,
    executionId: request.executionId,
    evidenceType,
    createdAt,
    payload: fullPayload,
    signature: sign(null, supervisorEvidenceSigningBytes(request.executionId, evidenceType, createdAt, fullPayload), supervisorKeys.privateKey).toString('base64'),
  };
}


function signedReceiptResponse(request: NativeMessage) {
  const unsigned = { version: 1, executionId: request.executionId, requestId: request.requestId,
    anchorDigest: 'a'.repeat(64), profileDigest: 'b'.repeat(64), outcome: 'succeeded', effectStatus: 'none',
    resultDigest: 'c'.repeat(64), evidenceReferences: ['evidence-one', 'evidence-two'], createdAt: 1_800_000_000_001 };
  return { ...request, type: 'execution.commit_ack' as const, payload: {
    receipt: { ...unsigned, signature: sign(null, Buffer.from(canonicalJson(unsigned)), supervisorKeys.privateKey).toString('base64') },
  } };
}

function signedClosureResponse(request: NativeMessage, systemdUnitInactive: boolean, includeProcessStopped = true) {
  return {
    ...request,
    type: 'execution.stop_evidence' as const,
    payload: { evidence: [
      closureEvidence(request, 'launch_gate_closed', { authorizationInvalidated: true, noPendingLaunchActions: true }),
      closureEvidence(request, 'resource_group_closed', { resourcesClosed: true, systemdUnitInactive, processStopped: true }),
      ...(includeProcessStopped ? [closureEvidence(request, 'process_stopped', { processStopped: true })] : []),
    ] },
  };
}

describe('Native Worker Host', () => {
  it('fails closed until an execution backend is configured', async () => {
    await expect(new WorkerHost('worker-1').dispatch(message)).resolves.toMatchObject({
      type: 'execution.error', requestId: 'request-1', executionId: 'execution-1',
      payload: { code: 'native_backend_unavailable' },
    });
  });

  it('rejects dispatches addressed to another Worker identity', async () => {
    await expect(new WorkerHost('worker-2').dispatch(message)).rejects.toThrow('Worker identity mismatch');
  });

  it('reserves one Execution and rejects another until closure evidence is complete', async () => {
    const calls: string[] = [];
    const host = new WorkerHost('worker-1', {
      async dispatch(request) {
        calls.push(request.type + ':' + request.executionId);
        return request.type === 'execution.prepare'
          ? { ...request, type: 'execution.prepared' }
          : request.type === 'execution.stop'
            ? { ...request, type: 'execution.stop_evidence', payload: { launchAuthorizationInvalidated: true, noPendingLaunchActions: true, systemdUnitInactive: false } }
            : { ...request, type: 'execution.launch_consumed' };
      },
    });
    await expect(host.dispatch(message)).resolves.toMatchObject({ type: 'execution.prepared' });

    const otherExecution = { ...message, requestId: 'request-other', executionId: 'execution-2' };
    await expect(host.dispatch(otherExecution)).resolves.toMatchObject({
      type: 'execution.error', payload: { code: 'worker_execution_busy' },
    });
    const wrongIdentity = { ...message, type: 'execution.launch' as const, requestId: 'request-wrong-binding', runId: 'run-2' };
    await expect(host.dispatch(wrongIdentity)).resolves.toMatchObject({
      type: 'execution.error', payload: { code: 'worker_execution_identity_mismatch' },
    });

    const stop = { ...message, type: 'execution.stop' as const, requestId: 'request-stop' };
    await expect(host.dispatch(stop)).resolves.toMatchObject({
      type: 'execution.error', payload: { code: 'resource_stop_unverified' },
    });
    const nextExecution = { ...message, requestId: 'request-still-busy', executionId: 'execution-3' };
    await expect(host.dispatch(nextExecution)).resolves.toMatchObject({
      type: 'execution.error', payload: { code: 'worker_execution_busy' },
    });
    expect(calls).toEqual(['execution.prepare:execution-1', 'execution.stop:execution-1']);
  });

  it('releases the execution slot only after closure evidence and receipt acknowledgement', async () => {
    const calls: string[] = [];
    const host = new WorkerHost('worker-1', {
      async dispatch(request) {
        calls.push(request.type + ':' + request.executionId);
        if (request.type === 'execution.prepare') return { ...request, type: 'execution.prepared' };
        if (request.type === 'execution.stop' && request.requestId === 'request-stop-missing-process') return signedClosureResponse(request, true, false);
        if (request.type === 'execution.stop') return signedClosureResponse(request, true);
        if (request.type === 'execution.receipt_available') return signedReceiptResponse(request);
        return { ...request, type: 'execution.launch_consumed' };
      },
    });

    await expect(host.dispatch(message)).resolves.toMatchObject({ type: 'execution.prepared' });
    const launch = { ...message, type: 'execution.launch' as const, requestId: 'request-launch' };
    await expect(host.dispatch(launch)).resolves.toMatchObject({ type: 'execution.launch_consumed' });
    await expect(host.dispatch({ ...launch, requestId: 'request-launch-replay' })).resolves.toMatchObject({
      type: 'execution.error', payload: { code: 'launch_authorization_already_used' },
    });
    await expect(host.dispatch(message)).resolves.toMatchObject({
      type: 'execution.error', payload: { code: 'duplicate_request' },
    });
    const stop = { ...message, type: 'execution.stop' as const, requestId: 'request-stop' };
    await expect(host.dispatch(stop)).resolves.toMatchObject({ type: 'execution.stop_evidence' });
    const nextExecution = { ...message, requestId: 'request-next', executionId: 'execution-2' };
    await expect(host.dispatch(nextExecution)).resolves.toMatchObject({ type: 'execution.error', payload: { code: 'worker_execution_busy' } });
    await expect(host.dispatch({ ...message, type: 'execution.receipt_available', requestId: 'request-receipt' })).resolves.toMatchObject({ type: 'execution.commit_ack' });
    await expect(host.dispatch(nextExecution)).resolves.toMatchObject({ type: 'execution.prepared' });
    expect(calls).toEqual(['execution.prepare:execution-1', 'execution.launch:execution-1', 'execution.stop:execution-1', 'execution.receipt_available:execution-1', 'execution.prepare:execution-2']);
  });

  it('requires a mutation plan response before forwarding a durable mutation ACK', async () => {
    const calls: string[] = [];
    const host = new WorkerHost('worker-1', {
      async dispatch(request) {
        calls.push(request.type);
        if (request.type === 'execution.prepare') return { ...request, type: 'execution.prepared' };
        if (request.type === 'execution.launch') return { ...request, type: 'execution.mutation_planned', payload: {
          tool: 'write', relativePath: 'notes.txt', targetIdentityDigest: 'c'.repeat(64),
          beforeContentDigest: 'd'.repeat(64), beforeMetadataDigest: 'e'.repeat(64),
          afterContentDigest: 'f'.repeat(64), afterMetadataDigest: 'e'.repeat(64), protocolVersion: 1,
        } };
        if (request.type === 'execution.mutation_ack') return { ...request, type: 'execution.mutation_applied', payload: {
          planDigest: request.payload.planDigest, receipt: { appliedMarker: true },
        } };
        return { ...request, type: 'execution.launch_consumed' };
      },
    });
    await expect(host.dispatch(message)).resolves.toMatchObject({ type: 'execution.prepared' });
    await expect(host.dispatch({ ...message, type: 'execution.mutation_ack', requestId: 'ack-before-plan', payload: { planDigest: 'a'.repeat(64) } }))
      .resolves.toMatchObject({ type: 'execution.error', payload: { code: 'mutation_ack_without_plan' } });
    const launch = { ...message, type: 'execution.launch' as const, requestId: 'mutation-launch', payload: {
      ...message.payload, authorization: { version: 1 },
    } };
    const planned = await host.dispatch(launch);
    expect(planned.type).toBe('execution.mutation_planned');
    await expect(host.dispatch({ ...message, type: 'execution.mutation_ack', requestId: 'mutation-ack-wrong', payload: { planDigest: 'f'.repeat(64) } }))
      .resolves.toMatchObject({ type: 'execution.error', payload: { code: 'mutation_ack_without_plan' } });
    const planDigest = mutationPlanDigest(planned);
    await expect(host.dispatch({ ...message, type: 'execution.mutation_ack', requestId: 'mutation-ack', payload: { planDigest } }))
      .resolves.toMatchObject({ type: 'execution.mutation_applied', payload: { planDigest, receipt: { appliedMarker: true } } });
    expect(calls).toEqual(['execution.prepare', 'execution.launch', 'execution.mutation_ack']);
  });

  it('drains in-flight execution work before shutdown proceeds', async () => {
    let finish!: (response: NativeMessage) => void;
    const pending = new Promise<NativeMessage>((resolve) => { finish = resolve; });
    const host = new WorkerHost('worker-1', { async dispatch() { return pending; } });
    const preparing = host.dispatch(message);
    let drained = false;
    const draining = host.drain().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);

    finish({ ...message, type: 'execution.prepared' });
    await expect(preparing).resolves.toMatchObject({ type: 'execution.prepared' });
    await draining;
    expect(drained).toBe(true);
  });

  it('serializes overlapping preparation requests', async () => {
    let preparations = 0;
    const host = new WorkerHost('worker-1', {
      async dispatch(request) {
        if (request.type === 'execution.prepare') {
          preparations++;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return { ...request, type: 'execution.prepared' };
        }
        return { ...request, type: 'execution.launch_consumed' };
      },
    });
    const otherExecution = { ...message, requestId: 'request-other', executionId: 'execution-2' };
    const [first, second] = await Promise.all([host.dispatch(message), host.dispatch(otherExecution)]);
    expect(first.type).toBe('execution.prepared');
    expect(second).toMatchObject({ type: 'execution.error', payload: { code: 'worker_execution_busy' } });
    expect(preparations).toBe(1);
  });

  it('does not release the Worker slot for unsigned boolean closure claims', async () => {
    const host = new WorkerHost('worker-1', {
      async dispatch(request) {
        if (request.type === 'execution.prepare') return { ...request, type: 'execution.prepared' };
        if (request.type === 'execution.stop' && request.requestId === 'request-stop-unsigned') {
          return { ...request, type: 'execution.stop_evidence', payload: {
            launchAuthorizationInvalidated: true, noPendingLaunchActions: true, systemdUnitInactive: true,
          } };
        }
        if (request.type === 'execution.stop' && request.requestId === 'request-stop-cross-execution') {
          const otherExecution = { ...request, executionId: 'other-execution' };
          return { ...request, type: 'execution.stop_evidence', payload: { evidence: [
            closureEvidence(otherExecution, 'launch_gate_closed', { authorizationInvalidated: true, noPendingLaunchActions: true }),
            closureEvidence(otherExecution, 'resource_group_closed', { resourcesClosed: true, systemdUnitInactive: true, processStopped: true }),
          ] } };
        }
        if (request.type === 'execution.stop' && request.requestId === 'request-stop-missing-process') return signedClosureResponse(request, true, false);
        if (request.type === 'execution.stop') return signedClosureResponse(request, true);
        if (request.type === 'execution.receipt_available') return signedReceiptResponse(request);
        return { ...request, type: 'execution.launch_consumed' };
      },
    });
    await expect(host.dispatch(message)).resolves.toMatchObject({ type: 'execution.prepared' });
    await expect(host.dispatch({ ...message, type: 'execution.stop', requestId: 'request-stop-unsigned' })).resolves.toMatchObject({
      type: 'execution.error', payload: { code: 'resource_stop_unverified' },
    });
    await expect(host.dispatch({ ...message, type: 'execution.stop', requestId: 'request-stop-cross-execution' })).resolves.toMatchObject({
      type: 'execution.error', payload: { code: 'resource_stop_unverified' },
    });
    await host.dispatch({ ...message, type: 'execution.launch', requestId: 'request-launch-for-close' });
    await expect(host.dispatch({ ...message, type: 'execution.stop', requestId: 'request-stop-missing-process' })).resolves.toMatchObject({
      type: 'execution.error', payload: { code: 'resource_stop_unverified' },
    });
    await expect(host.dispatch({ ...message, type: 'execution.stop', requestId: 'request-stop-signed' })).resolves.toMatchObject({
      type: 'execution.stop_evidence',
    });
    await expect(host.dispatch({ ...message, type: 'execution.receipt_available', requestId: 'request-receipt-signed' })).resolves.toMatchObject({
      type: 'execution.commit_ack',
    });
  });

  it('keeps bounded cleanup replay protection after the ordinary request window fills', async () => {
    let forwarded = 0;
    const host = new WorkerHost('worker-1', {
      async dispatch(request) {
        forwarded++;
        if (request.type === 'execution.prepare') return { ...request, type: 'execution.prepared' };
        if (request.type === 'execution.revoke') return { ...request, type: 'execution.revoke_ack' };
        return { ...request, type: 'execution.launch_consumed' };
      },
    });
    await host.dispatch(message);

    for (let index = 0; index < 4095; index++) {
      await host.dispatch({ ...message, type: 'execution.revoke', requestId: `revoke-fill-${index}` });
    }
    const cleanupRequests = Array.from({ length: 32 }, (_, index) => ({
      ...message, type: 'execution.revoke' as const, requestId: `revoke-${index}`,
    }));
    for (const request of cleanupRequests) {
      await expect(host.dispatch(request)).resolves.toMatchObject({ type: 'execution.revoke_ack' });
    }

    await expect(host.dispatch({ ...message, type: 'execution.revoke', requestId: 'revoke-overflow' })).resolves.toMatchObject({
      type: 'execution.error', payload: { code: 'cleanup_request_window_exhausted' },
    });
    await expect(host.dispatch(cleanupRequests[0]!)).resolves.toMatchObject({
      type: 'execution.error', payload: { code: 'duplicate_request' },
    });
    expect(forwarded).toBe(4128);
  });
});

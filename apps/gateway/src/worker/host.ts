import { launchMutationPlan, mutationPlanDigest, type NativeMessage } from './protocol.js';
import { parseSupervisorPublicKey, verifySignedSupervisorEvidence, verifySignedSupervisorReceipt, type SignedSupervisorEvidence } from '../supervisor/evidence.js';

export interface WorkerExecutionBackend {
  dispatch(message: NativeMessage): Promise<NativeMessage>;
}

type ExecutionBinding = Pick<NativeMessage,
  'executionId' | 'workerIdentity' | 'botId' | 'runId' | 'toolCallId' | 'purpose'
  | 'permissionProfileId' | 'permissionDigest' | 'sandboxProfileDigest'>;

const expectedResponse: Readonly<Record<string, string>> = {
  'execution.prepare': 'execution.prepared',
  'execution.launch': 'execution.launch_consumed',
  'execution.revoke': 'execution.revoke_ack',
  'execution.stop': 'execution.stop_evidence',
  'execution.mutation_planned': 'execution.mutation_ack',
  'execution.mutation_ack': 'execution.mutation_applied',
  'execution.receipt_available': 'execution.commit_ack',
};
const MAX_REQUEST_IDS_PER_EXECUTION = 4096;
const MAX_OVERFLOW_CLEANUP_REQUEST_IDS = 32;

export class WorkerHost {
  #activeExecution?: ExecutionBinding;
  #activeSupervisorPublicKey?: string;
  #activeResourceGroupKey?: string;
  #launchAttempted = false;
  #mutationPlanDigest?: string;
  #closureVerified = false;
  #seenRequestIds = new Set<string>();
  #overflowCleanupRequestIds = new Set<string>();
  #serial: Promise<void> = Promise.resolve();

  constructor(
    readonly workerIdentity: string,
    private readonly backend?: WorkerExecutionBackend,
  ) {
    if (!workerIdentity.trim() || workerIdentity.length > 256) throw new TypeError('Worker identity is invalid.');
  }

  async drain(): Promise<void> {
    await this.#serial;
  }

  async dispatch(message: NativeMessage): Promise<NativeMessage> {
    if (message.workerIdentity !== this.workerIdentity) throw new Error('Worker identity mismatch.');
    const previous = this.#serial;
    let release!: () => void;
    this.#serial = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await this.#dispatchExclusive(message);
    } finally {
      release();
    }
  }

  async #dispatchExclusive(message: NativeMessage): Promise<NativeMessage> {
    if (this.#seenRequestIds.has(message.requestId) || this.#overflowCleanupRequestIds.has(message.requestId)) {
      return this.#error(message, 'duplicate_request');
    }
    if (!expectedResponse[message.type]) return this.#error(message, 'unsupported_worker_request');
    if (this.#seenRequestIds.size < MAX_REQUEST_IDS_PER_EXECUTION) {
      this.#seenRequestIds.add(message.requestId);
    } else if (message.type === 'execution.stop' || message.type === 'execution.revoke') {
      if (this.#overflowCleanupRequestIds.size >= MAX_OVERFLOW_CLEANUP_REQUEST_IDS) {
        return this.#error(message, 'cleanup_request_window_exhausted');
      }
      this.#overflowCleanupRequestIds.add(message.requestId);
    } else {
      return this.#error(message, 'request_window_exhausted');
    }

    if (message.type === 'execution.prepare') {
      if (this.#activeExecution) return this.#error(message, 'worker_execution_busy');
      if (!this.backend || this.#closureVerified) return this.#error(message, 'native_backend_unavailable');
      const supervisorPublicKey = message.payload.supervisorPublicKey;
      if (typeof supervisorPublicKey !== 'string' || !parseSupervisorPublicKey(supervisorPublicKey)) {
        return this.#error(message, 'supervisor_key_unavailable');
      }
      const resourceGroupKey = message.payload.resourceGroupKey;
      if (typeof resourceGroupKey !== 'string' || !resourceGroupKey.trim() || resourceGroupKey.length > 256) {
        return this.#error(message, 'resource_group_key_invalid');
      }
      const binding = this.#binding(message);
      const response = await this.#callBackend(message);
      if (response.type === 'execution.prepared') {
        this.#activeExecution = binding;
        this.#activeSupervisorPublicKey = supervisorPublicKey;
        this.#activeResourceGroupKey = resourceGroupKey;
        this.#launchAttempted = false;
      }
      return response;
    }

    const active = this.#activeExecution;
    if (!active) return this.#error(message, 'execution_not_prepared');
    if (!this.#matches(active, message)) return this.#error(message, 'worker_execution_identity_mismatch');
    if (!this.backend) return this.#error(message, 'native_backend_unavailable');
    if (this.#closureVerified && message.type !== 'execution.receipt_available') return this.#error(message, 'execution_receipt_required');
    if (message.type === 'execution.receipt_available' && !this.#closureVerified) return this.#error(message, 'execution_closure_required');
    if (message.type === 'execution.launch') {
      if (this.#launchAttempted) return this.#error(message, 'launch_authorization_already_used');
      // A consumed authorization is one-shot even if the backend reply is lost or uncertain.
      this.#launchAttempted = true;
    }
    if (message.type === 'execution.mutation_ack'
      && (!this.#mutationPlanDigest || message.payload.planDigest !== this.#mutationPlanDigest)) {
      return this.#error(message, 'mutation_ack_without_plan');
    }

    const response = await this.#callBackend(message);
    if (message.type === 'execution.launch' && response.type === 'execution.mutation_planned') {
      this.#mutationPlanDigest = mutationPlanDigest(response);
    }
    if (message.type === 'execution.launch' && response.type === 'execution.launch_consumed') {
      const plan = launchMutationPlan(message, response);
      if (plan) this.#mutationPlanDigest = mutationPlanDigest(plan);
    }
    if (message.type === 'execution.mutation_ack' && response.type === 'execution.mutation_applied') {
      if (response.payload.planDigest !== this.#mutationPlanDigest) return this.#error(message, 'mutation_receipt_plan_mismatch');
      this.#mutationPlanDigest = undefined;
    }
    if (message.type === 'execution.stop' && response.type === 'execution.stop_evidence') {
      if (!this.#hasVerifiedClosure(response, active, this.#activeSupervisorPublicKey, this.#activeResourceGroupKey, this.#launchAttempted)) {
        return this.#error(message, 'resource_stop_unverified');
      }
      this.#closureVerified = true;
    }
    if (message.type === 'execution.receipt_available' && response.type === 'execution.commit_ack') {
      const receipt = response.payload.receipt;
      if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)
        || !this.#activeSupervisorPublicKey
        || !verifySignedSupervisorReceipt(receipt as Record<string, unknown>, this.#activeSupervisorPublicKey)
        || (receipt as Record<string, unknown>).executionId !== active.executionId) {
        return this.#error(message, 'execution_receipt_unverified');
      }
      this.#activeExecution = undefined;
      this.#activeSupervisorPublicKey = undefined;
      this.#activeResourceGroupKey = undefined;
      this.#launchAttempted = false;
      this.#mutationPlanDigest = undefined;
      this.#closureVerified = false;
      this.#seenRequestIds.clear();
      this.#overflowCleanupRequestIds.clear();
    }
    return response;
  }

  async #callBackend(message: NativeMessage): Promise<NativeMessage> {
    try {
      const response = await this.backend!.dispatch(message);
      const expected = expectedResponse[message.type];
      if (response.requestId !== message.requestId
        || response.executionId !== message.executionId
        || response.workerIdentity !== this.workerIdentity
        || response.botId !== message.botId
        || response.runId !== message.runId
        || response.toolCallId !== message.toolCallId
        || response.purpose !== message.purpose
        || response.permissionProfileId !== message.permissionProfileId
        || response.permissionDigest !== message.permissionDigest
        || response.sandboxProfileDigest !== message.sandboxProfileDigest
        || (response.type !== 'execution.error' && response.type !== expected
          && !(message.type === 'execution.launch' && response.type === 'execution.mutation_planned'))) {
        return this.#error(message, 'backend_response_mismatch');
      }
      return response;
    } catch (error) {
      const detail = error && typeof error === 'object' && 'detail' in error
        ? (error as { detail?: unknown }).detail : undefined;
      const code = error && typeof error === 'object' && 'code' in error
        ? (error as { code?: unknown }).code : undefined;
      const safeMessage = error instanceof Error ? error.message : undefined;
      if (detail === 'execution_outcome_unknown') return this.#error(message, 'execution_outcome_unknown');
      if (typeof detail === 'string' && /^[a-z][a-z0-9_]{1,63}$/.test(detail)) return this.#error(message, detail);
      if (typeof code === 'string' && /^[a-z][a-z0-9_]{1,63}$/.test(code)) return this.#error(message, code);
      if (typeof safeMessage === 'string' && /^[a-z][a-z0-9_]{1,63}$/.test(safeMessage)) return this.#error(message, safeMessage);
      return this.#error(message, 'native_backend_failure');
    }
  }

  #binding(message: NativeMessage): ExecutionBinding {
    return {
      executionId: message.executionId,
      workerIdentity: message.workerIdentity,
      botId: message.botId,
      runId: message.runId,
      toolCallId: message.toolCallId,
      purpose: message.purpose,
      permissionProfileId: message.permissionProfileId,
      permissionDigest: message.permissionDigest,
      sandboxProfileDigest: message.sandboxProfileDigest,
    };
  }

  #matches(binding: ExecutionBinding, message: NativeMessage): boolean {
    return binding.executionId === message.executionId
      && binding.workerIdentity === message.workerIdentity
      && binding.botId === message.botId
      && binding.runId === message.runId
      && binding.toolCallId === message.toolCallId
      && binding.purpose === message.purpose
      && binding.permissionProfileId === message.permissionProfileId
      && binding.permissionDigest === message.permissionDigest
      && binding.sandboxProfileDigest === message.sandboxProfileDigest;
  }

  #hasVerifiedClosure(message: NativeMessage, binding: ExecutionBinding, publicKey?: string, resourceGroupKey?: string, launchAttempted = false): boolean {
    if (!publicKey || !resourceGroupKey) return false;
    const raw = message.payload.evidence;
    if (!Array.isArray(raw)) return false;
    const verified = raw.filter((value): value is SignedSupervisorEvidence => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const evidence = value as SignedSupervisorEvidence;
      return evidence.executionId === binding.executionId
        && verifySignedSupervisorEvidence(evidence, publicKey)
        && evidence.payload.workerIdentity === binding.workerIdentity
        && evidence.payload.resourceGroupKey === resourceGroupKey;
    });
    const launchGate = verified.find((evidence) => evidence.evidenceType === 'launch_gate_closed');
    const resourceGroup = verified.find((evidence) => evidence.evidenceType === 'resource_group_closed');
    const processStopped = verified.find((evidence) => evidence.evidenceType === 'process_stopped');
    return launchGate?.payload.authorizationInvalidated === true
      && launchGate.payload.noPendingLaunchActions === true
      && resourceGroup?.payload.resourcesClosed === true
      && resourceGroup.payload.systemdUnitInactive === true
      && resourceGroup.payload.processStopped === true
      && launchGate.payload.resourceGroupKey === resourceGroup.payload.resourceGroupKey
      && (!launchAttempted || processStopped?.payload.processStopped === true);
  }

  #error(message: NativeMessage, code: string): NativeMessage {
    return { ...message, type: 'execution.error', payload: { code } };
  }
}

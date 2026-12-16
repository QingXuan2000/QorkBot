import { randomUUID } from 'node:crypto';
import { fork, type ChildProcess } from 'node:child_process';
import { extname } from 'node:path';
import { encodeNativeMessage, launchMutationPlan, mutationPlanDigest, nativeMessageTypes, parseNativeMessage, parseWorkerReady, type NativeMessage } from './protocol.js';
import { parseSupervisorPublicKey, verifySignedSupervisorEvidence, verifySignedSupervisorProbeReport, verifySignedSupervisorReceipt,
  type SignedSupervisorEvidence, type SignedSupervisorProbeReport } from '../supervisor/evidence.js';
import type { SupervisorProcessIdentity } from '../supervisor/client.js';

const responsesByRequestType: Readonly<Record<string, readonly string[]>> = {
  'execution.prepare': ['execution.prepared', 'execution.error'],
  'execution.launch': ['execution.launch_consumed', 'execution.mutation_planned', 'execution.error'],
  'execution.revoke': ['execution.revoke_ack', 'execution.error'],
  'execution.stop': ['execution.stop_evidence', 'execution.error'],
  'execution.mutation_planned': ['execution.mutation_ack', 'execution.error'],
  'execution.mutation_ack': ['execution.mutation_applied', 'execution.error'],
  'execution.receipt_available': ['execution.commit_ack', 'execution.error'],
};

interface PendingRequest {
  source: NativeMessage;
  requestType: NativeMessage['type'];
  binding: Pick<NativeMessage, 'requestId' | 'executionId' | 'workerIdentity' | 'botId' | 'runId' | 'toolCallId' | 'purpose' | 'permissionProfileId' | 'permissionDigest' | 'sandboxProfileDigest'>;
  responseTypes: readonly string[];
  resolve(message: NativeMessage): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

export interface WorkerProcessClientOptions {
  entryPath: string;
  workerIdentity: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxInFlightRequests?: number;
  execArgv?: string[];
  receiptSpoolDirectory?: string;
  engineBinaryPath?: string;
}

export class WorkerProcessError extends Error {
  constructor(readonly code: 'worker_not_ready' | 'duplicate_request' | 'pending_limit' | 'request_timeout' | 'worker_exited' | 'protocol_violation' | 'send_failed' | 'worker_active' | 'worker_probe_active' | 'invalid_configuration' | 'close_timeout' | 'probe_failed', detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'WorkerProcessError';
  }
}

export class WorkerProcessClient {
  readonly #child: ChildProcess;
  readonly #pending = new Map<string, PendingRequest>();
  readonly #maxInFlightRequests: number;
  readonly #requestTimeoutMs: number;
  readonly #startupTimeout: NodeJS.Timeout;
  readonly #readyPromise: Promise<SupervisorProcessIdentity>;
  #ready = false;
  #closed = false;
  #preparing?: NativeMessage;
  #activeExecution?: NativeMessage;
  #activeSupervisorPublicKey?: string;
  #activeResourceGroupKey?: string;
  #launchConsumed = false;
  #mutationPlanDigest?: string;
  #resolveReady!: (identity: SupervisorProcessIdentity) => void;
  #rejectReady!: (error: Error) => void;
  #supervisorIdentity?: SupervisorProcessIdentity;
  #closureVerified = false;
  #probe?: { requestId: string; resolve(report: SignedSupervisorProbeReport): void; reject(error: Error): void; timer: NodeJS.Timeout };

  constructor(options: WorkerProcessClientOptions) {
    if (!options.workerIdentity.trim()) throw new TypeError('Worker identity is required.');
    this.workerIdentity = options.workerIdentity;
    const startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.#maxInFlightRequests = options.maxInFlightRequests ?? 32;
    if (![startupTimeoutMs, this.#requestTimeoutMs, this.#maxInFlightRequests].every(Number.isSafeInteger)
      || startupTimeoutMs < 1 || this.#requestTimeoutMs < 1 || this.#maxInFlightRequests < 1) {
      throw new RangeError('Worker lifecycle limits must be positive integers.');
    }
    this.#readyPromise = new Promise<SupervisorProcessIdentity>((resolve, reject) => {
      this.#resolveReady = resolve;
      this.#rejectReady = reject;
    });
    void this.#readyPromise.catch(() => { /* Keep startup failure handled until a caller awaits ready(). */ });
    this.#child = fork(options.entryPath, [], {
      execArgv: options.execArgv ?? (extname(options.entryPath) === '.ts' ? ['--import', 'tsx'] : []),
      env: { QORKBOT_WORKER_IDENTITY: options.workerIdentity,
        ...(process.env.QORKBOT_PREP_TIMINGS_PATH?.startsWith('/')
          ? { QORKBOT_PREP_TIMINGS_PATH: process.env.QORKBOT_PREP_TIMINGS_PATH } : {}),
        ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
        ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
        ...(process.env.TMPDIR?.startsWith('/') ? { TMPDIR: process.env.TMPDIR } : {}),
        ...(process.env.SYSTEMD_BUS_ADDRESS ? { SYSTEMD_BUS_ADDRESS: process.env.SYSTEMD_BUS_ADDRESS } : {}),
        ...(process.env.NODE_ENV === 'test' && process.env.QORKBOT_TEST_RECEIPT_DURABLE_MARKER?.startsWith('/')
          ? { NODE_ENV: 'test', QORKBOT_TEST_RECEIPT_DURABLE_MARKER: process.env.QORKBOT_TEST_RECEIPT_DURABLE_MARKER } : {}),
        ...(options.receiptSpoolDirectory ? { QORKBOT_EXECUTION_RECEIPT_SPOOL_DIR: options.receiptSpoolDirectory } : {}),
        ...(options.engineBinaryPath ? { QORKBOT_ENGINE_BINARY_PATH: options.engineBinaryPath } : {}),
      },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'json',
    });
    this.#child.on('message', (message: unknown) => this.#onMessage(message, options.workerIdentity));
    this.#child.on('error', () => this.#fail(new WorkerProcessError('worker_exited')));
    this.#child.on('disconnect', () => this.#fail(new WorkerProcessError('worker_exited')));
    this.#child.on('exit', () => this.#fail(new WorkerProcessError('worker_exited')));
    this.#startupTimeout = setTimeout(() => {
      this.#fail(new WorkerProcessError('worker_not_ready'));
      this.#child.kill('SIGKILL');
    }, startupTimeoutMs);
    this.#startupTimeout.unref();
  }

  readonly workerIdentity: string;
  get isReady(): boolean { return this.#ready && !this.#closed && this.#child.connected; }
  get hasActiveExecution(): boolean { return this.#activeExecution !== undefined || this.#preparing !== undefined; }

  async ready(): Promise<SupervisorProcessIdentity> { return this.#readyPromise; }
  get supervisorIdentity(): SupervisorProcessIdentity | undefined { return this.#supervisorIdentity; }

  async runIsolationProbe(timeoutMs = 20_000): Promise<SignedSupervisorProbeReport> {
    if (!this.#ready || this.#closed || !this.#child.connected || this.#preparing || this.#activeExecution
      || this.#pending.size > 0 || this.#probe || !this.#supervisorIdentity
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
      throw new WorkerProcessError('invalid_configuration');
    }
    const requestId = randomUUID();
    return new Promise<SignedSupervisorProbeReport>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#probe?.requestId !== requestId) return;
        this.#probe = undefined;
        const error = new WorkerProcessError('request_timeout');
        reject(error);
        this.#fail(error);
        this.#child.kill('SIGKILL');
      }, timeoutMs);
      timer.unref();
      this.#probe = { requestId, resolve, reject, timer };
      try {
        this.#child.send({ type: 'worker.isolation_probe', requestId }, (error) => {
          if (error && this.#probe?.requestId === requestId) {
            clearTimeout(timer);
            this.#probe = undefined;
            reject(new WorkerProcessError('send_failed'));
          }
        });
      } catch {
        clearTimeout(timer);
        this.#probe = undefined;
        reject(new WorkerProcessError('send_failed'));
      }
    });
  }

  interruptBash(executionId: string): void {
    if (this.#child.connected && [...this.#pending.values()].some(p => p.requestType === 'execution.launch'
      && p.source.executionId === executionId && p.source.payload.tool === 'bash')) {
      this.#child.send({ type: 'worker.interrupt_bash', executionId }, () => {});
    }
  }

  async request(message: NativeMessage): Promise<NativeMessage> {
    if (!this.#ready || this.#closed || !this.#child.connected) throw new WorkerProcessError('worker_not_ready');
    // Keep the Worker channel exclusive while the startup probe drives temporary
    // systemd/bubblewrap workloads through the same Supervisor.
    if (this.#probe) throw new WorkerProcessError('worker_probe_active');
    if (this.#pending.has(message.requestId)) throw new WorkerProcessError('duplicate_request');
    if (this.#pending.size >= this.#maxInFlightRequests) throw new WorkerProcessError('pending_limit');
    const responseTypes = responsesByRequestType[message.type];
    if (!responseTypes || !nativeMessageTypes.includes(message.type)) throw new WorkerProcessError('protocol_violation');
    encodeNativeMessage(message);
    this.#validateExecutionBinding(message);
    return new Promise<NativeMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new WorkerProcessError('request_timeout');
        this.#pending.delete(message.requestId);
        reject(error);
        this.#fail(error);
        this.#child.kill('SIGKILL');
      }, this.#requestTimeoutMs);
      timer.unref();
      const { payload: _payload, type: _type, ...binding } = message;
      this.#pending.set(message.requestId, { source: message, requestType: message.type, binding, responseTypes, resolve, reject, timer });
      if (message.type === 'execution.prepare') this.#preparing = message;
      try {
        this.#child.send(message, (error) => {
          if (!error) return;
          const pending = this.#pending.get(message.requestId);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.#pending.delete(message.requestId);
          pending.reject(new WorkerProcessError('send_failed'));
        });
      } catch {
        const pending = this.#pending.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.#pending.delete(message.requestId);
          pending.reject(new WorkerProcessError('send_failed'));
        }
      }
    });
  }

  async close(graceMs = 1_000): Promise<void> {
    if (this.#closed) return;
    if (!Number.isSafeInteger(graceMs) || graceMs < 1 || graceMs > 30_000) throw new WorkerProcessError('invalid_configuration');
    if (this.hasActiveExecution) throw new WorkerProcessError('worker_active');
    this.#closed = true;
    clearTimeout(this.#startupTimeout);
    this.#fail(new WorkerProcessError('worker_exited'));
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => this.#child.once('exit', () => resolve()));
    if (!this.#child.connected) {
      this.#child.kill('SIGKILL');
      await exited;
      return;
    }
    this.#child.kill('SIGTERM');
    const graceful = await Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), graceMs);
      timer.unref();
    })]);
    if (!graceful && this.#child.exitCode === null && this.#child.signalCode === null) {
      this.#child.kill('SIGKILL');
      await exited;
    }
    if (!graceful) throw new WorkerProcessError('close_timeout');
  }

  #onMessage(value: unknown, expectedWorkerIdentity: string): void {
    if (!this.#ready) {
      const ready = parseWorkerReady(value);
      if (!ready || ready.workerIdentity !== expectedWorkerIdentity) {
        this.#fail(new WorkerProcessError('protocol_violation'));
        this.#child.kill('SIGKILL');
        return;
      }
      this.#ready = true;
      this.#supervisorIdentity = ready.supervisorIdentity;
      clearTimeout(this.#startupTimeout);
      this.#resolveReady(ready.supervisorIdentity);
      return;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)
      && ['worker.isolation_probe_result', 'worker.isolation_probe_error'].includes(String((value as Record<string, unknown>).type))) {
      const response = value as Record<string, unknown>;
      const probe = this.#probe;
      if (!probe || response.requestId !== probe.requestId || !this.#supervisorIdentity) {
        this.#fail(new WorkerProcessError('protocol_violation'));
        this.#child.kill('SIGKILL');
        return;
      }
      clearTimeout(probe.timer);
      this.#probe = undefined;
      if (response.type === 'worker.isolation_probe_error') {
        const detail = typeof response.reason === 'string' && response.reason.length <= 256 ? response.reason : undefined;
        probe.reject(new WorkerProcessError('probe_failed', detail));
        return;
      }
      const report = response.report as SignedSupervisorProbeReport | undefined;
      if (!report || !verifySignedSupervisorProbeReport(report, this.#supervisorIdentity.supervisorPublicKey)) {
        this.#fail(new WorkerProcessError('protocol_violation'));
        this.#child.kill('SIGKILL');
        return;
      }
      probe.resolve(report);
      return;
    }
    let message: NativeMessage;
    try { message = parseNativeMessage(JSON.stringify(value)); }
    catch {
      this.#fail(new WorkerProcessError('protocol_violation'));
      this.#child.kill('SIGKILL');
      return;
    }
    if (message.workerIdentity !== expectedWorkerIdentity) {
      this.#fail(new WorkerProcessError('protocol_violation'));
      this.#child.kill('SIGKILL');
      return;
    }
    const pending = this.#pending.get(message.requestId);
    if (!pending || !pending.responseTypes.includes(message.type)
      || pending.binding.requestId !== message.requestId
      || pending.binding.executionId !== message.executionId
      || pending.binding.workerIdentity !== message.workerIdentity
      || pending.binding.botId !== message.botId
      || pending.binding.runId !== message.runId
      || pending.binding.toolCallId !== message.toolCallId
      || pending.binding.purpose !== message.purpose
      || pending.binding.permissionProfileId !== message.permissionProfileId
      || pending.binding.permissionDigest !== message.permissionDigest
      || pending.binding.sandboxProfileDigest !== message.sandboxProfileDigest) {
      this.#fail(new WorkerProcessError('protocol_violation'));
      this.#child.kill('SIGKILL');
      return;
    }
    if (pending.requestType === 'execution.prepare') {
      if (message.type === 'execution.prepared') {
        const source = this.#preparing;
        if (!source || source.requestId !== message.requestId) {
          this.#fail(new WorkerProcessError('protocol_violation'));
          this.#child.kill('SIGKILL');
          return;
        }
        this.#activeExecution = source;
        this.#activeSupervisorPublicKey = String(source.payload.supervisorPublicKey);
        this.#activeResourceGroupKey = String(source.payload.resourceGroupKey);
        this.#launchConsumed = false;
        this.#mutationPlanDigest = undefined;
      }
      if (this.#preparing?.requestId === message.requestId) this.#preparing = undefined;
    }
    if (pending.requestType === 'execution.stop' && message.type === 'execution.stop_evidence') {
      if (!this.#hasVerifiedClosure(message)) {
        this.#fail(new WorkerProcessError('protocol_violation'));
        this.#child.kill('SIGKILL');
        return;
      }
      this.#closureVerified = true;
    }
    if (pending.requestType === 'execution.launch' && message.type === 'execution.mutation_planned') {
      this.#mutationPlanDigest = mutationPlanDigest(message);
    }
    if (pending.requestType === 'execution.launch' && message.type === 'execution.launch_consumed') {
      try {
        const plan = launchMutationPlan(pending.source, message);
        if (plan) this.#mutationPlanDigest = mutationPlanDigest(plan);
      } catch {
        this.#fail(new WorkerProcessError('protocol_violation'));
        this.#child.kill('SIGKILL');
        return;
      }
    }
    if (pending.requestType === 'execution.mutation_ack' && message.type === 'execution.mutation_applied') {
      if (!this.#mutationPlanDigest || message.payload.planDigest !== this.#mutationPlanDigest) {
        this.#fail(new WorkerProcessError('protocol_violation'));
        this.#child.kill('SIGKILL');
        return;
      }
      this.#mutationPlanDigest = undefined;
    }
    if (pending.requestType === 'execution.receipt_available' && message.type === 'execution.commit_ack') {
      const receipt = message.payload.receipt;
      if (!this.#closureVerified || !receipt || typeof receipt !== 'object' || Array.isArray(receipt)
        || !this.#activeSupervisorPublicKey
        || !verifySignedSupervisorReceipt(receipt as Record<string, unknown>, this.#activeSupervisorPublicKey)
        || (receipt as Record<string, unknown>).executionId !== message.executionId) {
        this.#fail(new WorkerProcessError('protocol_violation'));
        this.#child.kill('SIGKILL');
        return;
      }
      this.#activeExecution = undefined;
      this.#activeSupervisorPublicKey = undefined;
      this.#activeResourceGroupKey = undefined;
      this.#launchConsumed = false;
      this.#mutationPlanDigest = undefined;
      this.#closureVerified = false;
    }
    clearTimeout(pending.timer);
    this.#pending.delete(message.requestId);
    pending.resolve(message);
  }

  #fail(error: Error): void {
    clearTimeout(this.#startupTimeout);
    if (!this.#ready) this.#rejectReady(error);
    this.#ready = false;
    this.#preparing = undefined;
    this.#activeExecution = undefined;
    this.#activeSupervisorPublicKey = undefined;
    this.#activeResourceGroupKey = undefined;
    this.#launchConsumed = false;
    this.#mutationPlanDigest = undefined;
    this.#closureVerified = false;
    this.#supervisorIdentity = undefined;
    if (this.#probe) {
      clearTimeout(this.#probe.timer);
      this.#probe.reject(error);
      this.#probe = undefined;
    }
    for (const [requestId, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.#pending.delete(requestId);
    }
  }

  #validateExecutionBinding(message: NativeMessage): void {
    if (message.type === 'execution.prepare') {
      const publicKey = message.payload.supervisorPublicKey;
      const resourceGroupKey = message.payload.resourceGroupKey;
      if (this.#activeExecution || this.#preparing
        || typeof publicKey !== 'string' || !parseSupervisorPublicKey(publicKey)
        || typeof resourceGroupKey !== 'string' || !resourceGroupKey.trim() || resourceGroupKey.length > 256) {
        throw new WorkerProcessError('protocol_violation');
      }
      return;
    }
    const binding = this.#activeExecution ?? this.#preparing;
    if (!binding || !this.#matches(binding, message)) throw new WorkerProcessError('protocol_violation');
    if (message.type === 'execution.receipt_available' && !this.#closureVerified) throw new WorkerProcessError('protocol_violation');
    if (message.type === 'execution.mutation_ack'
      && (!this.#mutationPlanDigest || message.payload.planDigest !== this.#mutationPlanDigest)) {
      throw new WorkerProcessError('protocol_violation');
    }
    if (message.type === 'execution.launch') {
      if (this.#launchConsumed) throw new WorkerProcessError('protocol_violation');
      // Registry has already consumed this authorization; any send or reply failure is uncertain and cannot be retried.
      this.#launchConsumed = true;
    }
  }

  #matches(left: NativeMessage, right: NativeMessage): boolean {
    return left.executionId === right.executionId && left.workerIdentity === right.workerIdentity
      && left.botId === right.botId && left.runId === right.runId && left.toolCallId === right.toolCallId
      && left.purpose === right.purpose && left.permissionProfileId === right.permissionProfileId
      && left.permissionDigest === right.permissionDigest && left.sandboxProfileDigest === right.sandboxProfileDigest;
  }

  #hasVerifiedClosure(message: NativeMessage): boolean {
    if (!this.#activeExecution || !this.#activeSupervisorPublicKey || !this.#activeResourceGroupKey) return false;
    const raw = message.payload.evidence;
    if (!Array.isArray(raw)) return false;
    const verified = raw.filter((value): value is SignedSupervisorEvidence => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const evidence = value as SignedSupervisorEvidence;
      return evidence.executionId === this.#activeExecution!.executionId
        && verifySignedSupervisorEvidence(evidence, this.#activeSupervisorPublicKey!)
        && evidence.payload.workerIdentity === this.#activeExecution!.workerIdentity
        && evidence.payload.resourceGroupKey === this.#activeResourceGroupKey;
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
      && (!this.#launchConsumed || Boolean(processStopped));
  }
}

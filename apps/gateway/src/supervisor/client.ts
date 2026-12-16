import { createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fork, type ChildProcess } from 'node:child_process';
import { extname } from 'node:path';
import { verifySignedSupervisorEvidence, verifySignedSupervisorProbeReport, verifySignedSupervisorReceipt, type SignedSupervisorEvidence, type SignedSupervisorProbeReport } from './evidence.js';
import { SUPERVISOR_PROTOCOL_VERSION, supervisorChallengeProofSchema, supervisorClosedSchema, supervisorExecutionErrorSchema,
  supervisorExecutionResultSchema, supervisorHandshakeCompleteSchema, supervisorProbeErrorSchema, supervisorProbeResultSchema,
  supervisorReadySchema } from './protocol.js';
import type { SandboxExecutionPrepare } from './sandboxed-engine-session.js';
import type { SignedExecutionReceipt } from '../modules/execution/receipts.js';
import { encodeNativeMessage, parseNativeMessage, type NativeMessage } from '../worker/protocol.js';

const MAX_SUPERVISOR_FRAME_BYTES = 2_097_152;

export interface SupervisorProcessIdentity {
  deploymentId: string;
  backend: 'linux_systemd_bubblewrap';
  hostBootId: string;
  supervisorIdentity: string;
  supervisorPid: number;
  supervisorStartTime: string;
  supervisorPublicKey: string;
}

export interface SupervisorRecoveryEvidenceRecord {
  id: string;
  evidence: SignedSupervisorEvidence;
}

export interface SupervisorRecoveryHandoff {
  executionId: string;
  evidence: SupervisorRecoveryEvidenceRecord[];
  receipt?: SignedExecutionReceipt;
}

export interface SupervisorProcessClientOptions {
  entryPath: string;
  deploymentId: string;
  execArgv?: string[];
  startupTimeoutMs?: number;
  engineBinaryPath?: string;
}

export class SupervisorProcessError extends Error {
  constructor(readonly code: 'invalid_configuration' | 'startup_timeout' | 'process_exited' | 'protocol_violation' | 'send_failed' | 'close_timeout' | 'probe_failed' | 'execution_failed', readonly detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'SupervisorProcessError';
  }
}

function processStartTime(pid: number): string {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const close = stat.lastIndexOf(')');
  if (close < 0) throw new SupervisorProcessError('protocol_violation');
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  const startTime = fields[19]; // proc(5) field 22, counted after the command name (field 2).
  if (!startTime || !/^\d+$/.test(startTime)) throw new SupervisorProcessError('protocol_violation');
  return startTime;
}

export class SupervisorProcessClient {
  readonly #child: ChildProcess;
  readonly #identity = randomUUID();
  readonly #startupTimeout: NodeJS.Timeout;
  readonly #readyPromise: Promise<SupervisorProcessIdentity>;
  #resolveReady!: (identity: SupervisorProcessIdentity) => void;
  #rejectReady!: (error: Error) => void;
  #publicKey?: ReturnType<typeof createPublicKey>;
  #identityData?: SupervisorProcessIdentity;
  #closed = false;
  #closeAcknowledged = false;
  #handshakeComplete = false;
  #readySettled = false;
  #challengeNonce?: string;
  #challengeProofVerified = false;
  #closeRequestId?: string;
  #probeRequestId?: string;
  #resolveProbe?: (report: SignedSupervisorProbeReport) => void;
  #rejectProbe?: (error: Error) => void;
  #probeTimeout?: NodeJS.Timeout;
  #executionRequestId?: string;
  #executionOperation?: 'prepare' | 'launch' | 'mutation_ack' | 'stop' | 'receipt';
  #activeExecutionId?: string;
  #resolveExecution?: (value: { evidence: SignedSupervisorEvidence[]; response?: unknown }) => void;
  #rejectExecution?: (error: Error) => void;
  #executionTimeout?: NodeJS.Timeout;

  constructor(private readonly options: SupervisorProcessClientOptions) {
    const startupTimeoutMs = options.startupTimeoutMs ?? 5_000;
    if (!options.deploymentId.trim() || options.deploymentId.length > 256 || !options.entryPath
      || !Number.isSafeInteger(startupTimeoutMs) || startupTimeoutMs < 1) {
      throw new SupervisorProcessError('invalid_configuration');
    }
    this.#readyPromise = new Promise((resolve, reject) => {
      this.#resolveReady = resolve;
      this.#rejectReady = reject;
    });
    void this.#readyPromise.catch(() => { /* Keep child startup rejection handled until ready() is awaited. */ });
    this.#child = fork(options.entryPath, [], {
      execArgv: options.execArgv ?? (extname(options.entryPath) === '.ts' ? ['--import', 'tsx'] : []),
      env: {
        QORKBOT_SUPERVISOR_ID: this.#identity,
        ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
        ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
        ...(process.env.TMPDIR?.startsWith('/') ? { TMPDIR: process.env.TMPDIR } : {}),
        ...(process.env.SYSTEMD_BUS_ADDRESS ? { SYSTEMD_BUS_ADDRESS: process.env.SYSTEMD_BUS_ADDRESS } : {}),
        ...(options.engineBinaryPath ? { QORKBOT_ENGINE_BINARY_PATH: options.engineBinaryPath } : {}),
        ...(process.env.QORKBOT_PREP_TIMINGS_PATH?.startsWith('/')
          ? { QORKBOT_PREP_TIMINGS_PATH: process.env.QORKBOT_PREP_TIMINGS_PATH } : {}),
      },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'json',
    });
    this.#child.on('message', (message: unknown) => this.#onMessage(message));
    this.#child.on('error', () => this.#fail(new SupervisorProcessError('process_exited')));
    this.#child.on('disconnect', () => { if (!this.#closed) this.#fail(new SupervisorProcessError('process_exited')); });
    this.#child.on('exit', () => { if (!this.#closed) this.#fail(new SupervisorProcessError('process_exited')); });
    this.#startupTimeout = setTimeout(() => {
      this.#fail(new SupervisorProcessError('startup_timeout'));
      this.#child.kill('SIGKILL');
    }, startupTimeoutMs);
    this.#startupTimeout.unref();
  }

  async ready(): Promise<SupervisorProcessIdentity> { return this.#readyPromise; }

  async prepareExecution(execution: SandboxExecutionPrepare, timeoutMs = 20_000): Promise<SignedSupervisorEvidence> {
    const result = await this.#requestExecution('prepare', { execution }, timeoutMs);
    if (result.evidence.length !== 1 || result.evidence[0]?.evidenceType !== 'resource_prepared'
      || result.evidence[0].executionId !== execution.executionId) throw new SupervisorProcessError('protocol_violation');
    this.#activeExecutionId = execution.executionId;
    return result.evidence[0];
  }

  interruptBash(executionId: string): void {
    if (this.#child.connected) this.#child.send({ type: 'supervisor.interrupt_bash',
      protocolVersion: SUPERVISOR_PROTOCOL_VERSION, supervisorIdentity: this.#identity, executionId }, () => {});
  }

  async launchExecution(message: NativeMessage, timeoutMs = 25_000): Promise<{ response: NativeMessage; evidence: SignedSupervisorEvidence }> {
    try { encodeNativeMessage(message); }
    catch { throw new SupervisorProcessError('invalid_configuration', 'Execution launch message failed native protocol validation.'); }
    const result = await this.#requestExecution('launch', { message }, timeoutMs);
    if (result.evidence.length !== 1 || result.evidence[0]?.evidenceType !== 'process_started'
      || result.evidence[0].executionId !== message.executionId
      || result.evidence[0].payload.workerIdentity !== message.workerIdentity
      || !result.response || typeof result.response !== 'object') throw new SupervisorProcessError('protocol_violation');
    let response: NativeMessage;
    try { response = parseNativeMessage(JSON.stringify(result.response)); }
    catch { throw new SupervisorProcessError('protocol_violation'); }
    if (response.executionId !== message.executionId || response.requestId !== message.requestId
      || response.workerIdentity !== message.workerIdentity || response.botId !== message.botId
      || response.runId !== message.runId || response.toolCallId !== message.toolCallId
      || response.permissionDigest !== message.permissionDigest || response.sandboxProfileDigest !== message.sandboxProfileDigest
      || response.type !== 'execution.result' && response.type !== 'execution.error' && response.type !== 'execution.mutation_planned') {
      throw new SupervisorProcessError('protocol_violation');
    }
    return { response, evidence: result.evidence[0] };
  }

  async acknowledgeMutation(message: NativeMessage, timeoutMs = 25_000): Promise<NativeMessage> {
    try { encodeNativeMessage(message); }
    catch { throw new SupervisorProcessError('invalid_configuration', 'Mutation ACK failed native protocol validation.'); }
    if (message.type !== 'execution.mutation_ack' || this.#activeExecutionId !== message.executionId) {
      throw new SupervisorProcessError('protocol_violation');
    }
    const result = await this.#requestExecution('mutation_ack', { message }, timeoutMs);
    if (!result.response || typeof result.response !== 'object') throw new SupervisorProcessError('protocol_violation');
    let response: NativeMessage;
    try { response = parseNativeMessage(JSON.stringify(result.response)); }
    catch { throw new SupervisorProcessError('protocol_violation'); }
    if (response.type !== 'execution.mutation_applied' || response.payload.planDigest !== message.payload.planDigest
      || response.requestId !== message.requestId || response.executionId !== message.executionId
      || response.workerIdentity !== message.workerIdentity || response.botId !== message.botId
      || response.runId !== message.runId || response.toolCallId !== message.toolCallId
      || response.purpose !== message.purpose || response.permissionProfileId !== message.permissionProfileId
      || response.permissionDigest !== message.permissionDigest
      || response.sandboxProfileDigest !== message.sandboxProfileDigest) {
      throw new SupervisorProcessError('protocol_violation');
    }
    return response;
  }

  async stopExecution(executionId: string, timeoutMs = 10_000): Promise<SignedSupervisorEvidence[]> {
    const result = await this.#requestExecution('stop', { executionId }, timeoutMs);
    if (result.evidence.length < 2 || !result.evidence.some((item) => item.evidenceType === 'launch_gate_closed')
      || !result.evidence.some((item) => item.evidenceType === 'resource_group_closed')
      || result.evidence.some((item) => item.executionId !== executionId)) throw new SupervisorProcessError('protocol_violation');
    this.#activeExecutionId = undefined;
    return result.evidence;
  }

  async createExecutionReceipt(executionId: string, evidenceReferences: string[], timeoutMs = 5_000): Promise<SignedExecutionReceipt> {
    const result = await this.#requestExecution('receipt', { executionId, evidenceReferences }, timeoutMs);
    if (!result.response || typeof result.response !== 'object' || Array.isArray(result.response)
      || !this.#identityData || !verifySignedSupervisorReceipt(result.response as Record<string, unknown>, this.#identityData.supervisorPublicKey)) {
      throw new SupervisorProcessError('protocol_violation');
    }
    const receipt = result.response as SignedExecutionReceipt;
    if (receipt.executionId !== executionId) throw new SupervisorProcessError('protocol_violation');
    return receipt;
  }

  async #requestExecution(operation: 'prepare' | 'launch' | 'mutation_ack' | 'stop' | 'receipt', payload: Record<string, unknown>, timeoutMs: number): Promise<{ evidence: SignedSupervisorEvidence[]; response?: unknown }> {
    await this.ready();
    if (this.#closed || !this.#child.connected || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000
      || this.#executionRequestId || this.#probeRequestId || !this.#publicKey || !this.#identityData) {
      throw new SupervisorProcessError('invalid_configuration');
    }
    const requestId = randomUUID();
    this.#executionRequestId = requestId;
    this.#executionOperation = operation;
    const result = new Promise<{ evidence: SignedSupervisorEvidence[]; response?: unknown }>((resolve, reject) => {
      this.#resolveExecution = resolve;
      this.#rejectExecution = reject;
      this.#executionTimeout = setTimeout(() => {
        if (this.#executionRequestId !== requestId) return;
        this.#executionRequestId = undefined; this.#executionOperation = undefined;
        this.#resolveExecution = undefined;
        this.#rejectExecution = undefined;
        reject(new SupervisorProcessError('startup_timeout', 'Supervisor execution request timed out.'));
        this.#child.kill('SIGKILL');
      }, timeoutMs);
      this.#executionTimeout.unref();
    });
    const type = operation === 'prepare' ? 'supervisor.execution.prepare'
      : operation === 'launch' ? 'supervisor.execution.launch'
        : operation === 'mutation_ack' ? 'supervisor.execution.mutation_ack'
        : operation === 'stop' ? 'supervisor.execution.stop' : 'supervisor.execution.receipt';
    const request = { type, protocolVersion: SUPERVISOR_PROTOCOL_VERSION, supervisorIdentity: this.#identity, requestId, ...payload };
    if (Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_SUPERVISOR_FRAME_BYTES) {
      this.#executionRequestId = undefined; this.#executionOperation = undefined;
      clearTimeout(this.#executionTimeout); this.#executionTimeout = undefined;
      this.#resolveExecution = undefined; this.#rejectExecution = undefined;
      throw new SupervisorProcessError('invalid_configuration', 'Supervisor IPC request exceeded the frame limit.');
    }
    try {
      this.#child.send(request, (error) => {
        if (error && this.#executionRequestId === requestId) {
          this.#executionRequestId = undefined; this.#executionOperation = undefined; clearTimeout(this.#executionTimeout); this.#executionTimeout = undefined;
          this.#rejectExecution?.(new SupervisorProcessError('send_failed'));
          this.#resolveExecution = undefined; this.#rejectExecution = undefined;
        }
      });
    } catch {
      this.#executionRequestId = undefined; this.#executionOperation = undefined; clearTimeout(this.#executionTimeout); this.#executionTimeout = undefined;
      this.#rejectExecution?.(new SupervisorProcessError('send_failed'));
      this.#resolveExecution = undefined; this.#rejectExecution = undefined;
    }
    return result;
  }

  async runIsolationProbe(timeoutMs = 20_000): Promise<SignedSupervisorProbeReport> {
    await this.ready();
    if (this.#closed || !this.#child.connected || !this.#publicKey || this.#probeRequestId
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
      throw new SupervisorProcessError('invalid_configuration');
    }
    const requestId = randomUUID();
    this.#probeRequestId = requestId;
    const result = new Promise<SignedSupervisorProbeReport>((resolve, reject) => {
      this.#resolveProbe = resolve;
      this.#rejectProbe = reject;
      this.#probeTimeout = setTimeout(() => {
        if (this.#probeRequestId !== requestId) return;
        this.#probeRequestId = undefined;
        this.#resolveProbe = undefined;
        this.#rejectProbe = undefined;
        reject(new SupervisorProcessError('startup_timeout'));
        this.#child.kill('SIGKILL');
      }, timeoutMs);
      this.#probeTimeout.unref();
    });
    try {
      this.#child.send({ type: 'supervisor.probe', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
        supervisorIdentity: this.#identity, requestId }, (error) => {
        if (error && this.#probeRequestId === requestId) {
          this.#probeRequestId = undefined;
          clearTimeout(this.#probeTimeout);
          this.#probeTimeout = undefined;
          this.#rejectProbe?.(new SupervisorProcessError('send_failed'));
          this.#resolveProbe = undefined;
          this.#rejectProbe = undefined;
        }
      });
    } catch {
      if (this.#probeRequestId === requestId) {
        this.#probeRequestId = undefined;
        clearTimeout(this.#probeTimeout);
        this.#probeTimeout = undefined;
        this.#rejectProbe?.(new SupervisorProcessError('send_failed'));
        this.#resolveProbe = undefined;
        this.#rejectProbe = undefined;
      }
    }
    return result;
  }

  async closeForRecovery(
    executionId: string,
    priorEvidence: SupervisorRecoveryEvidenceRecord[],
    graceMs = 1_000,
  ): Promise<SupervisorRecoveryHandoff> {
    if (!executionId.trim() || executionId.length > 256 || !Array.isArray(priorEvidence)
      || priorEvidence.length > 125 || !Number.isSafeInteger(graceMs) || graceMs < 1 || graceMs > 30_000
      || this.#closed || !this.#identityData) throw new SupervisorProcessError('invalid_configuration');
    const ids = new Set<string>();
    for (const record of priorEvidence) {
      if (!record || typeof record.id !== 'string' || !record.id.trim() || record.id.length > 256
        || ids.has(record.id) || !record.evidence || record.evidence.executionId !== executionId
        || !verifySignedSupervisorEvidence(record.evidence, this.#identityData.supervisorPublicKey)) {
        throw new SupervisorProcessError('protocol_violation', 'Recovery handoff contains invalid prior evidence.');
      }
      ids.add(record.id);
    }
    if (this.#activeExecutionId && this.#activeExecutionId !== executionId) {
      throw new SupervisorProcessError('protocol_violation', 'Active execution does not match the recovery handoff.');
    }

    const closureEvidence = this.#activeExecutionId
      ? await this.stopExecution(executionId, Math.max(graceMs, 10_000)) : [];
    const closureRecords = closureEvidence.map((evidence) => ({ id: randomUUID(), evidence }));
    const allEvidence = [...priorEvidence, ...closureRecords];
    let receipt: SignedExecutionReceipt | undefined;
    try {
      receipt = await this.createExecutionReceipt(executionId, allEvidence.map((record) => record.id));
    } catch {
      // The signed closure evidence is independently useful. Do not lose it if
      // receipt generation fails; without a Receipt, recovery remains unknown
      // and the Gateway Recovery Gate will require manual review.
    }
    await this.close(graceMs);
    return { executionId, evidence: allEvidence, ...(receipt ? { receipt } : {}) };
  }

  async close(graceMs = 1_000): Promise<SignedSupervisorEvidence[]> {
    if (this.#closed) return [];
    let closureEvidence: SignedSupervisorEvidence[] = [];
    if (this.#activeExecutionId) closureEvidence = await this.stopExecution(this.#activeExecutionId, Math.max(graceMs, 10_000));
    if (!Number.isSafeInteger(graceMs) || graceMs < 1 || graceMs > 30_000) {
      throw new SupervisorProcessError('invalid_configuration', 'Shutdown grace must be between 1 and 30000 ms.');
    }
    this.#closed = true;
    if (!this.#readySettled) this.#fail(new SupervisorProcessError('process_exited'));
    clearTimeout(this.#probeTimeout);
    this.#probeTimeout = undefined;
    this.#probeRequestId = undefined;
    this.#rejectProbe?.(new SupervisorProcessError('process_exited'));
    this.#resolveProbe = undefined;
    this.#rejectProbe = undefined;
    clearTimeout(this.#executionTimeout);
    this.#executionTimeout = undefined;
    this.#executionRequestId = undefined;
    this.#executionOperation = undefined;
    this.#rejectExecution?.(new SupervisorProcessError('process_exited'));
    this.#resolveExecution = undefined;
    this.#rejectExecution = undefined;
    clearTimeout(this.#startupTimeout);
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) {
      if (this.#handshakeComplete && !this.#closeAcknowledged) {
        throw new SupervisorProcessError('protocol_violation', 'Supervisor exited without acknowledging shutdown.');
      }
      return closureEvidence;
    }
    if (!this.#child.connected) {
      const exited = new Promise<void>((resolve) => this.#child.once('exit', () => resolve()));
      this.#child.kill('SIGKILL');
      await exited;
      if (this.#handshakeComplete) throw new SupervisorProcessError('close_timeout', 'Disconnected Supervisor required forced termination.');
      return closureEvidence;
    }
    const exited = new Promise<void>((resolve) => this.#child.once('exit', () => resolve()));
    try {
      this.#closeRequestId = randomUUID();
      this.#child.send({ type: 'supervisor.shutdown', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
        supervisorIdentity: this.#identity, requestId: this.#closeRequestId }, (error) => {
        if (error) this.#child.kill('SIGTERM');
      });
    } catch { this.#child.kill('SIGTERM'); }
    const graceful = await Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), graceMs);
      timer.unref();
    })]);
    if (!graceful && this.#child.exitCode === null && this.#child.signalCode === null) {
      this.#child.kill('SIGKILL');
      await exited;
    }
    if (!graceful && this.#handshakeComplete) throw new SupervisorProcessError('close_timeout', 'Supervisor required forced termination.');
    if (this.#handshakeComplete && !this.#closeAcknowledged) {
      throw new SupervisorProcessError('protocol_violation', 'Supervisor exited without acknowledging shutdown.');
    }
    return closureEvidence;
  }

  #onMessage(value: unknown): void {
    if (this.#closed) {
      const closed = supervisorClosedSchema.safeParse(value);
      if (!closed.success || closed.data.supervisorIdentity !== this.#identity || closed.data.requestId !== this.#closeRequestId) {
        this.#child.kill('SIGKILL');
      } else {
        this.#closeAcknowledged = true;
        this.#child.kill('SIGTERM');
      }
      return;
    }
    if (!this.#identityData) {
      const ready = supervisorReadySchema.safeParse(value);
      if (!ready.success || ready.data.supervisorIdentity !== this.#identity || ready.data.pid !== this.#child.pid) {
        this.#fail(new SupervisorProcessError('protocol_violation'));
        this.#child.kill('SIGKILL');
        return;
      }
      try {
        const der = Buffer.from(ready.data.publicKey, 'base64');
        if (!der.length || der.toString('base64') !== ready.data.publicKey) throw new Error('Invalid public key encoding.');
        const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
        if (key.asymmetricKeyType !== 'ed25519') throw new Error('Supervisor key must use Ed25519.');
        this.#publicKey = key;
        this.#identityData = {
          deploymentId: this.options.deploymentId,
          backend: 'linux_systemd_bubblewrap',
          hostBootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
          supervisorIdentity: this.#identity,
          supervisorPid: ready.data.pid,
          supervisorStartTime: processStartTime(ready.data.pid),
          supervisorPublicKey: ready.data.publicKey,
        };
        this.#challengeNonce = randomBytes(32).toString('hex');
        this.#child.send({ type: 'supervisor.challenge', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
          supervisorIdentity: this.#identity, nonce: this.#challengeNonce }, (error) => {
          if (error) this.#fail(new SupervisorProcessError('send_failed'));
        });
      } catch {
        this.#fail(new SupervisorProcessError('protocol_violation'));
        this.#child.kill('SIGKILL');
      }
      return;
    }

    if (this.#readySettled) {
      const failedExecution = supervisorExecutionErrorSchema.safeParse(value);
      if (failedExecution.success && failedExecution.data.supervisorIdentity === this.#identity
        && failedExecution.data.requestId === this.#executionRequestId && failedExecution.data.operation === this.#executionOperation) {
        this.#executionRequestId = undefined; this.#executionOperation = undefined; clearTimeout(this.#executionTimeout); this.#executionTimeout = undefined;
        this.#rejectExecution?.(new SupervisorProcessError('execution_failed', failedExecution.data.reason));
        this.#resolveExecution = undefined; this.#rejectExecution = undefined;
        return;
      }
      const execution = supervisorExecutionResultSchema.safeParse(value);
      if (execution.success && execution.data.supervisorIdentity === this.#identity
        && execution.data.requestId === this.#executionRequestId && execution.data.operation === this.#executionOperation && this.#publicKey && this.#identityData
        && execution.data.evidence.every((item) => verifySignedSupervisorEvidence(item, this.#identityData!.supervisorPublicKey))) {
        this.#executionRequestId = undefined; this.#executionOperation = undefined; clearTimeout(this.#executionTimeout); this.#executionTimeout = undefined;
        this.#resolveExecution?.({ evidence: execution.data.evidence,
          ...(execution.data.receipt === undefined ? execution.data.response === undefined ? {} : { response: execution.data.response }
            : { response: execution.data.receipt }) });
        this.#resolveExecution = undefined; this.#rejectExecution = undefined;
        return;
      }
      if (this.#executionRequestId) {
        this.#fail(new SupervisorProcessError('protocol_violation'));
        this.#child.kill('SIGKILL');
        return;
      }
      const failedProbe = supervisorProbeErrorSchema.safeParse(value);
      if (failedProbe.success && failedProbe.data.supervisorIdentity === this.#identity
        && failedProbe.data.requestId === this.#probeRequestId) {
        this.#probeRequestId = undefined;
        clearTimeout(this.#probeTimeout);
        this.#probeTimeout = undefined;
        this.#rejectProbe?.(new SupervisorProcessError('probe_failed', failedProbe.data.reason));
        this.#resolveProbe = undefined;
        this.#rejectProbe = undefined;
        return;
      }
      const probe = supervisorProbeResultSchema.safeParse(value);
      if (!probe.success || probe.data.supervisorIdentity !== this.#identity
        || probe.data.requestId !== this.#probeRequestId || !this.#publicKey
        || !verifySignedSupervisorProbeReport(probe.data.report, this.#identityData.supervisorPublicKey)) {
        this.#fail(new SupervisorProcessError('protocol_violation'));
        this.#rejectProbe?.(new SupervisorProcessError('protocol_violation'));
        this.#child.kill('SIGKILL');
        return;
      }
      this.#probeRequestId = undefined;
      clearTimeout(this.#probeTimeout);
      this.#probeTimeout = undefined;
      this.#resolveProbe?.(probe.data.report);
      this.#resolveProbe = undefined;
      this.#rejectProbe = undefined;
      return;
    }

    const nonce = this.#challengeNonce;
    const identity = this.#identityData;
    if (!identity || !nonce) {
      this.#fail(new SupervisorProcessError('protocol_violation'));
      this.#child.kill('SIGKILL');
      return;
    }
    if (this.#challengeProofVerified) {
      const complete = supervisorHandshakeCompleteSchema.safeParse(value);
      if (!complete.success || complete.data.supervisorIdentity !== this.#identity || complete.data.nonce !== nonce) {
        this.#fail(new SupervisorProcessError('protocol_violation'));
        this.#child.kill('SIGKILL');
        return;
      }
      clearTimeout(this.#startupTimeout);
      this.#readySettled = true;
      this.#handshakeComplete = true;
      this.#resolveReady(identity);
      return;
    }
    const proof = supervisorChallengeProofSchema.safeParse(value);
    if (!proof.success || !this.#publicKey || proof.data.supervisorIdentity !== this.#identity
      || proof.data.pid !== identity.supervisorPid || proof.data.nonce !== nonce) {
      this.#fail(new SupervisorProcessError('protocol_violation'));
      this.#child.kill('SIGKILL');
      return;
    }
    const transcript = Buffer.from(JSON.stringify({
      version: SUPERVISOR_PROTOCOL_VERSION, supervisorIdentity: this.#identity,
      pid: identity.supervisorPid, nonce,
    }));
    const signature = Buffer.from(proof.data.signature, 'base64');
    if (!signature.length || signature.toString('base64') !== proof.data.signature || !verify(null, transcript, this.#publicKey, signature)) {
      this.#fail(new SupervisorProcessError('protocol_violation'));
      this.#child.kill('SIGKILL');
      return;
    }
    this.#challengeProofVerified = true;
    try {
      this.#child.send({ type: 'supervisor.challenge_ack', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
        supervisorIdentity: this.#identity, nonce }, (error) => {
        if (error) this.#fail(new SupervisorProcessError('send_failed'));
      });
    } catch {
      this.#fail(new SupervisorProcessError('send_failed'));
      this.#child.kill('SIGKILL');
    }
  }

  #fail(error: Error): void {
    clearTimeout(this.#startupTimeout);
    clearTimeout(this.#probeTimeout);
    this.#probeTimeout = undefined;
    this.#probeRequestId = undefined;
    this.#rejectProbe?.(error);
    this.#resolveProbe = undefined;
    this.#rejectProbe = undefined;
    clearTimeout(this.#executionTimeout);
    this.#executionTimeout = undefined;
    this.#executionRequestId = undefined;
    this.#executionOperation = undefined;
    this.#rejectExecution?.(error);
    this.#resolveExecution = undefined;
    this.#rejectExecution = undefined;
    if (!this.#readySettled) {
      this.#readySettled = true;
      this.#rejectReady(error);
    }
  }
}


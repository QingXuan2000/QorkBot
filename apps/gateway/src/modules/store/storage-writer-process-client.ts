import { fork, type ChildProcess } from 'node:child_process';
import type { StorageWriteRequest } from './async-writer-protocol.js';
import { StorageWriteCommandQueue, type StorageWriteCommandTransport } from './storage-write-command-queue.js';
import type { WalCheckpointResult } from './sqlite-store.js';

export class StorageWriterProcessError extends Error {
  constructor(message: string, readonly outcome: 'rejected' | 'unknown' = 'unknown', readonly remoteErrorName?: string,
    readonly remoteErrorCode?: string, readonly remoteErrorStatus?: number, readonly operationId?: string) {
    super(message);
    this.name = 'StorageWriterProcessError';
  }
}

export interface StorageWriterProcessClientOptions {
  entry: string;
  args?: string[];
  execArgv?: string[];
  startupData?: unknown;
  validateFrame(frame: string): StorageWriteRequest;
  expectedSchemaVersion?: number;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  maxItems?: number;
  maxBytes?: number;
  maxConcurrentWrites?: number;
  onCommitted?: (eventCursor: { dataEpoch: string; eventId: number }) => void;
  /** Called once when the child can no longer safely accept writes. */
  onFailure?: (error: StorageWriterProcessError) => void;
}

type PendingResponse = { resolve(frame: string): void; reject(error: Error): void; operationId: string };
type PendingControl = { resolve(value: WalCheckpointResult): void; reject(error: Error): void };
type PendingBackup = { resolve(pages: number): void; reject(error: Error): void };

/** Owns one child Writer and serializes bounded command IPC to it. */
export class StorageWriterProcessClient implements StorageWriteCommandTransport {
  readonly #options: StorageWriterProcessClientOptions;
  readonly #queue: StorageWriteCommandQueue;
  readonly #pending = new Map<number, PendingResponse>();
  readonly #pendingControls = new Map<number, PendingControl>();
  readonly #pendingBackups = new Map<number, PendingBackup>();
  #child: ChildProcess | undefined;
  #nextId = 1;
  #state: 'created' | 'starting' | 'ready' | 'closing' | 'closed' | 'failed' = 'created';
  #failure: Error | undefined;
  #failureNotified = false;
  #readyResolve: (() => void) | undefined;
  #readyReject: ((error: Error) => void) | undefined;
  #stoppedResolve: (() => void) | undefined;
  #closePromise: Promise<void> | undefined;
  #exitStatus: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  #exitResolve!: () => void;
  readonly #exitPromise: Promise<void>;

  constructor(options: StorageWriterProcessClientOptions) {
    for (const [label, value] of [['startupTimeoutMs', options.startupTimeoutMs], ['shutdownTimeoutMs', options.shutdownTimeoutMs]] as const) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new RangeError(`${label} must be a positive integer.`);
    }
    this.#options = options;
    this.#exitPromise = new Promise<void>((resolve) => { this.#exitResolve = resolve; });
    this.#queue = new StorageWriteCommandQueue(this, {
      maxItems: options.maxItems,
      maxBytes: options.maxBytes,
      maxConcurrent: options.maxConcurrentWrites,
      onCommitted: options.onCommitted,
    });
  }

  get state(): 'created' | 'starting' | 'ready' | 'closing' | 'closed' | 'failed' {
    return this.#state;
  }

  get diagnostics() {
    return { state: this.#state, queue: this.#queue.diagnostics, inFlight: this.#pending.size + this.#pendingControls.size + this.#pendingBackups.size } as const;
  }

  waitForExit(timeoutMs = this.#options.shutdownTimeoutMs ?? 10_000): Promise<void> {
    return withTimeout(this.#exitPromise, timeoutMs, 'storage_writer_exit_timeout');
  }

  get queue(): StorageWriteCommandQueue { return this.#queue; }

  checkpointWal(mode: 'PASSIVE' | 'TRUNCATE'): Promise<WalCheckpointResult> {
    if (this.#state !== 'ready' || !this.#child?.connected) {
      return Promise.reject(this.#failure ?? new StorageWriterProcessError('storage_writer_not_ready', 'rejected'));
    }
    if (!Number.isSafeInteger(this.#nextId) || this.#nextId < 1) {
      return Promise.reject(new StorageWriterProcessError('storage_writer_request_id_exhausted', 'rejected'));
    }
    const id = this.#nextId++;
    return new Promise<WalCheckpointResult>((resolve, reject) => {
      this.#pendingControls.set(id, { resolve, reject });
      this.#child!.send({ type: 'checkpoint_wal', id, mode }, (error) => {
        if (!error) return;
        this.#pendingControls.delete(id);
        const failure = new StorageWriterProcessError(`storage_writer_checkpoint_ipc_failed: ${error.message}`);
        this.#fail(failure);
        reject(failure);
      });
    });
  }

  backupTo(destination: string): Promise<number> {
    if (this.#state !== 'ready' || !this.#child?.connected) {
      return Promise.reject(this.#failure ?? new StorageWriterProcessError('storage_writer_not_ready', 'rejected'));
    }
    if (!Number.isSafeInteger(this.#nextId) || this.#nextId < 1) {
      return Promise.reject(new StorageWriterProcessError('storage_writer_request_id_exhausted', 'rejected'));
    }
    const id = this.#nextId++;
    return new Promise<number>((resolve, reject) => {
      this.#pendingBackups.set(id, { resolve, reject });
      this.#child!.send({ type: 'backup_to', id, destination }, (error) => {
        if (!error) return;
        this.#pendingBackups.delete(id);
        const failure = new StorageWriterProcessError(`storage_writer_backup_ipc_failed: ${error.message}`);
        this.#fail(failure);
        reject(failure);
      });
    });
  }

  validateFrame(frame: string): StorageWriteRequest {
    return this.#options.validateFrame(frame);
  }

  async start(): Promise<void> {
    if (this.#state !== 'created') throw new Error('Storage Writer process can only be started once.');
    this.#state = 'starting';
    const child = fork(this.#options.entry, this.#options.args ?? [], {
      execArgv: this.#options.execArgv,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    this.#child = child;
    const ready = new Promise<void>((resolve, reject) => {
      this.#readyResolve = resolve;
      this.#readyReject = reject;
    });
    child.on('message', (message: unknown) => this.#handleMessage(message));
    child.on('error', (error) => this.#fail(new StorageWriterProcessError(`Storage Writer process error: ${error.message}`)));
    child.once('exit', (code, signal) => this.#handleExit(code, signal));
    if (this.#options.startupData !== undefined) {
      child.send({ type: 'init', payload: this.#options.startupData }, (error) => {
        if (error) this.#fail(new StorageWriterProcessError(`storage_writer_init_ipc_failed: ${error.message}`, 'rejected'));
      });
    }
    try {
      await withTimeout(ready, this.#options.startupTimeoutMs ?? 10_000, 'storage_writer_start_timeout');
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error('storage_writer_start_failed'));
      await this.#terminate(child);
      throw this.#failure;
    } finally {
      this.#readyResolve = undefined;
      this.#readyReject = undefined;
    }
  }

  submitFrame(frame: string, options: { signal?: AbortSignal } = {}): Promise<string> {
    if (this.#state !== 'ready') {
      return Promise.reject(this.#failure ?? new StorageWriterProcessError('storage_writer_not_ready', 'rejected'));
    }
    return this.#queue.submitFrame(frame, options);
  }

  executeFrame(frame: string): Promise<string> {
    if ((this.#state !== 'ready' && this.#state !== 'closing') || !this.#child?.connected) {
      return Promise.reject(new StorageWriterProcessError('storage_writer_unavailable_before_dispatch', 'rejected'));
    }
    if (!Number.isSafeInteger(this.#nextId) || this.#nextId < 1) {
      return Promise.reject(new StorageWriterProcessError('storage_writer_request_id_exhausted', 'rejected'));
    }
    let request: StorageWriteRequest;
    try { request = this.validateFrame(frame); }
    catch (error) { return Promise.reject(error instanceof Error ? error : new Error('storage_writer_invalid_request')); }
    const id = this.#nextId++;
    return new Promise<string>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, operationId: request.operationId });
      this.#child!.send({ type: 'write_frame', id, frame }, (error) => {
        if (!error) return;
        this.#pending.delete(id);
        const failure = new StorageWriterProcessError(`storage_writer_ipc_send_failed: ${error.message}`, 'unknown', undefined, undefined, undefined, request.operationId);
        this.#fail(failure);
        reject(failure);
      });
    });
  }

  close(): Promise<void> {
    if (this.#state === 'starting') return Promise.reject(new Error('Cannot close a Storage Writer process during startup.'));
    // Shutdown can be requested by both lifecycle teardown and failure handling.
    // Only one caller may send stop and own the stopped acknowledgement.
    return this.#closePromise ??= this.#close();
  }

  async #close(): Promise<void> {
    if (this.#state === 'closed') return;
    if (this.#state === 'created') {
      this.#state = 'closed';
      await this.#queue.close();
      return;
    }
    if (this.#state === 'starting') throw new Error('Cannot close a Storage Writer process during startup.');
    if (this.#state === 'failed') {
      await this.#queue.close();
      await this.#terminate(this.#child);
      this.#state = 'closed';
      return;
    }
    this.#state = 'closing';
    const child = this.#child;
    const drained = this.#queue.close();
    const shutdownTimeoutMs = this.#options.shutdownTimeoutMs ?? 10_000;
    try {
      await withTimeout(drained, shutdownTimeoutMs, 'storage_writer_drain_timeout');
    } catch (error) {
      await this.#terminate(child);
      await drained.catch(() => {});
      this.#state = 'closed';
      throw error;
    }
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.#state = 'closed';
      return;
    }
    const stopped = new Promise<void>((resolve) => { this.#stoppedResolve = resolve; });
    try {
      child.send({ type: 'stop' });
      await withTimeout(stopped, shutdownTimeoutMs, 'storage_writer_stop_timeout');
      await this.#waitForExit(child, shutdownTimeoutMs);
      if (this.#exitStatus?.code !== 0 || this.#exitStatus.signal !== null) {
        throw new StorageWriterProcessError('storage_writer_did_not_exit_cleanly');
      }
    } catch (error) {
      await this.#terminate(child);
      throw error;
    } finally {
      this.#stoppedResolve = undefined;
      this.#state = 'closed';
    }
  }

  #handleMessage(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    const message = value as Record<string, unknown>;
    if ((message.type === 'backup_to.result' || message.type === 'backup_to.error') && Number.isSafeInteger(message.id)) {
      const id = Number(message.id);
      const waiter = this.#pendingBackups.get(id);
      if (!waiter) return;
      this.#pendingBackups.delete(id);
      if (message.type === 'backup_to.error') {
        waiter.reject(new StorageWriterProcessError(typeof message.error === 'string' ? message.error : 'storage_writer_backup_failed', 'rejected'));
      } else if (Number.isSafeInteger(message.pages) && Number(message.pages) >= 0) {
        waiter.resolve(Number(message.pages));
      } else {
        waiter.reject(new StorageWriterProcessError('storage_writer_invalid_backup_response', 'rejected'));
      }
      return;
    }
    if ((message.type === 'checkpoint_wal.result' || message.type === 'checkpoint_wal.error')
      && Number.isSafeInteger(message.id)) {
      const id = Number(message.id);
      const waiter = this.#pendingControls.get(id);
      if (!waiter) return;
      this.#pendingControls.delete(id);
      if (message.type === 'checkpoint_wal.error') {
        waiter.reject(new StorageWriterProcessError(typeof message.error === 'string' ? message.error : 'storage_writer_checkpoint_failed'));
        return;
      }
      const result = message.result as Partial<WalCheckpointResult> | undefined;
      if (result && ['busy', 'logPages', 'checkpointedPages', 'walBytes'].every((key) => Number.isSafeInteger(result[key as keyof WalCheckpointResult]))) {
        waiter.resolve(result as WalCheckpointResult);
      } else {
        waiter.reject(new StorageWriterProcessError('storage_writer_invalid_checkpoint_response', 'rejected'));
      }
      return;
    }
    if (message.type === 'startup.error') {
      const error = new StorageWriterProcessError(typeof message.error === 'string' ? message.error : 'storage_writer_start_failed', 'rejected');
      this.#readyReject?.(error);
      this.#fail(error);
      return;
    }
    if (message.type === 'ready') {
      if (this.#options.expectedSchemaVersion !== undefined
        && message.schemaVersion !== this.#options.expectedSchemaVersion) {
        const error = new StorageWriterProcessError('storage_writer_schema_version_mismatch', 'rejected');
        this.#readyReject?.(error);
        this.#fail(error);
        return;
      }
      if (this.#state !== 'starting') return;
      this.#state = 'ready';
      this.#readyResolve?.();
      return;
    }
    if (message.type === 'stopped') {
      this.#stoppedResolve?.();
      return;
    }
    if (!Number.isSafeInteger(message.id)) return;
    const waiter = this.#pending.get(Number(message.id));
    if (!waiter) return;
    this.#pending.delete(Number(message.id));
    if (message.type === 'storage.result' && typeof message.frame === 'string') {
      waiter.resolve(message.frame);
    } else if (message.type === 'storage.error' && typeof message.error === 'string') {
      const outcome = message.outcome === 'rejected' ? 'rejected' : 'unknown';
      const error = new StorageWriterProcessError(message.error, outcome,
        typeof message.errorName === 'string' ? message.errorName.slice(0, 100) : undefined,
        typeof message.errorCode === 'string' ? message.errorCode.slice(0, 100) : undefined,
        Number.isSafeInteger(message.errorStatus) ? Number(message.errorStatus) : undefined, waiter.operationId);
      waiter.reject(error);
      if (outcome === 'unknown') this.#fail(error);
    } else {
      const error = new StorageWriterProcessError('storage_writer_invalid_response', 'unknown', undefined, undefined, undefined, waiter.operationId);
      waiter.reject(error);
      this.#fail(error);
    }
  }

  #handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.#exitStatus = { code, signal };
    this.#exitResolve();
    const operationId = this.#pending.values().next().value?.operationId as string | undefined;
    const error = new StorageWriterProcessError(`storage_writer_exited (code=${code}, signal=${signal})`, 'unknown', undefined, undefined, undefined, operationId);
    if (this.#state === 'starting') this.#readyReject?.(error);
    if (this.#state !== 'closing' && this.#state !== 'closed') this.#fail(error);
    for (const waiter of this.#pending.values()) waiter.reject(new StorageWriterProcessError(error.message, 'unknown', undefined, undefined, undefined, waiter.operationId));
    this.#pending.clear();
    for (const waiter of this.#pendingControls.values()) waiter.reject(error);
    this.#pendingControls.clear();
    for (const waiter of this.#pendingBackups.values()) waiter.reject(error);
    this.#pendingBackups.clear();
  }

  #fail(error: Error): void {
    if (this.#state === 'closed' || this.#state === 'closing') return;
    if (this.#state === 'failed') return;
    this.#failure = error;
    this.#state = 'failed';
    this.#readyReject?.(error);
    this.#queue.failClosed(new StorageWriterProcessError('storage_writer_failed_closed', 'rejected', undefined, undefined, undefined,
      error instanceof StorageWriterProcessError ? error.operationId : undefined));
    if (!this.#failureNotified) {
      this.#failureNotified = true;
      try {
        this.#options.onFailure?.(error instanceof StorageWriterProcessError
          ? error
          : new StorageWriterProcessError(`Storage Writer failed: ${error.message}`));
      } catch {
        // A supervisor callback must not hide the original Writer failure.
      }
    }
  }

  async #terminate(child: ChildProcess | undefined): Promise<void> {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    try { await this.#waitForExit(child, 1_000); return; } catch { /* Escalate after the grace period. */ }
    child.kill('SIGKILL');
    await this.#waitForExit(child, 1_000);
  }

  async #waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await withTimeout(new Promise<void>((resolve) => child.once('exit', () => resolve())), timeoutMs, 'storage_writer_exit_timeout');
  }
}

export interface StorageWriterProcessSupervisorOptions extends Omit<StorageWriterProcessClientOptions, 'onFailure'> {
  recoveryTimeoutMs?: number;
  onAvailabilityChange?: (available: boolean) => void;
  onFatal?: (error: StorageWriterProcessError) => void;
}

/**
 * Keeps one bounded Gateway write queue stable while replacing a failed Writer process.
 * A dispatched command is replayed with its exact frame and operation ID only after the
 * previous Writer has exited; the transactional commit ledger decides whether to apply
 * or replay the result.
 */
export class StorageWriterProcessSupervisor implements StorageWriteCommandTransport {
  readonly #options: StorageWriterProcessSupervisorOptions;
  readonly #queue: StorageWriteCommandQueue;
  #current: StorageWriterProcessClient;
  #recovering: Promise<void> | undefined;
  #closing = false;
  #closed = false;
  #fatal = false;
  #hasStarted = false;

  constructor(options: StorageWriterProcessSupervisorOptions) {
    if (options.recoveryTimeoutMs !== undefined
      && (!Number.isSafeInteger(options.recoveryTimeoutMs) || options.recoveryTimeoutMs < 1)) {
      throw new RangeError('recoveryTimeoutMs must be a positive integer.');
    }
    this.#options = options;
    this.#current = this.#createClient();
    this.#queue = new StorageWriteCommandQueue(this, {
      onCommitted: options.onCommitted,
      maxConcurrent: options.maxConcurrentWrites,
    });
  }

  get queue(): StorageWriteCommandQueue { return this.#queue; }
  get state(): 'created' | 'starting' | 'ready' | 'closing' | 'closed' | 'failed' {
    return this.#current.state;
  }
  get diagnostics() {
    return { state: this.state, queue: this.#queue.diagnostics, recovering: this.#recovering !== undefined,
      fatal: this.#fatal } as const;
  }

  validateFrame(frame: string): StorageWriteRequest {
    return this.#options.validateFrame(frame);
  }

  async start(): Promise<void> {
    if (this.#closed || this.#closing) throw new StorageWriterProcessError('storage_writer_supervisor_closed', 'rejected');
    await this.#current.start();
    this.#hasStarted = true;
    this.#setAvailable(true);
  }

  async executeFrame(frame: string): Promise<string> {
    if (this.#closed || this.#closing || this.#fatal) {
      throw new StorageWriterProcessError('storage_writer_supervisor_unavailable', 'rejected');
    }
    this.validateFrame(frame);
    const dispatchedClient = this.#current;
    try {
      return await dispatchedClient.executeFrame(frame);
    } catch (error) {
      const retryable = error instanceof StorageWriterProcessError
        && (error.outcome === 'unknown' || error.message === 'storage_writer_unavailable_before_dispatch');
      if (!retryable) throw error;
      await this.#recoverClient(dispatchedClient, error);
      if (this.#fatal || this.#closing || this.#closed) {
        throw new StorageWriterProcessError('storage_writer_recovery_unavailable', 'unknown',
          undefined, undefined, undefined, this.#operationId(frame));
      }
      try {
        return await this.#current.executeFrame(frame);
      } catch (replayError) {
        if (replayError instanceof StorageWriterProcessError && replayError.outcome === 'unknown') this.#markFatal(replayError);
        throw replayError;
      }
    }
  }

  async checkpointWal(mode: 'PASSIVE' | 'TRUNCATE'): Promise<WalCheckpointResult> {
    if (this.#recovering) await this.#recovering;
    return this.#current.checkpointWal(mode);
  }

  async backupTo(destination: string): Promise<number> {
    if (this.#recovering) await this.#recovering;
    return this.#current.backupTo(destination);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closing = true;
    const errors: Error[] = [];
    try { await this.#queue.close(); } catch (error) { errors.push(asError(error)); }
    try { await this.#recovering; } catch (error) { errors.push(asError(error)); }
    try { await this.#current.close(); } catch (error) { errors.push(asError(error)); }
    this.#closed = true;
    if (errors.length) throw new AggregateError(errors, 'Storage Writer supervisor shutdown failed.');
  }

  #createClient(): StorageWriterProcessClient {
    const { onAvailabilityChange: _availability, onFatal: _fatal, recoveryTimeoutMs: _timeout,
      onCommitted: _committed, ...clientOptions } = this.#options;
    let client!: StorageWriterProcessClient;
    client = new StorageWriterProcessClient({
      ...clientOptions,
      onFailure: (error) => this.#handleFailure(client, error),
    });
    return client;
  }

  #handleFailure(client: StorageWriterProcessClient, error: StorageWriterProcessError): void {
    if (!this.#hasStarted || this.#closing || this.#closed || this.#fatal) return;
    this.#setAvailable(false);
    void this.#recoverClient(client, error).catch(() => {});
  }

  #recoverClient(client: StorageWriterProcessClient, cause: Error): Promise<void> {
    if (this.#recovering) return this.#recovering;
    if (this.#current !== client) return Promise.resolve();
    if (this.#closing || this.#closed || this.#fatal) {
      return Promise.reject(new StorageWriterProcessError('storage_writer_supervisor_unavailable', 'rejected'));
    }
    let wrapped!: Promise<void>;
    const recovery = (async () => {
      const timeout = this.#options.recoveryTimeoutMs ?? 10_000;
      try { await client.waitForExit(timeout); }
      catch {
        // Never open a replacement Store while the previous writer might still own it.
        await client.close();
        await client.waitForExit(timeout);
      }
      await client.close();
      if (this.#fatal) throw new StorageWriterProcessError('storage_writer_supervisor_unavailable', 'rejected');
      if (this.#closing || this.#closed) throw new StorageWriterProcessError('storage_writer_supervisor_closing', 'rejected');
      const replacement = this.#createClient();
      await replacement.start();
      if (this.#fatal) {
        await replacement.close();
        throw new StorageWriterProcessError('storage_writer_supervisor_unavailable', 'rejected');
      }
      if (this.#closing || this.#closed) {
        await replacement.close();
        throw new StorageWriterProcessError('storage_writer_supervisor_closing', 'rejected');
      }
      this.#current = replacement;
      this.#setAvailable(true);
    })();
    wrapped = recovery.catch((error) => {
      this.#markFatal(error instanceof Error ? error : cause);
      throw error;
    }).finally(() => {
      if (this.#recovering === wrapped) this.#recovering = undefined;
    });
    this.#recovering = wrapped;
    return wrapped;
  }

  #operationId(frame: string): string | undefined {
    try { return this.validateFrame(frame).operationId; } catch { return undefined; }
  }

  #setAvailable(available: boolean): void {
    try { this.#options.onAvailabilityChange?.(available); } catch { /* Availability reporting cannot alter Writer state. */ }
  }

  #markFatal(error: unknown): void {
    if (this.#fatal) return;
    this.#fatal = true;
    this.#setAvailable(false);
    const failure = error instanceof StorageWriterProcessError ? error
      : new StorageWriterProcessError('Storage Writer recovery failed: ' + (error instanceof Error ? error.message : 'unknown failure'));
    try { this.#options.onFatal?.(failure); } catch { /* Preserve the original storage failure. */ }
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error('Storage Writer shutdown failed.');
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

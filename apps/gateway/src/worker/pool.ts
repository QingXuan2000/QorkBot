import { randomUUID } from 'node:crypto';
import { WorkerProcessClient, WorkerProcessError, type WorkerProcessClientOptions } from './client.js';
import type { NativeMessage } from './protocol.js';

interface WorkerSlot {
  client: WorkerProcessClient;
  leased: boolean;
  idleTimer?: NodeJS.Timeout;
}

interface AcquireWaiter {
  signal?: AbortSignal;
  settled: boolean;
  resolve(lease: WorkerLease): void;
  reject(error: Error): void;
  onAbort?: () => void;
}

export interface WorkerPoolOptions extends Omit<WorkerProcessClientOptions, 'workerIdentity'> {
  maxWorkers?: number;
  maxQueuedAcquires?: number;
  idleTimeoutMs?: number;
  onWorkerLost?: (workerIdentity: string, error: Error) => void;
}

export class WorkerPoolError extends Error {
  constructor(readonly code: 'pool_closed' | 'queue_full' | 'worker_active' | 'lease_released' | 'acquire_aborted') {
    super(code);
    this.name = 'WorkerPoolError';
  }
}

export interface WorkerLease {
  readonly workerIdentity: string;
  readonly supervisorIdentity: import('../supervisor/client.js').SupervisorProcessIdentity;
  runIsolationProbe(): Promise<import('../supervisor/evidence.js').SignedSupervisorProbeReport>;
  interruptBash?(executionId: string): void;
  request(message: NativeMessage): Promise<NativeMessage>;
  release(): void;
}

export class WorkerPool {
  readonly #slots = new Map<string, WorkerSlot>();
  readonly #waiters: AcquireWaiter[] = [];
  readonly #maxWorkers: number;
  readonly #maxQueuedAcquires: number;
  readonly #idleTimeoutMs: number;
  #closed = false;
  #draining = false;

  constructor(private readonly options: WorkerPoolOptions) {
    this.#maxWorkers = options.maxWorkers ?? 4;
    this.#maxQueuedAcquires = options.maxQueuedAcquires ?? 64;
    this.#idleTimeoutMs = options.idleTimeoutMs ?? 60_000;
    if (![this.#maxWorkers, this.#maxQueuedAcquires, this.#idleTimeoutMs].every(Number.isSafeInteger)
      || this.#maxWorkers < 1 || this.#maxQueuedAcquires < 0 || this.#idleTimeoutMs < 1) {
      throw new RangeError('Worker pool limits must be valid positive integers.');
    }
  }

  get size(): number { return this.#slots.size; }
  get activeCount(): number { return [...this.#slots.values()].filter((slot) => slot.leased).length; }
  get queuedCount(): number { return this.#waiters.filter((waiter) => !waiter.settled).length; }

  acquire(signal?: AbortSignal): Promise<WorkerLease> {
    if (this.#closed) return Promise.reject(new WorkerPoolError('pool_closed'));
    if (signal?.aborted) return Promise.reject(new WorkerPoolError('acquire_aborted'));
    if (this.queuedCount >= this.#maxQueuedAcquires && this.#idleSlots().length === 0 && this.#slots.size >= this.#maxWorkers) {
      return Promise.reject(new WorkerPoolError('queue_full'));
    }
    return new Promise<WorkerLease>((resolve, reject) => {
      const waiter: AcquireWaiter = { signal, settled: false, resolve, reject };
      waiter.onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        reject(new WorkerPoolError('acquire_aborted'));
        this.#scheduleDrain();
      };
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      this.#waiters.push(waiter);
      this.#scheduleDrain();
    });
  }

  async runIsolationProbe(signal?: AbortSignal): Promise<import('../supervisor/evidence.js').SignedSupervisorProbeReport> {
    const lease = await this.acquire(signal);
    try { return await lease.runIsolationProbe(); }
    finally { try { lease.release(); } catch { /* a failed probe may already have retired its Worker */ } }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    if ([...this.#slots.values()].some((slot) => slot.leased || slot.client.hasActiveExecution)) {
      throw new WorkerPoolError('worker_active');
    }
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) this.#settleReject(waiter, new WorkerPoolError('pool_closed'));
    const slots = [...this.#slots.entries()];
    this.#slots.clear();
    await Promise.all(slots.map(async ([, slot]) => {
      clearTimeout(slot.idleTimer);
      await slot.client.close();
    }));
  }

  #scheduleDrain(): void {
    if (this.#draining || this.#closed) return;
    this.#draining = true;
    void this.#drain();
  }

  async #drain(): Promise<void> {
    try {
      while (!this.#closed && this.queuedCount > 0) {
        this.#retireUnreadyIdleSlots();
        const waiter = this.#waiters.shift()!;
        if (waiter.settled || waiter.signal?.aborted) {
          this.#settleReject(waiter, new WorkerPoolError('acquire_aborted'));
          continue;
        }
        let slot = this.#takeIdleSlot();
        if (!slot && this.#slots.size < this.#maxWorkers) {
          try { slot = await this.#createSlot(); }
          catch (error) {
            this.#settleReject(waiter, error instanceof Error ? error : new WorkerProcessError('worker_not_ready'));
            continue;
          }
        }
        if (!slot) {
          this.#waiters.unshift(waiter);
          break;
        }
        if (waiter.settled || waiter.signal?.aborted) {
          slot.leased = false;
          this.#settleReject(waiter, new WorkerPoolError('acquire_aborted'));
          this.#scheduleIdleRetirement(slot);
          this.#scheduleDrain();
          continue;
        }
        this.#settleResolve(waiter, this.#lease(slot));
      }
    } finally {
      this.#draining = false;
      if (!this.#closed && this.queuedCount > 0
        && (this.#idleSlots().length > 0 || this.#slots.size < this.#maxWorkers)) this.#scheduleDrain();
    }
  }

  #takeIdleSlot(): WorkerSlot | undefined {
    const slot = this.#idleSlots()[0];
    if (!slot) return undefined;
    clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
    slot.leased = true;
    return slot;
  }

  #idleSlots(): WorkerSlot[] {
    return [...this.#slots.values()].filter((slot) => !slot.leased
      && slot.client.isReady && !slot.client.hasActiveExecution);
  }

  #retireUnreadyIdleSlots(): void {
    for (const [workerIdentity, slot] of this.#slots) {
      if (slot.leased || slot.client.isReady) continue;
      clearTimeout(slot.idleTimer);
      this.#slots.delete(workerIdentity);
      this.options.onWorkerLost?.(workerIdentity, new WorkerProcessError('worker_exited'));
      void slot.client.close();
    }
  }

  async #createSlot(): Promise<WorkerSlot> {
    const workerIdentity = randomUUID();
    const client = new WorkerProcessClient({ ...this.options, workerIdentity });
    const slot: WorkerSlot = { client, leased: true };
    this.#slots.set(workerIdentity, slot);
    try { await client.ready(); }
    catch (error) {
      this.#slots.delete(workerIdentity);
      await client.close();
      throw error;
    }
    return slot;
  }

  #settleResolve(waiter: AcquireWaiter, lease: WorkerLease): void {
    if (waiter.settled) return;
    waiter.settled = true;
    if (waiter.onAbort) waiter.signal?.removeEventListener('abort', waiter.onAbort);
    waiter.resolve(lease);
  }

  #settleReject(waiter: AcquireWaiter, error: Error): void {
    if (waiter.settled) return;
    waiter.settled = true;
    if (waiter.onAbort) waiter.signal?.removeEventListener('abort', waiter.onAbort);
    waiter.reject(error);
  }

  #scheduleIdleRetirement(slot: WorkerSlot): void {
    if (this.queuedCount > 0) {
      this.#scheduleDrain();
      return;
    }
    const workerIdentity = slot.client.workerIdentity;
    slot.idleTimer = setTimeout(() => {
      if (slot.leased || slot.client.hasActiveExecution) return;
      this.#slots.delete(workerIdentity);
      void slot.client.close();
      this.#scheduleDrain();
    }, this.#idleTimeoutMs);
    slot.idleTimer.unref();
  }

  #lease(slot: WorkerSlot): WorkerLease {
    const workerIdentity = slot.client.workerIdentity;
    let released = false;
    const supervisorIdentity = slot.client.supervisorIdentity;
    if (!supervisorIdentity) throw new WorkerProcessError('worker_not_ready');
    return {
      workerIdentity,
      supervisorIdentity,
      runIsolationProbe: async () => {
        if (released || !slot.leased) throw new WorkerPoolError('lease_released');
        try { return await slot.client.runIsolationProbe(); }
        catch (error) {
          if (!slot.client.isReady) {
            this.#slots.delete(workerIdentity);
            slot.leased = false;
            this.options.onWorkerLost?.(workerIdentity, error instanceof Error ? error : new Error('worker_lost'));
            void slot.client.close();
            this.#scheduleDrain();
          }
          throw error;
        }
      },
      interruptBash: (executionId) => {
        if (!released && slot.leased) slot.client.interruptBash(executionId);
      },
      request: async (message) => {
        if (released || !slot.leased) throw new WorkerPoolError('lease_released');
        if (message.workerIdentity !== workerIdentity) throw new WorkerProcessError('protocol_violation');
        try { return await slot.client.request(message); }
        catch (error) {
          if (!slot.client.isReady) {
            this.#slots.delete(workerIdentity);
            slot.leased = false;
            this.options.onWorkerLost?.(workerIdentity, error instanceof Error ? error : new Error('worker_lost'));
            void slot.client.close();
            this.#scheduleDrain();
          }
          throw error;
        }
      },
      release: () => {
        if (released || !slot.leased) throw new WorkerPoolError('lease_released');
        if (!slot.client.isReady) {
          this.#slots.delete(workerIdentity);
          slot.leased = false;
          released = true;
          void slot.client.close();
          this.#scheduleDrain();
          throw new WorkerProcessError('worker_not_ready');
        }
        if (slot.client.hasActiveExecution) throw new WorkerPoolError('worker_active');
        slot.leased = false;
        released = true;
        this.#scheduleIdleRetirement(slot);
      },
    };
  }
}

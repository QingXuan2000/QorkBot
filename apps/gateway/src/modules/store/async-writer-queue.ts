export type StorageWritePriority = 'critical' | 'streaming' | 'background';

export interface AsyncStorageWriteQueueOptions<Request, Result> {
  execute(request: Request): Promise<Result> | Result;
  sizeOf(request: Request): number;
  maxItems?: number;
  maxBytes?: number;
  maxConcurrent?: number;
}

export interface AsyncStorageWriteOptions {
  priority: StorageWritePriority;
  signal?: AbortSignal;
}

interface PendingWrite<Request, Result> {
  request: Request;
  priority: StorageWritePriority;
  bytes: number;
  resolve(value: Result): void;
  reject(error: Error): void;
  signal?: AbortSignal;
  abortListener?: () => void;
  callerDetached: boolean;
}

export class StorageWriteQueueFullError extends Error {
  constructor() {
    super('storage_queue_full');
    this.name = 'StorageWriteQueueFullError';
  }
}

export class StorageWriteQueueClosedError extends Error {
  constructor() {
    super('storage_queue_closed');
    this.name = 'StorageWriteQueueClosedError';
  }
}

/**
 * Bounded scheduler for validated storage commands.
 *
 * The active command is never interrupted. Critical commands are selected
 * before streaming work. Background work gets one dispatch after each sixteen
 * streaming dispatches. Each class remains FIFO. Aborting a queued
 * command removes it; aborting an active command only detaches its caller while
 * the command continues to a definite result.
 */
export class AsyncStorageWriteQueue<Request, Result> {
  readonly #execute: (request: Request) => Promise<Result> | Result;
  readonly #sizeOf: (request: Request) => number;
  readonly #maxItems: number;
  readonly #maxBytes: number;
  readonly #maxConcurrent: number;
  readonly #pending: PendingWrite<Request, Result>[] = [];
  readonly #idleWaiters: Array<() => void> = [];
  readonly #active = new Set<PendingWrite<Request, Result>>();
  #streamingSinceBackground = 0;
  #streamingDispatchScheduled = false;
  #items = 0;
  #bytes = 0;
  #closed = false;

  constructor(options: AsyncStorageWriteQueueOptions<Request, Result>) {
    this.#execute = options.execute;
    this.#sizeOf = options.sizeOf;
    this.#maxItems = options.maxItems ?? 64;
    this.#maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
    this.#maxConcurrent = options.maxConcurrent ?? 1;
    if (!Number.isSafeInteger(this.#maxItems) || this.#maxItems < 1) throw new RangeError('maxItems must be a positive integer.');
    if (!Number.isSafeInteger(this.#maxBytes) || this.#maxBytes < 1) throw new RangeError('maxBytes must be a positive integer.');
    if (!Number.isSafeInteger(this.#maxConcurrent) || this.#maxConcurrent < 1) throw new RangeError('maxConcurrent must be a positive integer.');
  }

  get diagnostics(): Readonly<{ active: boolean; activeCount: number; queued: number; items: number; bytes: number; closed: boolean }> {
    return { active: this.#active.size > 0, activeCount: this.#active.size, queued: this.#pending.length, items: this.#items, bytes: this.#bytes, closed: this.#closed };
  }

  submit(request: Request, options: AsyncStorageWriteOptions): Promise<Result> {
    if (this.#closed) return Promise.reject(new StorageWriteQueueClosedError());
    const bytes = this.#sizeOf(request);
    if (!Number.isSafeInteger(bytes) || bytes < 1) return Promise.reject(new RangeError('Storage write size must be a positive integer.'));
    if (bytes > this.#maxBytes || this.#items >= this.#maxItems || this.#bytes + bytes > this.#maxBytes) {
      return Promise.reject(new StorageWriteQueueFullError());
    }
    if (options.signal?.aborted) return Promise.reject(abortError());

    return new Promise<Result>((resolve, reject) => {
      const item: PendingWrite<Request, Result> = {
        request, priority: options.priority, bytes, resolve, reject, signal: options.signal, callerDetached: false,
      };
      if (item.signal) {
        item.abortListener = () => this.#abort(item);
        item.signal.addEventListener('abort', item.abortListener, { once: true });
      }
      this.#items += 1;
      this.#bytes += bytes;
      this.#pending.push(item);
      this.#pump();
    });
  }

  async close(options: { rejectQueuedStreaming?: boolean } = {}): Promise<void> {
    this.#closed = true;
    if (options.rejectQueuedStreaming ?? true) {
      for (let index = this.#pending.length - 1; index >= 0; index -= 1) {
        const item = this.#pending[index]!;
        if (item.priority === 'critical') continue;
        this.#pending.splice(index, 1);
        this.#finish(item, new StorageWriteQueueClosedError());
      }
    }
    if (this.#items === 0) return;
    await new Promise<void>((resolve) => this.#idleWaiters.push(resolve));
  }

  /** Stops admissions and rejects every command that has not reached the writer. */
  failClosed(error: Error): void {
    this.#closed = true;
    for (let index = this.#pending.length - 1; index >= 0; index -= 1) {
      const item = this.#pending[index]!;
      this.#pending.splice(index, 1);
      this.#finish(item, error);
    }
    if (this.#items === 0) {
      for (const resolve of this.#idleWaiters.splice(0)) resolve();
    }
  }

  #abort(item: PendingWrite<Request, Result>): void {
    const pendingIndex = this.#pending.indexOf(item);
    if (pendingIndex >= 0) {
      this.#pending.splice(pendingIndex, 1);
      this.#finish(item, abortError());
      this.#pump();
      return;
    }
    if (this.#active.has(item) && !item.callerDetached) {
      item.callerDetached = true;
      this.#removeAbortListener(item);
      item.reject(abortError());
    }
  }

  #pump(streamingTurnReady = false): void {
    if (this.#active.size >= this.#maxConcurrent) return;
    const criticalIndex = this.#pending.findIndex((item) => item.priority === 'critical');
    const streamingIndex = this.#pending.findIndex((item) => item.priority === 'streaming');
    const backgroundIndex = this.#pending.findIndex((item) => item.priority === 'background');
    if (criticalIndex < 0 && this.#pending.length > 0 && !streamingTurnReady) {
      if (this.#streamingDispatchScheduled) return;
      this.#streamingDispatchScheduled = true;
      setImmediate(() => {
        this.#streamingDispatchScheduled = false;
        this.#pump(true);
      });
      return;
    }
    let index: number;
    if (criticalIndex >= 0) index = criticalIndex;
    else if (backgroundIndex >= 0 && (streamingIndex < 0 || this.#streamingSinceBackground >= 16)) {
      index = backgroundIndex;
      this.#streamingSinceBackground = 0;
    } else if (streamingIndex >= 0) {
      index = streamingIndex;
      this.#streamingSinceBackground += 1;
    } else index = backgroundIndex;
    const item = this.#pending.splice(index, 1)[0];
    if (!item) {
      if (this.#items === 0) {
        for (const resolve of this.#idleWaiters.splice(0)) resolve();
      }
      return;
    }
    this.#active.add(item);
    void Promise.resolve()
      .then(() => this.#execute(item.request))
      .then((result) => this.#finish(item, undefined, result), (error: unknown) =>
        this.#finish(item, error instanceof Error ? error : new Error('storage_write_failed')));
    this.#pump(true);
  }

  #finish(item: PendingWrite<Request, Result>, error?: Error, result?: Result): void {
    this.#removeAbortListener(item);
    this.#active.delete(item);
    this.#items -= 1;
    this.#bytes -= item.bytes;
    if (!item.callerDetached) {
      if (error) item.reject(error);
      else item.resolve(result as Result);
    }
    this.#pump();
  }

  #removeAbortListener(item: PendingWrite<Request, Result>): void {
    if (item.signal && item.abortListener) item.signal.removeEventListener('abort', item.abortListener);
    item.abortListener = undefined;
  }
}

function abortError(): Error {
  const error = new Error('The storage write caller was aborted.');
  error.name = 'AbortError';
  return error;
}

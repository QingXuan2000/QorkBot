import type { ClientResponse } from './client-transport.js';

export const MAX_SSE_PENDING_BYTES = 1_048_576;
export const MAX_SSE_DRAIN_MS = 30_000;

export class BoundedSseResponseWriter {
  readonly #pending: Array<string | undefined> = [];
  #head = 0;
  readonly #completion: Promise<void>;
  #resolveCompletion!: () => void;
  #pendingBytes = 0;
  #blocked = false;
  #ending = false;
  #closed = false;
  #drainTimer?: NodeJS.Timeout;

  constructor(private readonly response: ClientResponse, private readonly maxPendingBytes = MAX_SSE_PENDING_BYTES) {
    if (!Number.isSafeInteger(maxPendingBytes) || maxPendingBytes < 0) throw new RangeError('SSE pending byte limit must be a non-negative integer.');
    this.#completion = new Promise((resolve) => { this.#resolveCompletion = resolve; });
    response.on('drain', this.#onDrain);
    response.on('finish', this.#onFinish);
    response.on('close', this.#onClose);
    if (response.destroyed || response.writableEnded) this.#markClosed();
  }

  get pendingBytes(): number { return this.#pendingBytes; }
  get closed(): boolean { return this.#closed; }

  write(chunk: string): boolean {
    if (this.#closed || this.#ending || this.response.destroyed || this.response.writableEnded) return false;
    if (this.#blocked) {
      const bytes = Buffer.byteLength(chunk, 'utf8');
      if (this.#pendingBytes + bytes > this.maxPendingBytes) {
        this.response.destroy();
        this.#markClosed();
        return false;
      }
      this.#pending.push(chunk);
      this.#pendingBytes += bytes;
      return true;
    }
    try {
      if (!this.response.write(chunk)) this.#setBlocked();
      return true;
    } catch {
      this.response.destroy();
      this.#markClosed();
      return false;
    }
  }

  async end(): Promise<void> {
    if (this.#closed) return;
    this.#ending = true;
    this.#pump();
    await this.#completion;
  }

  #onDrain = (): void => {
    clearTimeout(this.#drainTimer);
    this.#drainTimer = undefined;
    this.#blocked = false;
    this.#pump();
  };

  #onFinish = (): void => this.#markClosed();

  #onClose = (): void => this.#markClosed();

  #pump(): void {
    if (this.#closed || this.#blocked) return;
    while (this.#head < this.#pending.length) {
      const chunk = this.#pending[this.#head]!;
      this.#pending[this.#head++] = undefined;
      this.#pendingBytes -= Buffer.byteLength(chunk, 'utf8');
      if (this.#head === this.#pending.length) {
        this.#pending.length = 0;
        this.#head = 0;
      } else if (this.#head >= 1024 && this.#head * 2 >= this.#pending.length) {
        // Compact occasionally; shifting every delta makes a slow client's
        // backlog quadratic in the number of small frames.
        this.#pending.splice(0, this.#head);
        this.#head = 0;
      }
      try {
        if (!this.response.write(chunk)) {
          this.#setBlocked();
          return;
        }
      } catch {
        this.response.destroy();
        this.#markClosed();
        return;
      }
    }
    if (this.#ending && !this.response.writableEnded) {
      try { this.response.end(); }
      catch {
        this.response.destroy();
        this.#markClosed();
      }
    }
  }

  #markClosed(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#drainTimer);
    this.#drainTimer = undefined;
    this.#pending.length = 0;
    this.#head = 0;
    this.#pendingBytes = 0;
    this.response.off('drain', this.#onDrain);
    this.response.off('finish', this.#onFinish);
    this.response.off('close', this.#onClose);
    this.#resolveCompletion();
  }

  #setBlocked(): void {
    if (this.#blocked) return;
    this.#blocked = true;
    this.#drainTimer = setTimeout(() => {
      if (this.#closed || !this.#blocked) return;
      this.response.destroy();
      this.#markClosed();
    }, MAX_SSE_DRAIN_MS);
    this.#drainTimer.unref();
  }
}

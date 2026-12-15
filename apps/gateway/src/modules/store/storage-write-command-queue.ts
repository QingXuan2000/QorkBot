import { randomUUID } from 'node:crypto';
import { AsyncStorageWriteQueue, type AsyncStorageWriteOptions } from './async-writer-queue.js';
import {
  encodeStorageWriteRequest,
  parseStorageWriteResult,
  storagePayloadSha256,
  type StorageWritePriority,
  type StorageWriteRequest,
  type StorageWriteResult,
} from './async-writer-protocol.js';

export interface StorageWriteCommandTransport {
  validateFrame(frame: string): StorageWriteRequest;
  executeFrame(frame: string): Promise<string> | string;
}

/** Preserves domain-error routing when a command crosses the Writer process boundary. */
export function isStorageWriteError(error: unknown, errorName: string): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === errorName) return true;
  return 'remoteErrorName' in error && (error as Error & { remoteErrorName?: unknown }).remoteErrorName === errorName;
}

/**
 * Validates protocol frames before admission, then serializes accepted commands
 * through the bounded scheduler and the shared transactional command processor.
 * A process/worker transport can replace the execution callback at cutover while
 * preserving this caller-facing admission contract.
 */
export class StorageWriteCommandQueue {
  readonly #queue: AsyncStorageWriteQueue<{ frame: string; operationId: string }, string>;
  readonly #transport: StorageWriteCommandTransport;
  readonly #onCommitted: (eventCursor: { dataEpoch: string; eventId: number }) => void;

  constructor(transport: StorageWriteCommandTransport, options: {
    maxItems?: number;
    maxBytes?: number;
    maxConcurrent?: number;
    executeFrame?: (frame: string) => Promise<string> | string;
    onCommitted?: (eventCursor: { dataEpoch: string; eventId: number }) => void;
  } = {}) {
    this.#transport = transport;
    this.#onCommitted = options.onCommitted ?? (() => {});
    this.#queue = new AsyncStorageWriteQueue({
      execute: async ({ frame, operationId }) => {
        const resultFrame = await (options.executeFrame ?? ((value) => this.#transport.executeFrame(value)))(frame);
        const result = parseStorageWriteResult(resultFrame);
        if (result.operationId !== operationId) throw new Error('storage_response_operation_mismatch');
        if (result.eventCursor) {
          try { this.#onCommitted(result.eventCursor); } catch { /* Notification cannot undo a committed command. */ }
        }
        return resultFrame;
      },
      sizeOf: ({ frame }) => Buffer.byteLength(frame, 'utf8'),
      maxItems: options.maxItems,
      maxBytes: options.maxBytes,
      maxConcurrent: options.maxConcurrent,
    });
  }

  get diagnostics() {
    return this.#queue.diagnostics;
  }

  submitFrame(frame: string, options: Pick<AsyncStorageWriteOptions, 'signal'> = {}): Promise<string> {
    const request = this.#transport.validateFrame(frame);
    return this.#queue.submit({ frame, operationId: request.operationId }, { priority: request.priority, ...options });
  }

  async submitCommand(
    operation: string,
    payload: unknown,
    options: { operationId?: string; priority?: StorageWritePriority; signal?: AbortSignal } = {},
  ): Promise<StorageWriteResult> {
    const request: StorageWriteRequest = {
      protocolVersion: 1,
      operationId: options.operationId ?? randomUUID(),
      operation,
      payload,
      payloadSha256: storagePayloadSha256(payload),
      priority: options.priority ?? 'critical',
    };
    return parseStorageWriteResult(await this.submitFrame(encodeStorageWriteRequest(request), options));
  }

  close(options: { rejectQueuedStreaming?: boolean } = {}): Promise<void> {
    return this.#queue.close(options);
  }

  failClosed(error: Error): void {
    this.#queue.failClosed(error);
  }

}

import { describe, expect, it, vi } from 'vitest';
import {
  AsyncStorageWriteQueue,
  StorageWriteQueueClosedError,
  StorageWriteQueueFullError,
} from '../src/modules/store/async-writer-queue.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('AsyncStorageWriteQueue', () => {
  it('serializes work and serves critical commands before queued streaming work', async () => {
    const first = deferred<void>();
    const started: string[] = [];
    const queue = new AsyncStorageWriteQueue<string, string>({
      sizeOf: (request) => request.length,
      execute: async (request) => { started.push(request); if (request === 'active') await first.promise; return request; },
    });
    const active = queue.submit('active', { priority: 'critical' });
    const stream = queue.submit('stream', { priority: 'streaming' });
    const critical = queue.submit('critical', { priority: 'critical' });
    await Promise.resolve();
    expect(started).toEqual(['active']);
    first.resolve();
    await expect(active).resolves.toBe('active');
    await expect(critical).resolves.toBe('critical');
    await expect(stream).resolves.toBe('stream');
    expect(started).toEqual(['active', 'critical', 'stream']);
    expect(queue.diagnostics).toMatchObject({ active: false, queued: 0, items: 0, bytes: 0 });
  });

  it('fills a bounded number of transport slots in admission order', async () => {
    const gates = new Map(['first', 'second', 'third'].map((name) => [name, deferred<void>()]));
    const started: string[] = [];
    const queue = new AsyncStorageWriteQueue<string, string>({
      sizeOf: (request) => request.length,
      maxConcurrent: 2,
      execute: async (request) => { started.push(request); await gates.get(request)!.promise; return request; },
    });
    const first = queue.submit('first', { priority: 'critical' });
    const second = queue.submit('second', { priority: 'critical' });
    const third = queue.submit('third', { priority: 'critical' });
    await vi.waitFor(() => expect(started).toEqual(['first', 'second']));
    expect(queue.diagnostics).toMatchObject({ active: true, activeCount: 2, queued: 1, items: 3 });

    gates.get('first')!.resolve();
    await expect(first).resolves.toBe('first');
    await vi.waitFor(() => expect(started).toEqual(['first', 'second', 'third']));
    expect(queue.diagnostics.activeCount).toBe(2);
    gates.get('second')!.resolve();
    gates.get('third')!.resolve();
    await expect(Promise.all([second, third])).resolves.toEqual(['second', 'third']);
    expect(queue.diagnostics).toMatchObject({ active: false, activeCount: 0, queued: 0, items: 0 });
  });

  it('gives critical work arriving in the same event-loop turn priority over background work', async () => {
    const started: string[] = [];
    const queue = new AsyncStorageWriteQueue<string, string>({
      sizeOf: (request) => request.length,
      execute: (request) => { started.push(request); return request; },
    });
    const background = queue.submit('background', { priority: 'background' });
    const critical = queue.submit('critical', { priority: 'critical' });
    await expect(critical).resolves.toBe('critical');
    await expect(background).resolves.toBe('background');
    expect(started).toEqual(['critical', 'background']);
    expect(queue.diagnostics).toMatchObject({ active: false, queued: 0, items: 0, bytes: 0 });
  });

  it('serves a queued background command after at most sixteen streaming dispatches', async () => {
    const hold = deferred<void>();
    const started: string[] = [];
    const queue = new AsyncStorageWriteQueue<string, string>({
      sizeOf: (request) => request.length,
      execute: async (request) => { started.push(request); if (request === 'active') await hold.promise; return request; },
    });
    const active = queue.submit('active', { priority: 'critical' });
    const streaming = Array.from({ length: 20 }, (_, index) => queue.submit(`stream-${index}`, { priority: 'streaming' }));
    const background = queue.submit('background', { priority: 'background' });
    hold.resolve();
    await Promise.all([active, ...streaming, background]);
    expect(started.slice(0, 18)).toEqual(['active', ...Array.from({ length: 16 }, (_, index) => `stream-${index}`), 'background']);
    expect(started).toHaveLength(22);
  });

  it('enforces item and byte caps before accepting work', async () => {
    const hold = deferred<void>();
    const queue = new AsyncStorageWriteQueue<string, string>({
      sizeOf: (request) => request.length,
      maxItems: 2,
      maxBytes: 5,
      execute: async (request) => { await hold.promise; return request; },
    });
    const first = queue.submit('abc', { priority: 'critical' });
    const second = queue.submit('de', { priority: 'critical' });
    await expect(queue.submit('x', { priority: 'critical' })).rejects.toBeInstanceOf(StorageWriteQueueFullError);
    expect(queue.diagnostics).toMatchObject({ items: 2, bytes: 5 });
    hold.resolve();
    await Promise.all([first, second]);
  });

  it('removes a canceled queued command, but lets an active command finish after caller cancellation', async () => {
    const activeGate = deferred<void>();
    const ran: string[] = [];
    const queue = new AsyncStorageWriteQueue<string, string>({
      sizeOf: () => 1,
      execute: async (request) => { ran.push(request); if (request === 'active') await activeGate.promise; return request; },
    });
    const activeController = new AbortController();
    const active = queue.submit('active', { priority: 'critical', signal: activeController.signal });
    const pendingController = new AbortController();
    const pending = queue.submit('pending', { priority: 'critical', signal: pendingController.signal });
    pendingController.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    activeController.abort();
    await expect(active).rejects.toMatchObject({ name: 'AbortError' });
    activeGate.resolve();
    await vi.waitFor(() => expect(queue.diagnostics.items).toBe(0));
    expect(ran).toEqual(['active']);
  });

  it('drains queued critical work and rejects queued streaming work on close', async () => {
    const hold = deferred<void>();
    const ran: string[] = [];
    const queue = new AsyncStorageWriteQueue<string, string>({
      sizeOf: () => 1,
      execute: async (request) => { ran.push(request); if (request === 'active') await hold.promise; return request; },
    });
    const active = queue.submit('active', { priority: 'critical' });
    const stream = queue.submit('stream', { priority: 'streaming' });
    const background = queue.submit('background', { priority: 'background' });
    const critical = queue.submit('critical', { priority: 'critical' });
    const closed = queue.close();
    await expect(stream).rejects.toBeInstanceOf(StorageWriteQueueClosedError);
    await expect(background).rejects.toBeInstanceOf(StorageWriteQueueClosedError);
    hold.resolve();
    await expect(active).resolves.toBe('active');
    await expect(critical).resolves.toBe('critical');
    await closed;
    expect(ran).toEqual(['active', 'critical']);
    await expect(queue.submit('late', { priority: 'critical' })).rejects.toBeInstanceOf(StorageWriteQueueClosedError);
  });
});

it('rejects invalid capacities and keeps FIFO order after a failed write', async () => {
  const order: number[] = [];
  const options = {
    sizeOf: () => 1,
    execute(value: number) {
      order.push(value);
      if (value === 1) throw new Error('write failed');
      return value;
    },
  };
  for (const maxItems of [0, -1, 1.5, NaN]) {
    expect(() => new AsyncStorageWriteQueue({ ...options, maxItems })).toThrow(RangeError);
  }
  const queue = new AsyncStorageWriteQueue(options);
  const results = await Promise.allSettled([1, 2, 3].map(n => queue.submit(n, { priority: 'critical' })));
  expect(order).toEqual([1, 2, 3]);
  expect(results.map(r => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
});

import { describe, expect, it } from 'vitest';
import { AdmissionWriteQueue, AdmissionWriteQueueFullError } from '../src/modules/api/admission-write-queue.js';

function createManualScheduler() {
  const callbacks: Array<() => void> = [];
  return { callbacks, schedule: (callback: () => void) => callbacks.push(callback) };
}

describe('AdmissionWriteQueue', () => {
  it('executes writes in FIFO order and only schedules one active write', async () => {
    const scheduler = createManualScheduler();
    const queue = new AdmissionWriteQueue(4, scheduler.schedule);
    const order: number[] = [];
    const first = queue.submit(() => { order.push(1); return 'first'; });
    const second = queue.submit(() => { order.push(2); return 'second'; });

    expect(scheduler.callbacks).toHaveLength(1);
    scheduler.callbacks.shift()!();
    await expect(first).resolves.toBe('first');
    expect(order).toEqual([1]);
    expect(scheduler.callbacks).toHaveLength(1);

    scheduler.callbacks.shift()!();
    await expect(second).resolves.toBe('second');
    expect(order).toEqual([1, 2]);
    expect(scheduler.callbacks).toHaveLength(0);
  });

  it('counts active and queued writes against a fixed capacity', async () => {
    const scheduler = createManualScheduler();
    const queue = new AdmissionWriteQueue(2, scheduler.schedule);
    const first = queue.submit(() => 1);
    const second = queue.submit(() => 2);

    expect(() => queue.submit(() => 3)).toThrow(AdmissionWriteQueueFullError);
    scheduler.callbacks.shift()!();
    await expect(first).resolves.toBe(1);
    scheduler.callbacks.shift()!();
    await expect(second).resolves.toBe(2);
  });

  it('propagates operation failures and continues draining', async () => {
    const scheduler = createManualScheduler();
    const queue = new AdmissionWriteQueue(2, scheduler.schedule);
    const failed = queue.submit(() => { throw new Error('transaction failed'); });
    const next = queue.submit(() => 'next');

    scheduler.callbacks.shift()!();
    await expect(failed).rejects.toThrow('transaction failed');
    scheduler.callbacks.shift()!();
    await expect(next).resolves.toBe('next');
  });

  it('rejects invalid capacities', () => {
    expect(() => new AdmissionWriteQueue(0)).toThrow(RangeError);
    expect(() => new AdmissionWriteQueue(1.5)).toThrow(RangeError);
  });
});

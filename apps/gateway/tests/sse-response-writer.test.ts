import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { BoundedSseResponseWriter } from '../src/modules/api/sse-response-writer.js';

class FakeResponse extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  blocked = true;
  chunks: string[] = [];

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return !this.blocked;
  }

  end(): void {
    this.writableEnded = true;
    this.emit('finish');
  }

  destroy(): this {
    this.destroyed = true;
    this.emit('close');
    return this;
  }

  releaseBackpressure(): void {
    this.blocked = false;
    this.emit('drain');
  }
}

describe('BoundedSseResponseWriter', () => {
  it('queues writes while blocked and flushes them in order before ending', async () => {
    const response = new FakeResponse();
    const writer = new BoundedSseResponseWriter(response as unknown as ServerResponse, 32);
    expect(writer.write('first')).toBe(true);
    expect(writer.write('second')).toBe(true);
    expect(writer.write('third')).toBe(true);
    expect(writer.pendingBytes).toBe('second'.length + 'third'.length);
    const ended = writer.end();

    response.releaseBackpressure();
    await ended;

    expect(response.chunks).toEqual(['first', 'second', 'third']);
    expect(response.writableEnded).toBe(true);
    expect(writer.closed).toBe(true);
    expect(writer.pendingBytes).toBe(0);
  });

  it('destroys a slow client when queued UTF-8 bytes exceed the hard limit', () => {
    const response = new FakeResponse();
    const writer = new BoundedSseResponseWriter(response as unknown as ServerResponse, 6);
    writer.write('blocked');
    expect(writer.write('界界')).toBe(true);
    expect(writer.pendingBytes).toBe(6);
    expect(writer.write('x')).toBe(false);
    expect(response.destroyed).toBe(true);
    expect(writer.closed).toBe(true);
    expect(writer.pendingBytes).toBe(0);
  });

  it('drops queued output when a client disconnects and resolves end waiters', async () => {
    const response = new FakeResponse();
    const writer = new BoundedSseResponseWriter(response as unknown as ServerResponse, 32);
    writer.write('blocked');
    writer.write('queued');
    const ended = writer.end();
    response.destroy();
    await ended;
    expect(writer.closed).toBe(true);
    expect(writer.pendingBytes).toBe(0);
    expect(response.chunks).toEqual(['blocked']);
  });
});

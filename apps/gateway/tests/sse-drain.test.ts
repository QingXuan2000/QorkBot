import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { waitForEventStreamDrain } from '../src/modules/api/http-access.js';

class FakeResponse extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  destroy(): this {
    this.destroyed = true;
    this.emit('close');
    return this;
  }
}

describe('durable event stream backpressure', () => {
  it('continues when the response drains', async () => {
    const response = new FakeResponse();
    const pending = waitForEventStreamDrain(response as unknown as ServerResponse, () => false, 100);
    response.emit('drain');
    await expect(pending).resolves.toBe(true);
    expect(response.destroyed).toBe(false);
  });

  it('stops when the client closes while backpressured', async () => {
    const response = new FakeResponse();
    const pending = waitForEventStreamDrain(response as unknown as ServerResponse, () => false, 100);
    response.emit('close');
    await expect(pending).resolves.toBe(false);
    expect(response.destroyed).toBe(false);
  });

  it('destroys a response that remains backpressured past its deadline', async () => {
    const response = new FakeResponse();
    await expect(waitForEventStreamDrain(response as unknown as ServerResponse, () => false, 10)).resolves.toBe(false);
    expect(response.destroyed).toBe(true);
  });
});

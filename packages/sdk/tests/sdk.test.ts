import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { GatewayClient, GatewayCursorResetError, GatewayProtocolError, GatewayRequestError } from '../src/index.js';

const sseFixture = (name: string) => readFileSync(new URL(`./fixtures/sse/${name}.sse`, import.meta.url), 'utf8');
const httpFixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/http/${name}.json`, import.meta.url), 'utf8')) as unknown;
const sseResponse = (frame: string) => new Response(new ReadableStream<Uint8Array>({
  start(controller) { controller.enqueue(new TextEncoder().encode(frame)); controller.close(); },
}), { status: 200, headers: { 'content-type': 'text/event-stream' } });

const chunkedSseResponse = (chunks: string[]) => new Response(new ReadableStream<Uint8Array>({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
    controller.close();
  },
}), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });

const event = (id: number, type = 'run.admitted') => JSON.stringify({
  id, dataEpoch: '12345678-1234-1234-1234-123456789abc', botId: 'bot-a', runId: null,
  type, payload: { id }, createdAt: id,
});

describe('Gateway SDK', () => {
  it('retries message submission with the same idempotency key and maps Gateway errors', async () => {
    const requests: Request[] = [];
    let calls = 0;
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317/', apiKey: 'client-key', retry: { maxRetries: 1, baseDelayMs: 0 },
      fetch: async (input, init) => {
        requests.push(new Request(input, init));
        calls += 1;
        if (calls === 1) return Response.json({ error: 'upstream_unavailable' }, { status: 503 });
        if (calls === 2) return Response.json({ runId: 'run-a', botId: 'bot-a', admissionSequence: 1, status: 'queued', replayed: false }, { status: 202 });
        return Response.json({ error: 'history_revision_conflict' }, { status: 409 });
      },
    });
    const admitted = await client.sendMessage({ botId: 'bot-a', message: 'hello', expectedHistoryRevision: 1, requestId: 'message-a' });
    expect(admitted).toMatchObject({ runId: 'run-a', replayed: false });
    expect(requests.map((request) => request.headers.get('idempotency-key'))).toEqual(['message-a', 'message-a']);
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer client-key');
    await expect(client.sendMessage({ botId: 'bot-a', message: 'hello', expectedHistoryRevision: 1, requestId: 'message-b' }))
      .rejects.toMatchObject({ status: 409, code: 'history_revision_conflict' } satisfies Partial<GatewayRequestError>);
  });

  it('reads a nested chat failure code instead of treating it as a transport error', async () => {
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317/', apiKey: 'client-key',
      fetch: async () => Response.json({
        error: { code: 'completion_failed', message: 'The admitted Run did not complete successfully.' },
        botId: 'bot-a', runId: 'run-a', status: 'failed',
      }, { status: 502 }),
    });
    await expect(client.chat({ botId: 'bot-a', message: 'hello', requestId: 'chat-a' }))
      .rejects.toMatchObject({ status: 502, code: 'completion_failed' } satisfies Partial<GatewayRequestError>);
  });

  it('sends the QorkBot chat shape and reads its clear reply response', async () => {
    let sent: Request | undefined;
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'client-key',
      fetch: async (input, init) => {
        sent = new Request(input, init);
        return Response.json({ botId: 'bot-a', runId: 'run-chat', status: 'completed', reply: 'hello back' });
      },
    });
    const result = await client.chat({ botId: 'bot-a', message: 'hello', requestId: 'chat-1' });
    expect(result).toEqual({ botId: 'bot-a', runId: 'run-chat', status: 'completed', reply: 'hello back' });
    expect(sent?.url).toBe('http://127.0.0.1:4317/api/bots/bot-a/chat');
    expect(sent?.headers.get('accept')).toBeNull();
    expect(await sent?.json()).toEqual({ message: 'hello', requestId: 'chat-1', stream: false });
  });

  it('consumes streamed chat deltas and resolves with the committed reply', async () => {
    let sent: Request | undefined;
    const deltas: string[] = [];
    const frames = [
      'event: reply.delta\n',
      `data: ${JSON.stringify({ botId: 'bot-a', runId: 'run-stream', text: 'Hello' })}\n\n`,
      'event: reply.delta\r\n',
      `data: ${JSON.stringify({ botId: 'bot-a', runId: 'run-stream', text: ' there' })}\r\n\r\n`,
      'event: reply.completed\n',
      `data: ${JSON.stringify({ botId: 'bot-a', runId: 'run-stream', status: 'completed', reply: 'Hello there' })}\n\n`,
    ].join('');
    const chunks = [frames.slice(0, 19), frames.slice(19, 87), frames.slice(87, 149), frames.slice(149)];
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'client-key',
      fetch: async (input, init) => {
        sent = new Request(input, init);
        return chunkedSseResponse(chunks);
      },
    });
    const result = await client.chat({
      botId: 'bot-a',
      message: 'hello',
      requestId: 'chat-stream',
      stream: true,
      onDelta: (delta) => { deltas.push(delta.text); },
    });
    expect(result).toEqual({
      botId: 'bot-a',
      runId: 'run-stream',
      status: 'completed',
      reply: 'Hello there',
    });
    expect(deltas).toEqual(['Hello', ' there']);
    expect(sent?.url).toBe('http://127.0.0.1:4317/api/bots/bot-a/chat');
    expect(sent?.headers.get('accept')).toBe('text/event-stream');
    expect(await sent?.json()).toEqual({
      message: 'hello',
      requestId: 'chat-stream',
      stream: true,
    });
  });

  it('keeps tool turns separate from the final streamed reply', async () => {
    const common = { botId: 'bot-a', runId: 'run-segments' };
    const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    const events = [
      frame('reply.delta', { ...common, text: '先查看。' }),
      frame('reply.segment', { ...common, segmentId: 'inv-1', text: '先查看。', toolNames: ['grep'] }),
      frame('reply.delta', { ...common, text: '完成。' }),
      frame('reply.completed', { ...common, status: 'completed', reply: '完成。' }),
    ];
    const seen: string[] = [];
    const client = new GatewayClient({ baseUrl: 'http://127.0.0.1:4317', apiKey: 'key',
      fetch: async () => sseResponse(events.join('')) });
    const result = await client.chat({ botId: 'bot-a', message: 'hello', stream: true,
      onDelta: (delta) => seen.push(delta.text), onSegment: (segment) => seen.push(segment.toolNames[0]!) });
    expect(seen).toEqual(['先查看。', 'grep', '完成。']);
    expect(result.reply).toBe('完成。');
  });

  it('recovers a committed reply after the stream disconnects without resubmitting', async () => {
    const requests: Request[] = [];
    const client = new GatewayClient({ baseUrl: 'http://127.0.0.1:4317', apiKey: 'key',
      fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        return request.method === 'POST' ? sseResponse('')
          : Response.json({ botId: 'bot-a', runId: 'run-1', status: 'completed', reply: '已完成' });
      } });
    expect(await client.chat({ botId: 'bot-a', message: 'hello', requestId: 'req-1', stream: true }))
      .toMatchObject({ reply: '已完成', status: 'completed' });
    expect(requests.map((request) => request.method)).toEqual(['POST', 'GET']);
    expect(requests[1]?.url).toContain('/chat-result/req-1');
  });

  it('keeps recovering a long-running reply beyond sixty status polls', async () => {
    let polls = 0;
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'key',
      retry: { baseDelayMs: 0, maxDelayMs: 0 },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.method === 'POST') return sseResponse('');
        polls += 1;
        return Response.json(polls < 66
          ? { botId: 'bot-a', runId: 'run-long', status: 'running', reply: '' }
          : { botId: 'bot-a', runId: 'run-long', status: 'completed', reply: '长文本已完成' });
      },
    });
    expect(await client.chat({ botId: 'bot-a', message: 'hello', requestId: 'req-long', stream: true }))
      .toMatchObject({ status: 'completed', reply: '长文本已完成' });
    expect(polls).toBe(66);
  });

  it('retries transient errors while recovering an admitted chat', async () => {
    let polls = 0;
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'key',
      retry: { baseDelayMs: 0, maxDelayMs: 0 },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.method === 'POST') return sseResponse('');
        polls += 1;
        if (polls < 3) throw new TypeError('temporary disconnect');
        return Response.json({ botId: 'bot-a', runId: 'run-recovered', status: 'completed', reply: '已恢复' });
      },
    });
    expect(await client.chat({ botId: 'bot-a', message: 'hello', requestId: 'req-recovered', stream: true }))
      .toMatchObject({ status: 'completed', reply: '已恢复' });
    expect(polls).toBe(3);
  });

  it('recovers a resumed stream that disconnects before completion', async () => {
    const requests: Request[] = [];
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'key',
      fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        return requests.length === 1
          ? sseResponse('')
          : Response.json({ botId: 'bot-a', runId: 'run-resume', status: 'completed', reply: '恢复完成' });
      },
    });
    expect(await client.resumeChat({ botId: 'bot-a', requestId: 'req-resume' }))
      .toMatchObject({ status: 'completed', reply: '恢复完成' });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toContain('/chat-result/req-resume?stream=1');
    expect(requests[1]?.url).toContain('/chat-result/req-resume');
  });

  it('stops observing a Run that stays in approval past the configured wait', async () => {
    const client = new GatewayClient({ baseUrl: 'http://127.0.0.1:4317', apiKey: 'key',
      approvalWaitMs: 1_000, retry: { baseDelayMs: 1, maxDelayMs: 2 },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        return request.method === 'POST' ? sseResponse('')
          : Response.json({ botId: 'bot-a', runId: 'run-1', status: 'awaiting_approval', reply: '' });
      } });
    const started = Date.now();
    await expect(client.chat({ botId: 'bot-a', message: 'hello', requestId: 'req-approval', stream: true }))
      .rejects.toMatchObject({ code: 'approval_wait_timeout' });
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('maps a failed streamed chat frame to a Gateway request error', async () => {
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'client-key',
      fetch: async () => sseResponse([
        'event: reply.failed\n',
        `data: ${JSON.stringify({
          botId: 'bot-a',
          runId: 'run-stream',
          error: { code: 'completion_failed', message: 'Run failed.' },
        })}\n\n`,
      ].join('')),
    });
    await expect(client.chat({
      botId: 'bot-a',
      message: 'hello',
      requestId: 'chat-stream',
      stream: true,
    })).rejects.toMatchObject({
      status: 502,
      code: 'completion_failed',
    } satisfies Partial<GatewayRequestError>);
  });

  it('rejects a streamed chat that ends without a committed reply', async () => {
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'client-key',
      fetch: async () => sseResponse([
        'event: reply.delta\n',
        `data: ${JSON.stringify({ botId: 'bot-a', runId: 'run-stream', text: 'partial' })}\n\n`,
      ].join('')),
    });
    await expect(client.chat({
      botId: 'bot-a',
      message: 'hello',
      requestId: 'chat-stream',
      stream: true,
    })).rejects.toBeInstanceOf(GatewayProtocolError);
  });

  it('resumes SSE with Last-Event-ID and suppresses duplicate event IDs', async () => {
    const requests: Request[] = [];
    let call = 0;
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'client-key', retry: { maxRetries: 0, baseDelayMs: 0 },
      fetch: async (input, init) => {
        requests.push(new Request(input, init));
        call += 1;
        const first = call === 1;
        const firstChunk = `id: 12345678-1234-1234-1234-123456789abc:${first ? 1 : 1}\nevent: run.admitted\ndata: ${event(1)}\n\n`;
        const secondChunk = first ? '' : `id: 12345678-1234-1234-1234-123456789abc:2\nevent: run.completed\ndata: ${event(2, 'run.completed')}\n\n`;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(firstChunk.slice(0, 23)));
            controller.enqueue(new TextEncoder().encode(firstChunk.slice(23) + secondChunk));
            controller.close();
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const controller = new AbortController();
    const iterator = client.events('bot-a', { signal: controller.signal });
    const received = [await iterator.next(), await iterator.next()];
    expect(received.map((item) => (item.value as { id: number }).id)).toEqual([1, 2]);
    expect(requests[0]?.headers.get('last-event-id')).toBeNull();
    expect(requests[1]?.headers.get('last-event-id')).toBe('12345678-1234-1234-1234-123456789abc:1');
    await iterator.return(undefined);
  });

  it('surfaces an epoch reset so callers can reload authoritative history', async () => {
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'client-key',
      fetch: async () => Response.json({ error: 'event_cursor_expired', dataEpoch: 'new-epoch' }, { status: 409 }),
    });
    const iterator = client.events('bot-a', { cursor: '12345678-1234-1234-1234-123456789abc:4' });
    await expect(iterator.next()).rejects.toBeInstanceOf(GatewayCursorResetError);
  });

  it('uses the shared SSE wire fixtures and resumes from a cursor checkpoint', async () => {
    const requests: Request[] = [];
    let call = 0;
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'client-key', retry: { maxRetries: 0, baseDelayMs: 0 },
      fetch: async (input, init) => {
        requests.push(new Request(input, init));
        call += 1;
        return sseResponse(sseFixture(call === 1 ? 'cursor' : 'event'));
      },
    });
    const iterator = client.events('bot-a');
    const received = await iterator.next();
    expect(received.value).toMatchObject({ id: 7, type: 'run.completed', runId: 'run-a' });
    expect(requests[0]?.headers.get('last-event-id')).toBeNull();
    expect(requests[1]?.headers.get('last-event-id')).toBe('12345678-1234-1234-1234-123456789abc:6');
    await iterator.return(undefined);
  });

  it('recognizes the reset and authorization-revoked control fixtures', async () => {
    const resetClient = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'client-key',
      fetch: async () => sseResponse(sseFixture('reset')),
    });
    const resetIterator = resetClient.events('bot-a');
    await expect(resetIterator.next()).rejects.toBeInstanceOf(GatewayCursorResetError);

    const revokedClient = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'client-key',
      fetch: async () => sseResponse(sseFixture('authorization-revoked')),
    });
    const revokedIterator = revokedClient.events('bot-a');
    await expect(revokedIterator.next()).resolves.toMatchObject({ done: true });
  });

  it('fails with a protocol error when an SSE event name disagrees with its payload', async () => {
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'client-key',
      fetch: async () => sseResponse(sseFixture('event').replace('event: run.completed', 'event: run.failed')),
    });
    const iterator = client.events('bot-a');
    await expect(iterator.next()).rejects.toBeInstanceOf(GatewayProtocolError);
  });

  it('matches HTTP SDK methods to the shared public response fixtures', async () => {
    const fixtures: Record<string, unknown> = {
      '/api/bots': httpFixture('bots'),
      '/api/bots/bot-a': httpFixture('bot'),
      '/api/bots/bot-a/messages': httpFixture('messages'),
      '/api/runs/run-a': httpFixture('run'),
      '/api/runs/run-a/stop': httpFixture('stopped'),
    };
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'client-key',
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname;
        const body = path === '/api/bots/bot-a/messages' && init?.method === 'POST' ? httpFixture('admission') : fixtures[path];
        return Response.json(body);
      },
    });
    expect(await client.listBots()).toMatchObject([{ id: 'bot-a', model: 'deepseek/deepseek-flash' }]);
    expect(await client.getBot('bot-a')).toMatchObject({ availability: 'available' });
    expect(await client.getMessages('bot-a')).toMatchObject([{
      id: 'message-a', admissionSequence: 1, contextVersion: 1, instructionAuthority: 'authorized_user', provenance: '[]',
    }]);
    expect(await client.sendMessage({ botId: 'bot-a', message: 'hello', expectedHistoryRevision: 4, requestId: 'fixture-key' }))
      .toMatchObject({ runId: 'run-a', replayed: false });
    expect(await client.getRun('run-a')).toMatchObject({ triggerType: 'interactive', createdAt: 1_700_000_000_000 });
    expect(await client.stopRun('run-a')).toEqual({ runId: 'run-a', status: 'cancelling' });
  });

  it('rejects an HTTP response that drifts from its shared schema', async () => {
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'client-key', retry: { maxRetries: 3, baseDelayMs: 0 },
      fetch: async () => Response.json({ ...(httpFixture('run') as object), status: 42 }),
    });
    await expect(client.getRun('run-a')).rejects.toBeInstanceOf(GatewayProtocolError);

    const additiveClient = new GatewayClient({
      baseUrl: 'http://127.0.0.1:4317', apiKey: 'client-key',
      fetch: async () => Response.json({ ...(httpFixture('run') as object), newOptionalField: 'future-compatible' }),
    });
    await expect(additiveClient.getRun('run-a')).resolves.toMatchObject({ runId: 'run-a', status: 'completed' });
  });
});

describe('SSE transport boundaries', () => {
  const base = { baseUrl: 'http://127.0.0.1:4317', apiKey: 'key' };
  it('delivers the same completion across every CRLF split', async () => {
    const result = { botId: 'bot-a', runId: 'run-stream', status: 'completed', reply: 'ok' };
    const wire = 'event: reply.completed\r\ndata: ' + JSON.stringify(result) + '\r\n\r\n';
    for (let i = 1; i < wire.length; i++) {
      const client = new GatewayClient({ ...base, fetch: async () => chunkedSseResponse([wire.slice(0, i), wire.slice(i)]) });
      expect(await client.chat({ botId: 'bot-a', message: 'hello', requestId: 'chat-stream', stream: true })).toEqual(result);
    }
  });

  it('bounds transient HTTP retries and stops immediately on authorization failure', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 503 }));
    const client = new GatewayClient({ ...base, retry: { maxRetries: 2, baseDelayMs: 0 }, fetch });
    await expect(client.events('bot-a').next()).rejects.toMatchObject({ status: 503 });
    expect(fetch).toHaveBeenCalledTimes(3);
    fetch.mockResolvedValue(new Response(null, { status: 403 }));
    await expect(client.events('bot-a').next()).rejects.toMatchObject({ status: 403 });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('cancels an outstanding reconnect timer', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const fetch = vi.fn(async () => sseResponse(''));
      const client = new GatewayClient({ ...base, fetch });
      const pending = client.events('bot-a', { signal: controller.signal }).next();
      await vi.advanceTimersByTimeAsync(1);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('backs off on empty streams and resets on a split valid event', async () => {
    vi.useFakeTimers();
    try {
      const times: number[] = [];
      const client = new GatewayClient({ ...base, retry: { baseDelayMs: 10, maxDelayMs: 100 },
        fetch: async () => {
          times.push(Date.now());
          if (times.length === 3) return chunkedSseResponse([...sseFixture('event').replace(/\r?\n/g, '\r\n')]);
          return sseResponse(times.length === 4 ? sseFixture('authorization-revoked') : '');
        },
      });
      const iterator = client.events('bot-a');
      const first = iterator.next();
      await vi.advanceTimersByTimeAsync(30);
      expect((await first).done).toBe(false);
      const last = iterator.next();
      await vi.advanceTimersByTimeAsync(10);
      expect((await last).done).toBe(true);
      expect(times.map(time => time - times[0]!)).toEqual([0, 10, 30, 40]);
    } finally { vi.useRealTimers(); }
  });
});

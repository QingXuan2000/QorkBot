import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GatewayClient, GatewayCursorResetError, GatewayProtocolError, GatewayRequestError } from '../src/index.js';

const sseFixture = (name: string) => readFileSync(new URL(`./fixtures/sse/${name}.sse`, import.meta.url), 'utf8');
const httpFixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/http/${name}.json`, import.meta.url), 'utf8')) as unknown;
const sseResponse = (frame: string) => new Response(new ReadableStream<Uint8Array>({
  start(controller) { controller.enqueue(new TextEncoder().encode(frame)); controller.close(); },
}), { status: 200, headers: { 'content-type': 'text/event-stream' } });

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
    expect(await sent?.json()).toEqual({ message: 'hello', requestId: 'chat-1' });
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

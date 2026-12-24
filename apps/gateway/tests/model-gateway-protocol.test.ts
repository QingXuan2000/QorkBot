import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { MockProtocolAdapter } from '../src/modules/model/adapters/mock.js';
import { ModelGatewayService, type CanonicalModelAdapter } from '../src/modules/model/service.js';
import { ModelEventSchema, ModelRequestSchema, type ModelEvent, type ModelRequest } from '../src/modules/model/protocol/index.js';
import { FetchHttpSseTransport } from '../src/modules/model/http-sse-transport.js';
import { OpenAIChatAdapter } from '../src/modules/model/openai-chat.js';
import { OpenAIResponsesAdapter } from '../src/modules/model/openai-responses.js';
import { AnthropicMessagesAdapter } from '../src/modules/model/anthropic-messages.js';
import { isBotChatRequest } from '@qorkbot/gateway-contracts';

const request: ModelRequest = {
  protocolVersion: '1',
  requestId: 'request-1',
  invocationId: 'invocation-1',
  model: 'qork/general',
  messages: [{ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  tools: [{
    name: 'mock.echo',
    inputSchema: { type: 'object', properties: { input: { type: 'string' } } },
  }],
  requiredCapabilities: ['text', 'streaming'],
};

describe('QMP v1 canonical protocol', () => {
  it('accepts the native QorkBot chat shape and rejects provider-protocol fields', () => {
    expect(isBotChatRequest({ message: 'hello', requestId: 'request-1', stream: true })).toBe(true);
    expect(isBotChatRequest({ message: 'hello', stream: false })).toBe(true);
    expect(isBotChatRequest({ parts: [{ type: 'text', text: 'see this' }, { type: 'image', source: { type: 'inline', mediaType: 'image/png', data: 'AAAA' } }] })).toBe(true);
    expect(isBotChatRequest({ message: 'hello', model: 'bot-1', messages: [{ role: 'user', content: 'hello' }] })).toBe(false);
    expect(isBotChatRequest({ message: 'hello', stream: 'true' })).toBe(false);
  });

  it('validates strict versioned requests and nested content parts', () => {
    expect(ModelRequestSchema.parse(request)).toEqual(request);
    expect(ModelRequestSchema.safeParse({ ...request, upstreamModel: 'upstream/model' }).success).toBe(false);
    expect(ModelRequestSchema.safeParse({
      ...request,
      messages: [{ id: 'bad', role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'not a URL' } }] }],
    }).success).toBe(false);
  });

  it('normalizes Mock output into sequenced canonical events and one response', async () => {
    const service = new ModelGatewayService(new MockProtocolAdapter(() => 1234, 7));
    const events = [];
    for await (const event of service.invoke(request)) events.push(event);
    expect(events[0]).toMatchObject({ type: 'response.started', invocationId: request.invocationId, sequence: 1, timestamp: 1234 });
    expect(events.map((event) => event.sequence)).toEqual(events.map((_event, index) => index + 1));
    expect(events.filter((event) => event.type === 'text.delta').length).toBeGreaterThan(1);
    expect(events.at(-1)).toMatchObject({
      type: 'response.completed',
      response: { requestId: request.requestId, invocationId: request.invocationId, model: request.model, finishReason: 'stop' },
    });
    for (const event of events) expect(ModelEventSchema.safeParse(event).success).toBe(true);
  });

  it('rejects unsupported Mock content without silently dropping it', async () => {
    const service = new ModelGatewayService(new MockProtocolAdapter());
    const events = [];
    const imageRequest = {
      ...request,
      messages: [{ id: 'image', role: 'user' as const, content: [{ type: 'image' as const, source: { type: 'url' as const, url: 'https://example.test/image.png' } }] }],
    };
    for await (const event of service.invoke(imageRequest)) events.push(event);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'response.failed', error: { category: 'unsupported_capability' } });
  });

  it('turns an adapter stream without a terminal event into an explicit failure', async () => {
    const adapter: CanonicalModelAdapter = {
      id: 'broken-fixture',
      version: '1',
      async *stream() {
        yield { type: 'response.started', invocationId: request.invocationId, sequence: 1, timestamp: 1, responseId: 'r1' };
      },
    };
    const events = [];
    for await (const event of new ModelGatewayService(adapter).invoke(request)) events.push(event);
    expect(events.at(-1)).toMatchObject({ type: 'response.failed', error: { code: 'missing_terminal_event' } });
  });

  it('replaces an invalid terminal stream with exactly one failure event', async () => {
    const adapter: CanonicalModelAdapter = {
      id: 'post-terminal-fixture',
      version: '1',
      async *stream() {
        yield { type: 'response.started', invocationId: request.invocationId, sequence: 1, timestamp: 1, responseId: 'r1' };
        yield {
          type: 'response.completed', invocationId: request.invocationId, sequence: 2, timestamp: 2,
          response: {
            requestId: request.requestId, invocationId: request.invocationId, model: request.model,
            message: { id: 'message-1', role: 'assistant', content: [{ type: 'text', text: 'done' }] },
            finishReason: 'stop',
          },
        };
        yield { type: 'text.delta', invocationId: request.invocationId, sequence: 3, timestamp: 3, partId: 'late', text: 'late' };
      },
    };
    const events = [];
    for await (const event of new ModelGatewayService(adapter).invoke(request)) events.push(event);
    expect(events.map((event) => event.type)).toEqual(['response.started', 'response.failed']);
    expect(events.at(-1)).toMatchObject({ sequence: 2, error: { code: 'invalid_adapter_output' } });
  });

  it('propagates caller cancellation as a canonical terminal event', async () => {
    const adapter: CanonicalModelAdapter = {
      id: 'blocking-fixture',
      version: '1',
      async *stream(_request, signal) {
        signal?.throwIfAborted();
        yield { type: 'response.started', invocationId: request.invocationId, sequence: 1, timestamp: 1, responseId: 'r1' };
        await new Promise<void>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
      },
    };
    const controller = new AbortController();
    const service = new ModelGatewayService(adapter);
    const events: ModelEvent[] = [];
    const reading = (async () => { for await (const event of service.invoke(request, controller.signal)) events.push(event); })();
    controller.abort(new Error('test cancellation'));
    await reading;
    expect(events.at(-1)).toMatchObject({ type: 'response.cancelled' });
  });

  it('cancels unread upstream error bodies and preserves the HTTP rejection', async () => {
    let cancelled = false;
    const body = new ReadableStream({ cancel() { cancelled = true; throw new Error('cancel failed'); } });
    const transport = new FetchHttpSseTransport(async () => new Response(body, { status: 503 }));
    const frames = transport.stream({ url: 'https://provider.invalid', headers: {}, body: {} });
    await expect(frames[Symbol.asyncIterator]().next()).rejects.toMatchObject({ statusCode: 503 });
    expect(cancelled).toBe(true);
  });

  it('drains the OpenAI Chat stream through EOF after [DONE] so keep-alive can be reused', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
        setTimeout(() => controller.close(), 10);
      },
      cancel() { cancelled = true; },
    });
    const adapter = new OpenAIChatAdapter('test-key', new FetchHttpSseTransport(async () => new Response(body)));
    const events = [];
    for await (const event of adapter.stream(request)) events.push(event);
    expect(events.at(-1)).toMatchObject({ type: 'response.completed', response: { finishReason: 'stop' } });
    expect(cancelled).toBe(false);
  });

  it('reuses the upstream HTTP keep-alive socket across completed provider streams', async () => {
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive' });
      if (request.url === '/v1/chat/completions') {
        response.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      } else if (request.url === '/v1/messages') {
        response.end('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\ndata: {"type":"message_stop"}\n\n');
      } else {
        response.end('data: {"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":1,"output_tokens":1}}}\n\n');
      }
    });
    let connectionCount = 0;
    server.on('connection', () => { connectionCount += 1; });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Test server did not bind to a TCP port.');
      const origin = `http://127.0.0.1:${address.port}`;
      const adapters = [
        new OpenAIChatAdapter('test-key', undefined, Date.now, origin + '/v1'),
        new AnthropicMessagesAdapter('test-key', undefined, Date.now, origin + '/v1/messages'),
        new OpenAIResponsesAdapter('test-key', undefined, origin + '/v1/responses'),
      ];
      let invocation = 0;
      for (const adapter of adapters) {
        for (let repeat = 0; repeat < 2; repeat += 1) {
          invocation += 1;
          const events = [];
          for await (const event of adapter.stream({ ...request, invocationId: `invocation-${invocation}`, requestId: `request-${invocation}` })) events.push(event);
          expect(events.at(-1)).toMatchObject({ type: 'response.completed' });
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      expect(connectionCount).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('drains Anthropic Messages through EOF after message_stop', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\ndata: {"type":"message_stop"}\n\n'));
        setTimeout(() => controller.close(), 10);
      },
      cancel() { cancelled = true; },
    });
    const adapter = new AnthropicMessagesAdapter('test-key', new FetchHttpSseTransport(async () => new Response(body)));
    const events = [];
    for await (const event of adapter.stream(request)) events.push(event);
    expect(events.at(-1)).toMatchObject({ type: 'response.completed', response: { finishReason: 'stop' } });
    expect(cancelled).toBe(false);
  });

  it('drains OpenAI Responses through EOF after response.completed', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":1,"output_tokens":1}}}\n\n'));
        setTimeout(() => controller.close(), 10);
      },
      cancel() { cancelled = true; },
    });
    const adapter = new OpenAIResponsesAdapter('test-key', new FetchHttpSseTransport(async () => new Response(body)));
    const events = [];
    for await (const event of adapter.stream(request)) events.push(event);
    expect(events.at(-1)).toMatchObject({ type: 'response.completed', response: { finishReason: 'stop' } });
    expect(cancelled).toBe(false);
  });

  it('rejects invalid UTF-8 instead of forwarding a replacement character', async () => {
    const body = Uint8Array.of(100, 97, 116, 97, 58, 32, 255, 10, 10);
    const transport = new FetchHttpSseTransport(async () => new Response(body));
    const frames = transport.stream({ url: 'https://provider.invalid', headers: {}, body: {} });
    await expect(frames[Symbol.asyncIterator]().next()).rejects.toThrow(/encoded data|utf-8/i);
  });

  it('maps upstream HTTP status to a sanitized canonical transport error', async () => {
    const transport = new FetchHttpSseTransport(async () => Response.json(
      { error: { message: 'credential or request details must not be copied into diagnostics' } }, { status: 401 },
    ));
    const adapter: CanonicalModelAdapter = {
      id: 'http-status-fixture', version: '1',
      async *stream(input, signal) {
        yield { type: 'response.started', invocationId: input.invocationId, sequence: 1, timestamp: 1, responseId: 'r1' };
        for await (const _frame of transport.stream({ url: 'https://provider.invalid/v1/messages', headers: {}, body: {}, signal })) { /* no stream expected */ }
      },
    };
    const events = [];
    for await (const event of new ModelGatewayService(adapter).invoke(request)) events.push(event);
    expect(events.at(-1)).toMatchObject({
      type: 'response.failed',
      error: { category: 'authentication', code: 'http_401', message: 'Provider returned HTTP 401.', retryable: false, upstreamStatus: 401 },
    });
    expect(JSON.stringify(events)).not.toContain('credential or request details');
  });

  it('carries a bounded Retry-After delay from the HTTP response into the canonical failure', async () => {
    const transport = new FetchHttpSseTransport(async () => Response.json({}, { status: 429, headers: { 'retry-after': '2' } }));
    const adapter: CanonicalModelAdapter = {
      id: 'retry-after-fixture', version: '1',
      async *stream(input, signal) {
        for await (const _frame of transport.stream({ url: 'https://provider.invalid/v1/messages', headers: {}, body: {}, signal })) { /* no stream expected */ }
        yield { type: 'response.completed', invocationId: input.invocationId, sequence: 1, timestamp: 1, response: {
          requestId: input.requestId, invocationId: input.invocationId, model: input.model,
          message: { id: 'message', role: 'assistant', content: [] }, finishReason: 'stop',
        } };
      },
    };
    const events = [];
    for await (const event of new ModelGatewayService(adapter).invoke(request)) events.push(event);
    expect(events.at(-1)).toMatchObject({
      type: 'response.failed', error: { category: 'rate_limit', upstreamStatus: 429, retryable: true, retryAfterMs: 2000 },
    });
  });

  it('classifies HTTP 402 as billing and preserves only the upstream status', async () => {
    const transport = new FetchHttpSseTransport(async () => Response.json(
      { error: { message: 'private billing response text' } }, { status: 402 },
    ));
    const adapter: CanonicalModelAdapter = {
      id: 'billing-status-fixture', version: '1',
      async *stream(input, signal) {
        for await (const _frame of transport.stream({ url: 'https://provider.invalid/v1/messages', headers: {}, body: {}, signal })) { /* no stream expected */ }
        yield { type: 'response.started', invocationId: input.invocationId, sequence: 1, timestamp: 1, responseId: 'unreachable' };
      },
    };
    const events = [];
    for await (const event of new ModelGatewayService(adapter).invoke(request)) events.push(event);
    expect(events.at(-1)).toMatchObject({
      type: 'response.failed',
      error: { category: 'billing', code: 'http_402', upstreamStatus: 402, retryable: false },
    });
    expect(JSON.stringify(events)).not.toContain('private billing response text');
  });

  it('accepts exact-limit UTF-8 frames split at any byte and CR-only boundaries', async () => {
    for (const separator of ['\n', '\r', '\r\n']) {
      const frame = 'data: 漢';
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const byte of Buffer.from((frame + separator.repeat(2)).repeat(2))) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      });
      const transport = new FetchHttpSseTransport(async () => new Response(body), Buffer.byteLength(frame));
      const received = [];
      for await (const data of transport.stream({ url: 'https://provider.invalid', headers: {}, body: {} })) received.push(data);
      expect(received).toEqual(['漢', '漢']);
    }
  });

  it('counts internal line breaks once across fragmented frames and ignores leading empty lines', async () => {
    const frame = 'data: 漢\ndata: 字';
    const size = Buffer.byteLength(frame);
    const bytes = Buffer.from('\n\n\n' + frame + '\n\ndata: end\n\n');
    async function read(width: number, limit: number) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < bytes.length; i += width) controller.enqueue(bytes.subarray(i, i + width));
          controller.close();
        },
      });
      const transport = new FetchHttpSseTransport(async () => new Response(body), limit);
      const received = [];
      for await (const data of transport.stream({ url: 'https://provider.invalid', headers: {}, body: {} })) received.push(data);
      return received;
    }
    for (const width of [1, 2, 5, 11, bytes.length]) {
      expect(await read(width, size)).toEqual(['漢\n字', 'end']);
      await expect(read(width, size - 1)).rejects.toThrow('exceeds the configured limit');
    }
  });

  it('limits each SSE frame independently when one network chunk contains several frames', async () => {
    const chunk = 'data: {"n":1}\n\ndata: {"n":2}\n\n';
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(chunk)); controller.close(); },
    });
    const transport = new FetchHttpSseTransport(async () => new Response(body), 16);
    const payloads: string[] = [];
    for await (const payload of transport.stream({ url: 'https://provider.invalid/stream', headers: {}, body: {} })) {
      payloads.push(payload);
    }
    expect(payloads).toEqual(['{"n":1}', '{"n":2}']);
  });

  it('measures the SSE frame cap in UTF-8 bytes', async () => {
    const frame = 'data: {"x":"漢漢漢漢漢"}';
    const bytes = Buffer.byteLength(frame, 'utf8');
    expect(frame.length).toBeLessThan(bytes);
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(frame + '\n\n')); controller.close(); },
    });
    const transport = new FetchHttpSseTransport(async () => new Response(body), bytes - 1);
    const reading = (async () => {
      for await (const _payload of transport.stream({ url: 'https://provider.invalid/stream', headers: {}, body: {} })) { /* no payload expected */ }
    })();
    await expect(reading).rejects.toThrow('HTTP SSE frame exceeds the configured limit.');
  });

  it('normalizes CR, LF, and CRLF line endings even when CRLF is split across reads', async () => {
    const chunks = ['data: {"n":1}\r', '\n\r', '\ndata: {"n":2}\r\r'];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    const transport = new FetchHttpSseTransport(async () => new Response(body), 32);
    const payloads: string[] = [];
    for await (const payload of transport.stream({ url: 'https://provider.invalid/stream', headers: {}, body: {} })) {
      payloads.push(payload);
    }
    expect(payloads).toEqual(['{"n":1}', '{"n":2}']);
  });
});

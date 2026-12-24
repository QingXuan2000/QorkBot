import { ModelEventSchema, type ModelEvent, type ModelRequest, type ModelUsage } from './protocol/index.js';
import type { CanonicalModelAdapter, ProviderStateContinuation } from './service.js';
import { encodeOpenAIResponsesRequest, decodeOpenAIResponsesEvent } from './openai-responses-codec.js';
import { knownToolNames } from './provider-tool-name.js';
import { FetchHttpSseTransport, type HttpSseTransport } from './http-sse-transport.js';

export class OpenAIResponsesAdapter implements CanonicalModelAdapter {
  readonly id = 'openai-responses';
  readonly version = '1';

  constructor(
    private readonly apiKey: string,
    private readonly transport: HttpSseTransport = new FetchHttpSseTransport(),
    private readonly endpoint = 'https://api.openai.com/v1/responses',
    private readonly now: () => number = Date.now,
  ) {
    if (!apiKey.trim()) throw new Error('OPENAI_API_KEY is required when the OpenAI Responses adapter is enabled.');
    const url = new URL(endpoint);
    const host=url.hostname.toLowerCase().replace(/^\[|\]$/g,'');
    const privateHttp=url.protocol==='http:'&&(host==='localhost'||host.endsWith('.localhost')||host==='127.0.0.1'||host.startsWith('192.168.')||host.startsWith('10.')||/^172\.(1[6-9]|2[0-9]|3[01])\./.test(host));
    if ((url.protocol !== 'https:' && !privateHttp) || url.username || url.password || url.search || url.hash) {
      throw new Error('OpenAI Responses endpoint must use HTTPS or a private/local HTTP origin without credentials.');
    }
  }

  async *stream(request: ModelRequest, signal?: AbortSignal, providerState?: ProviderStateContinuation): AsyncIterable<ModelEvent> {
    if (request.reasoning
      || request.generation?.topK !== undefined || request.generation?.seed !== undefined) {
      throw new Error('OpenAI Responses adapter does not support the requested QMP reasoning, topK, or seed configuration.');
    }
    let sequence = 1;
    let text = '';
    let refusalText = '';
    let terminalSeen = false;
    const calls: Array<{ id: string; name: string; arguments: Record<string, import('./protocol/index.js').JsonValue> }> = [];
    let usage: ModelUsage | undefined;
    const emit = (event: Record<string, unknown>) => ModelEventSchema.parse({
      ...event, invocationId: request.invocationId, sequence: sequence++, timestamp: this.now(),
    });
    yield emit({ type: 'response.started', responseId: request.invocationId + ':response' });

    const toolNames = knownToolNames(request);
    for await (const payload of this.transport.stream({
      url: this.endpoint, headers: { authorization: 'Bearer ' + this.apiKey }, body: encodeOpenAIResponsesRequest(request, providerState), signal,
    })) {
      signal?.throwIfAborted();
      if (terminalSeen) continue;
      if (payload === '[DONE]') continue;
      const decoded = decodeOpenAIResponsesEvent(JSON.parse(payload), toolNames);
      if (!decoded) continue;
      if (decoded.type === 'text_delta') {
        text += decoded.text;
        yield emit({ type: 'text.delta', partId: request.invocationId + ':text', text: decoded.text });
      } else if (decoded.type === 'refusal_delta') {
        refusalText += decoded.text;
      } else if (decoded.type === 'tool_call') {
        const call = { id: decoded.id, name: decoded.name, arguments: decoded.arguments as Record<string, import('./protocol/index.js').JsonValue> };
        calls.push(call);
      } else if (decoded.type === 'usage') {
        usage = {
          inputTokens: decoded.inputTokens, outputTokens: decoded.outputTokens,
          totalTokens: decoded.inputTokens + decoded.outputTokens, source: 'provider', completeness: 'complete',
        };
        yield emit({ type: 'usage.updated', usage });
      } else if (decoded.type === 'completed') {
        terminalSeen = true;
        const finishReason = decoded.finishReason ?? (calls.length ? 'tool_calls' : refusalText ? 'refusal' : 'stop');
        const acceptedCalls = finishReason === 'tool_calls' ? calls : [];
        if (refusalText) yield emit({ type: 'content.completed', partId: request.invocationId + ':refusal',
          content: { type: 'refusal', text: refusalText } });
        for (const call of acceptedCalls) yield emit({ type: 'tool_call.completed', call });
        if (decoded.usage) {
          usage = { inputTokens: decoded.usage.inputTokens, outputTokens: decoded.usage.outputTokens, totalTokens: decoded.usage.inputTokens + decoded.usage.outputTokens, source: 'provider', completeness: 'complete' };
          yield emit({ type: 'usage.updated', usage });
        }
        yield emit({ type: 'response.completed', response: {
          requestId: request.requestId, invocationId: request.invocationId, model: request.model,
          message: { id: request.invocationId + ':message', role: 'assistant', content: [...(text ? [{ type: 'text' as const, text }] : []), ...(refusalText ? [{ type: 'refusal' as const, text: refusalText }] : []), ...acceptedCalls.map((call) => ({ type: 'tool_call' as const, call }))] },
          finishReason,
          ...(usage ? { usage } : {}), ...(decoded.responseId ? { providerState: { responseId: decoded.responseId } } : {}),
        } });
      }
    }
  }
}

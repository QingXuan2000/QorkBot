import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpSseRequest, HttpSseTransport } from '../src/modules/model/http-sse-transport.js';
import { ModelGatewayService } from '../src/modules/model/service.js';
import { OpenAIChatAdapter } from '../src/modules/model/openai-chat.js';
import { encodeOpenAIChatRequest, decodeOpenAIChatChunk } from '../src/modules/model/openai-chat-codec.js';
import { encodeProviderToolName } from '../src/modules/model/provider-tool-name.js';
import { OpenAIResponsesAdapter } from '../src/modules/model/openai-responses.js';
import { encodeOpenAIResponsesRequest } from '../src/modules/model/openai-responses-codec.js';
import { AnthropicMessagesAdapter } from '../src/modules/model/anthropic-messages.js';
import { GoogleGenerateContentAdapter } from '../src/modules/model/google-generate-content.js';
import { encodeAnthropicMessagesRequest } from '../src/modules/model/anthropic-codec.js';
import { encodeGoogleGenerateContentRequest } from '../src/modules/model/google-generate-content-codec.js';
import { permittedToolNames } from '../src/modules/model/permitted-tools.js';
import type { ModelRequest } from '../src/modules/model/protocol/index.js';

const request: ModelRequest = {
  protocolVersion: '1', requestId: 'req-1', invocationId: 'inv-1', model: 'model-x',
  messages: [
    { id: 'sys', role: 'system', content: [{ type: 'text', text: 'Be useful.' }] },
    { id: 'u1', role: 'user', content: [{ type: 'text', text: 'calculate' }] },
    { id: 'a1', role: 'assistant', content: [{ type: 'tool_call', call: { id: 'call-1', name: 'mock.echo', arguments: { input: 'x' } } }] },
    { id: 't1', role: 'tool', content: [{ type: 'tool_result', result: { callId: 'call-1', content: [{ type: 'text', text: '{"output":"x"}' }], isError: false } }] },
  ],
  tools: [{ name: 'mock.echo', description: 'Echo', inputSchema: { type: 'object', properties: { input: { type: 'string' } } } }],
};

class FixtureTransport implements HttpSseTransport {
  lastRequest?: HttpSseRequest;
  constructor(private readonly frames: string[]) {}
  async *stream(request: HttpSseRequest): AsyncIterable<string> {
    this.lastRequest = request;
    for (const frame of this.frames) yield frame;
  }
}
const collect = async (adapter: OpenAIChatAdapter | OpenAIResponsesAdapter | AnthropicMessagesAdapter | GoogleGenerateContentAdapter) =>
  [...await (async () => { const events=[]; for await (const e of new ModelGatewayService(adapter).invoke(request)) events.push(e); return events; })()];
const anthropicRequestFixture = JSON.parse(readFileSync(new URL('./fixtures/protocol/anthropic-messages-request.json', import.meta.url), 'utf8')) as unknown;

describe('native QMP protocol adapters', () => {
  it('exposes only explicitly permitted tools in both policy formats', () => {
    expect([...permittedToolNames({ read: true, edit: false, write: 'true', bash: 1 })]).toEqual(['read']);
    expect([...permittedToolNames(['read', 'read', false])]).toEqual(['read']);
    expect(permittedToolNames(undefined).size).toBe(0);
  });

  it('maps dotted tool names to wire-safe provider names across adapters', () => {
    const dotted: ModelRequest = {
      ...request,
      tools: [{ name: 'memory.global.write', description: 'Write global memory', inputSchema: { type: 'object', properties: { key: { type: 'string' }, value: { type: 'string' } } } }],
      toolChoice: { type: 'specific', name: 'memory.global.write' },
      messages: [
        request.messages[0],
        request.messages[1],
        { id: 'a-dot', role: 'assistant', content: [{ type: 'tool_call', call: { id: 'call-dot', name: 'memory.global.write', arguments: { key: 'k', value: 'v' } } }] },
        { id: 't-dot', role: 'tool', content: [{ type: 'tool_result', result: { callId: 'call-dot', content: [{ type: 'text', text: '{"ok":true}' }], isError: false } }] },
      ],
    };
    const wireName = encodeProviderToolName('memory.global.write');
    expect(wireName).toMatch(/^[a-zA-Z0-9_-]+$/);
    const chatBody = encodeOpenAIChatRequest(dotted) as { tools: Array<{ function: { name: string } }>; tool_choice: { function: { name: string } }; messages: Array<Record<string, unknown>> };
    expect(chatBody.tools[0].function.name).toBe(wireName);
    expect(chatBody.tool_choice).toEqual({ type: 'function', function: { name: wireName } });
    expect(chatBody.messages.some((message) => message.role === 'assistant' && Array.isArray(message.tool_calls)
      && (message.tool_calls as Array<{ function: { name: string } }>).some((call) => call.function.name === wireName))).toBe(true);
    expect(decodeOpenAIChatChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: wireName } }] } }] }, ['memory.global.write']).tools?.[0]?.name).toBe('memory.global.write');

    const responsesBody = encodeOpenAIResponsesRequest(dotted) as { tools: Array<{ name: string }>; tool_choice: { name: string }; input: Array<{ name?: string }> };
    expect(responsesBody.tools[0].name).toBe(wireName);
    expect(responsesBody.tool_choice).toEqual({ type: 'function', name: wireName });
    expect(responsesBody.input.some((item) => item.name === wireName)).toBe(true);

    const anthropicBody = encodeAnthropicMessagesRequest(dotted) as { tools: Array<{ name: string }>; tool_choice: { name: string }; messages: Array<{ content: Array<{ name?: string }> }> };
    expect(anthropicBody.tools[0].name).toBe(wireName);
    expect(anthropicBody.tool_choice).toEqual({ type: 'tool', name: wireName });
    expect(anthropicBody.messages.some((message) => message.content.some((block) => block.name === wireName))).toBe(true);

    const googleOnly: ModelRequest = {
      protocolVersion: dotted.protocolVersion, requestId: dotted.requestId, invocationId: dotted.invocationId, model: dotted.model,
      tools: dotted.tools, toolChoice: dotted.toolChoice,
      messages: [
        { id: 'u', role: 'user', content: [{ type: 'text', text: 'go' }] },
        { id: 'a', role: 'assistant', content: [{ type: 'tool_call', call: { id: 'call-dot', name: 'memory.global.write', arguments: { key: 'k', value: 'v' } } }] },
        { id: 't', role: 'tool', content: [{ type: 'tool_result', result: { callId: 'call-dot', content: [{ type: 'text', text: '{}' }], isError: false } }] },
      ],
    };
    const googleBody = encodeGoogleGenerateContentRequest(googleOnly) as { tools: Array<{ functionDeclarations: Array<{ name: string }> }>; toolConfig: { functionCallingConfig: { allowedFunctionNames: string[] } } };
    expect(googleBody.tools[0].functionDeclarations[0].name).toBe(wireName);
    expect(googleBody.toolConfig.functionCallingConfig.allowedFunctionNames).toEqual([wireName]);
  });

  it('keeps Responses tool calls adjacent to their outputs when the assistant also sends text', () => {
    const mixed = structuredClone(request);
    mixed.messages[2].content.unshift({ type: 'text', text: 'Checking.' });
    const body = encodeOpenAIResponsesRequest(mixed);
    expect((body.input as unknown[]).slice(-3)).toEqual([
      { role: 'assistant', content: 'Checking.' },
      expect.objectContaining({ type: 'function_call', call_id: 'call-1' }),
      expect.objectContaining({ type: 'function_call_output', call_id: 'call-1' }),
    ]);
  });

  it('replays OpenAI Responses state only with its verified history prefix and captures the new response id', async () => {
    const continuation={payload:{responseId:'resp-previous'},historyMessageCount:2};
    const encoded=encodeOpenAIResponsesRequest(request,continuation) as {previous_response_id:string;input:Array<Record<string,unknown>>};
    expect(encoded.previous_response_id).toBe('resp-previous');
    expect(encoded.input).toHaveLength(1);
    expect(encoded.input[0]).toMatchObject({type:'function_call_output',call_id:'call-1'});
    const transport=new FixtureTransport([JSON.stringify({type:'response.completed',response:{id:'resp-current',usage:{input_tokens:5,output_tokens:2}}})]);
    const events=[];
    for await(const event of new ModelGatewayService(new OpenAIResponsesAdapter('fixture',transport)).invoke(request,undefined,continuation))events.push(event);
    expect(transport.lastRequest?.body).toMatchObject({previous_response_id:'resp-previous'});
    expect(events.find((event)=>event.type==='response.completed')).toMatchObject({response:{providerState:{responseId:'resp-current'}}});
    const nextTurn:ModelRequest={...request,messages:[...request.messages.slice(0,2),
      {id:'prior-response',role:'assistant',content:[{type:'text',text:'already stored upstream'}]},
      {id:'new-user',role:'user',content:[{type:'text',text:'next question'}]}]};
    expect(encodeOpenAIResponsesRequest(nextTurn,continuation).input).toEqual([{role:'user',content:'next question'}]);
    expect(encodeOpenAIResponsesRequest(request)).not.toHaveProperty('previous_response_id');
  });

  it('encodes only a validated Responses reasoning effort provider option', () => {
    expect(encodeOpenAIResponsesRequest({ ...request, providerOptions: { 'openai-responses': { reasoning: { effort: 'none' } } } }))
      .toMatchObject({ reasoning: { effort: 'none' } });
    expect(() => encodeOpenAIResponsesRequest({ ...request, providerOptions: { 'openai-responses': { reasoning: { effort: 'disabled' } } } }))
      .toThrow(/reasoning option must set effort/);
    expect(() => encodeOpenAIResponsesRequest({ ...request, providerOptions: { 'openai-chat': { thinking: { type: 'disabled' } } } }))
      .toThrow(/provider options for another adapter/);
  });

  it('encodes OpenAI Chat requests and assembles streamed tool calls and usage', async () => {
    const transport = new FixtureTransport([
      JSON.stringify({ id: 'c1', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-2', type: 'function', function: { name: encodeProviderToolName('mock.echo'), arguments: '{"input":' } }] }, finish_reason: null }] }),
      JSON.stringify({ id: 'c1', choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"y"}' } }] }, finish_reason: null }] }),
      JSON.stringify({ id: 'c1', choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
      JSON.stringify({ id: 'c1', choices: [], usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 } }),
      '[DONE]',
    ]);
    const events = await collect(new OpenAIChatAdapter('fixture', transport));
    expect(transport.lastRequest?.url).toBe('https://api.openai.com/v1/chat/completions');
    const body = transport.lastRequest?.body as { messages: Array<Record<string, unknown>>; stream_options: unknown };
    expect(body.messages.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))).toBe(true);
    expect(body.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'call-1')).toBe(true);
    expect(encodeOpenAIChatRequest({ ...request, providerOptions: { 'openai-chat': { thinking: { type: 'disabled' } } } }))
      .toMatchObject({ thinking: { type: 'disabled' } });
    expect(() => encodeOpenAIChatRequest({ ...request, providerOptions: { 'anthropic-messages': { thinking: { type: 'disabled' } } } }))
      .toThrow(/provider options for another adapter/);
    expect(events.find((e) => e.type === 'tool_call.completed')).toMatchObject({ call: { id: 'call-2', name: 'mock.echo', arguments: { input: 'y' } } });
    expect(events.find((e) => e.type === 'response.completed')).toMatchObject({ response: { finishReason: 'tool_calls', usage: { inputTokens: 11, outputTokens: 4 } } });
  });

  it('rejects in-band failures even after a finish reason without exposing upstream details', async () => {
    const failure = JSON.stringify({ error: { message: 'private upstream detail' } });
    const chat = new OpenAIChatAdapter('fixture', new FixtureTransport([
      JSON.stringify({ choices: [{ delta: { content: 'partial' }, finish_reason: 'stop' }] }), failure, '[DONE]',
    ]));
    const responses = new OpenAIResponsesAdapter('fixture', new FixtureTransport([
      JSON.stringify({ type: 'response.output_text.delta', delta: 'partial' }),
      JSON.stringify({ type: 'response.failed', response: { error: { message: 'private upstream detail' } } }),
    ]));
    const google = new GoogleGenerateContentAdapter('fixture', new FixtureTransport([
      JSON.stringify({ candidates: [{ content: { parts: [{ text: 'partial' }] }, finishReason: 'STOP' }] }), failure,
    ]));
    for (const adapter of [chat, responses, google]) {
      const events = await collect(adapter);
      expect(events.at(-1)).toMatchObject({ type: 'response.failed', error: { retryable: false } });
      expect(events.some(event => event.type === 'response.completed')).toBe(false);
      expect(JSON.stringify(events)).not.toContain('private upstream detail');
    }
  });

  it('sends historical image parts through the OpenAI Chat adapter', async () => {
    const imageRequest: ModelRequest = {
      ...request,
      messages: [
        { id: 'u-image', role: 'user', content: [{ type: 'image', source: { type: 'inline', mediaType: 'image/png', data: 'AA==' } }] },
        { id: 'u-text', role: 'user', content: [{ type: 'text', text: 'what is in the picture?' }] },
      ],
    };
    const transport = new FixtureTransport([
      JSON.stringify({ choices: [{ delta: { content: 'a pixel' }, finish_reason: 'stop' }] }),
      '[DONE]',
    ]);
    const events = [];
    for await (const event of new ModelGatewayService(new OpenAIChatAdapter('fixture', transport)).invoke(imageRequest)) events.push(event);
    expect(transport.lastRequest?.body).toBeDefined();
    expect(JSON.stringify(transport.lastRequest?.body)).toContain('image_url');
    expect(events.find((event) => event.type === 'response.completed')).toMatchObject({ response: { finishReason: 'stop' } });
  });

  it('does not accept OpenAI Chat DONE without a finish reason as a completed response', async () => {
    const events = await collect(new OpenAIChatAdapter('fixture', new FixtureTransport([
      JSON.stringify({ choices: [{ delta: { content: 'partial' }, finish_reason: null }] }),
      '[DONE]',
    ])));
    expect(events.some((event) => event.type === 'response.completed')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'response.failed', error: { code: 'missing_terminal_event' } });
  });

  it('does not release partial OpenAI Chat tool calls when the provider ends at the token limit', async () => {
    const events = await collect(new OpenAIChatAdapter('fixture', new FixtureTransport([
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'partial-call', type: 'function', function: { name: encodeProviderToolName('mock.echo'), arguments: '{"input":"x"}' } }] }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] }),
      '[DONE]',
    ])));
    expect(events.some((event) => event.type === 'tool_call.completed')).toBe(false);
    expect(events.find((event) => event.type === 'response.completed')).toMatchObject({
      response: { finishReason: 'length', message: { content: [] } },
    });
  });

  it('converts deprecated OpenAI Chat function_call deltas into a canonical tool call', async () => {
    const events = await collect(new OpenAIChatAdapter('fixture', new FixtureTransport([
      JSON.stringify({ choices: [{ delta: { function_call: { name: encodeProviderToolName('mock.echo'), arguments: '{"input":' } }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ delta: { function_call: { arguments: '"legacy"}' } }, finish_reason: 'function_call' }] }),
      '[DONE]',
    ])));
    expect(events.find((event) => event.type === 'tool_call.completed')).toMatchObject({
      call: { id: 'inv-1:tool:0', name: 'mock.echo', arguments: { input: 'legacy' } },
    });
    expect(events.find((event) => event.type === 'response.completed')).toMatchObject({
      response: { finishReason: 'tool_calls', message: { content: [{ type: 'tool_call' }] } },
    });
  });

  it('maps OpenAI Chat stop and future finish reasons without losing a terminal response', async () => {
    for (const [provider, canonical] of [['stop', 'stop'], ['future_finish_reason', 'unknown']] as const) {
      const events = await collect(new OpenAIChatAdapter('fixture', new FixtureTransport([
        JSON.stringify({ choices: [{ delta: { content: 'answer' }, finish_reason: provider }] }), '[DONE]',
      ])));
      expect(events.find((event) => event.type === 'response.completed')).toMatchObject({
        response: { finishReason: canonical, message: { content: [{ type: 'text', text: 'answer' }] } },
      });
    }
  });

  it('preserves OpenAI Chat refusal content and maps every supported finish reason', async () => {
    const transport = new FixtureTransport([
      JSON.stringify({ choices: [{ delta: { refusal: 'I cannot ' }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ delta: { refusal: 'help with that.' }, finish_reason: 'content_filter' }] }),
      '[DONE]',
    ]);
    const events = await collect(new OpenAIChatAdapter('fixture', transport));
    expect(events.find((event) => event.type === 'content.completed')).toMatchObject({
      content: { type: 'refusal', text: 'I cannot help with that.' },
    });
    expect(events.find((event) => event.type === 'response.completed')).toMatchObject({
      response: { finishReason: 'content_filter', message: { content: [{ type: 'refusal', text: 'I cannot help with that.' }] } },
    });
  });

  it('maps OpenAI Responses refusal deltas and incomplete output limits into canonical output', async () => {
    const transport = new FixtureTransport([
      JSON.stringify({ type: 'response.refusal.delta', delta: 'I cannot provide that.' }),
      JSON.stringify({ type: 'response.incomplete', response: {
        id: 'resp-incomplete', incomplete_details: { reason: 'max_output_tokens' },
        usage: { input_tokens: 4, output_tokens: 2 },
      } }),
    ]);
    const events = [];
    for await (const event of new ModelGatewayService(new OpenAIResponsesAdapter('fixture', transport)).invoke(request)) events.push(event);
    expect(events.find((event) => event.type === 'content.completed')).toMatchObject({
      content: { type: 'refusal', text: 'I cannot provide that.' },
    });
    expect(events.at(-1)).toMatchObject({ type: 'response.completed', response: {
      finishReason: 'length', providerState: { responseId: 'resp-incomplete' },
      usage: { inputTokens: 4, outputTokens: 2 },
    } });

    for (const [reason, canonical] of [
      ['max_messages', 'length'], ['content_filter', 'content_filter'], ['steered', 'continuation_required'],
      ['future_reason', 'unknown'],
    ] as const) {
      const responseEvents = [];
      const adapter = new OpenAIResponsesAdapter('fixture', new FixtureTransport([JSON.stringify({
        type: 'response.incomplete', response: { incomplete_details: { reason } },
      })]));
      for await (const event of new ModelGatewayService(adapter).invoke(request)) responseEvents.push(event);
      expect(responseEvents.at(-1)).toMatchObject({
        type: 'response.completed', response: { finishReason: canonical },
      });
    }
  });

  it('does not release OpenAI Responses function calls from an incomplete response', async () => {
    const transport = new FixtureTransport([
      JSON.stringify({ type: 'response.output_item.done', item: {
        type: 'function_call', call_id: 'partial-call', name: encodeProviderToolName('mock.echo'), arguments: '{"input":"x"}',
      } }),
      JSON.stringify({ type: 'response.incomplete', response: {
        id: 'resp-incomplete', incomplete_details: { reason: 'max_output_tokens' },
      } }),
    ]);
    const events = [];
    for await (const event of new ModelGatewayService(new OpenAIResponsesAdapter('fixture', transport)).invoke(request)) events.push(event);
    expect(events.some((event) => event.type === 'tool_call.completed')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'response.completed', response: {
      finishReason: 'length', message: { content: [] },
    } });
  });

  it('maps Anthropic Messages stream lifecycle, tool-use JSON, and token usage', async () => {
    const transport = new FixtureTransport([
      JSON.stringify({ type: 'message_start', message: { id: 'msg', usage: { input_tokens: 8 } } }),
      JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu-1', name: encodeProviderToolName('mock.echo'), input: {} } }),
      JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"input":"z"}' } }),
      JSON.stringify({ type: 'content_block_stop', index: 0 }),
      JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 8, cache_read_input_tokens: 4, cache_creation_input_tokens: 1, output_tokens: 3 } }),
      JSON.stringify({ type: 'message_stop' }),
    ]);
    const events = await collect(new AnthropicMessagesAdapter('fixture', transport));
    const body = transport.lastRequest?.body as { system: string; messages: Array<{ role: string; content: Array<Record<string, unknown>> }> };
    expect(transport.lastRequest?.headers['anthropic-version']).toBeTruthy();
    expect(body.system).toBe('Be useful.');
    expect(body.messages.some((m) => m.role === 'assistant' && m.content.some((c) => c.type === 'tool_use'))).toBe(true);
    expect(body.messages.some((m) => m.content.some((c) => c.type === 'tool_result'))).toBe(true);
    expect(events.find((e) => e.type === 'response.completed')).toMatchObject({ response: { finishReason: 'tool_calls', usage: { inputTokens: 13, outputTokens: 3, totalTokens: 16, cachedInputTokens: 4, cacheWriteTokens: 1 } } });
  });

  it('forwards only the configured Anthropic thinking mode', () => {
    const configured: ModelRequest = { ...request, providerOptions: { 'anthropic-messages': { thinking: { type: 'disabled' } } } };
    expect(encodeAnthropicMessagesRequest(configured)).toMatchObject({ thinking: { type: 'disabled' } });
    expect(() => encodeAnthropicMessagesRequest({ ...configured, providerOptions: { 'anthropic-messages': { thinking: { type: 'invalid' } } } }))
      .toThrow(/thinking option must set type/);
    expect(() => encodeAnthropicMessagesRequest({ ...configured, providerOptions: { 'openai-chat': { thinking: { type: 'disabled' } } } }))
      .toThrow(/provider options for another adapter/);
  });

  it('does not accept Anthropic message_stop without a stop reason as a completed response', async () => {
    const events = await collect(new AnthropicMessagesAdapter('fixture', new FixtureTransport([
      JSON.stringify({ type: 'message_start', message: { id: 'msg', usage: { input_tokens: 2 } } }),
      JSON.stringify({ type: 'message_stop' }),
    ])));
    expect(events.some((event) => event.type === 'response.completed')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'response.failed', error: { code: 'missing_terminal_event' } });
  });

  it('maps a late Anthropic refusal after streamed text and maps finish reasons', async () => {
    const refusalTransport = new FixtureTransport([
      JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial unsafe output' } }),
      JSON.stringify({ type: 'content_block_stop', index: 0 }),
      JSON.stringify({ type: 'message_delta', delta: {}, usage: { output_tokens: 2 } }),
      JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'pending', name: 'mock.echo', input: {} } }),
      JSON.stringify({ type: 'content_block_stop', index: 1 }),
      JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'refusal' }, stop_details: { explanation: 'Policy refusal.' } }),
      JSON.stringify({ type: 'message_stop' }),
    ]);
    const refusalEvents = await collect(new AnthropicMessagesAdapter('fixture', refusalTransport));
    expect(refusalEvents.some((event) => event.type === 'tool_call.completed')).toBe(false);
    expect(refusalEvents.filter((event) => event.type === 'text.delta')).toMatchObject([{ text: 'partial unsafe output' }]);
    expect(refusalEvents.find((event) => event.type === 'content.completed')).toMatchObject({
      content: { type: 'refusal', text: 'Policy refusal.' },
    });
    expect(refusalEvents.find((event) => event.type === 'response.completed')).toMatchObject({
      response: { finishReason: 'refusal', message: { content: [{ type: 'refusal', text: 'Policy refusal.' }] } },
    });

    for (const [stopReason, canonical] of [
      ['end_turn', 'stop'], ['stop_sequence', 'stop'], ['max_tokens', 'length'],
      ['model_context_window_exceeded', 'length'], ['pause_turn', 'continuation_required'],
      ['future_stop_reason', 'unknown'],
    ] as const) {
      const transport = new FixtureTransport([
        JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
        JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'answer' } }),
        JSON.stringify({ type: 'content_block_stop', index: 0 }),
        JSON.stringify({ type: 'message_delta', delta: { stop_reason: stopReason } }),
        JSON.stringify({ type: 'message_stop' }),
      ]);
      const events = await collect(new AnthropicMessagesAdapter('fixture', transport));
      expect(events.find((event) => event.type === 'text.delta')).toMatchObject({ text: 'answer' });
      expect(events.find((event) => event.type === 'response.completed')).toMatchObject({ response: { finishReason: canonical } });
    }
  });

  it('maps Google finish reasons and keeps tool calls canonical', async () => {
    const cases = [
      ['STOP', 'stop'], ['MAX_TOKENS', 'length'], ['SAFETY', 'content_filter'],
      ['RECITATION', 'content_filter'], ['BLOCKLIST', 'content_filter'],
      ['PROHIBITED_CONTENT', 'content_filter'], ['SPII', 'content_filter'],
      ['LANGUAGE', 'content_filter'], ['IMAGE_SAFETY', 'content_filter'],
      ['IMAGE_PROHIBITED_CONTENT', 'content_filter'], ['IMAGE_RECITATION', 'content_filter'],
      ['ESCALATION', 'content_filter'], ['PUP_LIMITED_DISABLED', 'content_filter'],
      ['CONTINUATION', 'continuation_required'], ['OTHER', 'unknown'], ['IMAGE_OTHER', 'unknown'],
      ['NO_IMAGE', 'unknown'], ['MALFORMED_FUNCTION_CALL', 'unknown'], ['UNEXPECTED_TOOL_CALL', 'unknown'],
      ['TOO_MANY_TOOL_CALLS', 'unknown'], ['MISSING_THOUGHT_SIGNATURE', 'unknown'],
      ['MALFORMED_RESPONSE', 'unknown'], ['FUTURE_REASON', 'unknown'],
    ] as const;
    for (const [providerReason, canonicalReason] of cases) {
      const transport = new FixtureTransport([JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'result' }] }, finishReason: providerReason }],
      })]);
      const events = await collect(new GoogleGenerateContentAdapter('fixture', transport));
      expect(events.find((event) => event.type === 'response.completed'))
        .toMatchObject({ response: { finishReason: canonicalReason } });
    }
    const unspecified = await collect(new GoogleGenerateContentAdapter('fixture', new FixtureTransport([JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] }, finishReason: 'FINISH_REASON_UNSPECIFIED' }],
    })])));
    expect(unspecified.find((event) => event.type === 'response.failed')).toMatchObject({
      error: { code: 'missing_terminal_event' },
    });
    const transport = new FixtureTransport([JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: encodeProviderToolName('mock.echo'), args: { input: 'x' } } }] }, finishReason: 'STOP' }],
    })]);
    const events = await collect(new GoogleGenerateContentAdapter('fixture', transport));
    expect(events.find((event) => event.type === 'response.completed'))
      .toMatchObject({ response: { finishReason: 'tool_calls', message: { content: [{ type: 'tool_call' }] } } });
  });

  it('maps Google prompt-level blocks without candidates to a completed content-filter response', async () => {
    for (const [blockReason, canonical] of [
      ['SAFETY', 'content_filter'], ['OTHER', 'content_filter'], ['BLOCKLIST', 'content_filter'],
      ['PROHIBITED_CONTENT', 'content_filter'], ['IMAGE_SAFETY', 'content_filter'], ['FUTURE_BLOCK_REASON', 'unknown'],
    ] as const) {
      const transport = new FixtureTransport([JSON.stringify({
        promptFeedback: { blockReason },
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 0, totalTokenCount: 12 },
      })]);
      const events = await collect(new GoogleGenerateContentAdapter('fixture', transport));
      expect(events.some((event) => event.type === 'response.failed')).toBe(false);
      expect(events.find((event) => event.type === 'response.completed')).toMatchObject({
        response: { finishReason: canonical, message: { content: [] }, usage: { inputTokens: 12, outputTokens: 0 } },
      });
    }
    const unspecified = await collect(new GoogleGenerateContentAdapter('fixture', new FixtureTransport([JSON.stringify({
      promptFeedback: { blockReason: 'BLOCK_REASON_UNSPECIFIED' },
    })])));
    expect(unspecified.at(-1)).toMatchObject({ type: 'response.failed', error: { code: 'missing_terminal_event' } });
  });

  it('matches the versioned Anthropic Messages request fixture', () => {
    expect(encodeAnthropicMessagesRequest(request)).toEqual(anthropicRequestFixture);
  });

  it('encodes non-text tool result content instead of dropping it', () => {
    const imageResultRequest: ModelRequest = {
      ...request,
      messages: request.messages.map((message) => message.id === 't1' ? {
        ...message,
        content: [{ type: 'tool_result', result: {
          callId: 'call-1', content: [{ type: 'image', source: { type: 'inline', mediaType: 'image/png', data: 'AA==' } }], isError: false,
        } }],
      } : message),
    };
    expect(JSON.stringify(encodeOpenAIChatRequest(imageResultRequest))).toContain('image_url');
    expect(JSON.stringify(encodeOpenAIResponsesRequest(imageResultRequest))).toContain('input_image');
    expect(JSON.stringify(encodeAnthropicMessagesRequest(imageResultRequest))).toContain('"type":"image"');
    expect(JSON.stringify(encodeGoogleGenerateContentRequest(imageResultRequest))).toContain('inlineData');
    const mediaResultRequest: ModelRequest = {
      ...request,
      messages: request.messages.map((message) => message.id === 't1' ? {
        ...message,
        content: [{ type: 'tool_result', result: {
          callId: 'call-1', content: [
            { type: 'audio', source: { type: 'inline', mediaType: 'audio/wav', data: 'AA==' } },
            { type: 'video', source: { type: 'inline', mediaType: 'video/mp4', data: 'AA==' } },
          ], isError: false,
        } }],
      } : message),
    };
    expect(JSON.stringify(encodeOpenAIChatRequest(mediaResultRequest))).toContain('input_audio');
    expect(JSON.stringify(encodeGoogleGenerateContentRequest(mediaResultRequest))).toContain('video/mp4');
    expect(JSON.stringify(encodeAnthropicMessagesRequest(mediaResultRequest))).toContain('[audio audio/wav]');
  });

  it('omits blank OpenAI Chat system messages while preserving instructions and tool calls', () => {
    for (const text of ['', '   ']) {
      const encoded = encodeOpenAIChatRequest({ ...request, messages: [
        { id: 'blank', role: 'system', content: [{ type: 'text', text }] },
        ...request.messages,
      ] });
      expect(encoded.messages).toEqual(encodeOpenAIChatRequest(request).messages);
      expect(encoded.messages).toContainEqual({ role: 'system', content: 'Be useful.' });
    }
  });

  it('preserves every tool result when one QMP tool message contains several results', () => {
    const multiResultRequest: ModelRequest = {
      ...request,
      messages: request.messages.map((message) => message.id === 't1' ? {
        ...message,
        content: [
          { type: 'tool_result', result: { callId: 'call-1', content: [{ type: 'text', text: 'one' }], isError: false } },
          { type: 'tool_result', result: { callId: 'call-2', content: [{ type: 'text', text: 'two' }], isError: false } },
        ],
      } : message),
    };
    const encoded = encodeOpenAIChatRequest(multiResultRequest) as { messages: Array<Record<string, unknown>> };
    expect(encoded.messages.filter((message) => message.role === 'tool')).toEqual([
      { role: 'tool', tool_call_id: 'call-1', content: 'one' },
      { role: 'tool', tool_call_id: 'call-2', content: 'two' },
    ]);
  });

  it('maps Google GenerateContent roles, function results, streamed parts, and usage', async () => {
    const transport = new FixtureTransport([JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: 'done' }, { functionCall: { name: encodeProviderToolName('mock.echo'), args: { input: 'g' } } }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, totalTokenCount: 9 },
    })]);
    const events = await collect(new GoogleGenerateContentAdapter('fixture', transport));
    expect(transport.lastRequest?.url).toContain(':streamGenerateContent?alt=sse');
    expect(transport.lastRequest?.headers['x-goog-api-key']).toBe('fixture');
    const body = transport.lastRequest?.body as { systemInstruction: unknown; contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
    expect(body.systemInstruction).toBeTruthy();
    expect(body.contents.some((c) => c.role === 'model' && c.parts.some((p) => p.functionCall))).toBe(true);
    expect(body.contents.some((c) => c.role === 'user' && c.parts.some((p) => p.functionResponse))).toBe(true);
    expect(events.find((e) => e.type === 'response.completed')).toMatchObject({ response: { finishReason: 'tool_calls', usage: { inputTokens: 7, outputTokens: 2 } } });
  });

  it('does not release Google function calls when the candidate did not stop normally', async () => {
    const events = await collect(new GoogleGenerateContentAdapter('fixture', new FixtureTransport([JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: encodeProviderToolName('mock.echo'), args: { input: 'partial' } } }] }, finishReason: 'MAX_TOKENS' }],
    })])));
    expect(events.some((event) => event.type === 'tool_call.completed')).toBe(false);
    expect(events.find((event) => event.type === 'response.completed')).toMatchObject({
      response: { finishReason: 'length', message: { content: [] } },
    });
  });
});

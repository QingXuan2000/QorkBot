import type { ModelRequest } from './protocol/index.js';
import type { ProviderStateContinuation } from './service.js';

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

export function encodeOpenAIResponsesRequest(request: ModelRequest, providerState?: ProviderStateContinuation): JsonObject {
  const continuation = object(providerState?.payload);
  const responseId = typeof continuation?.responseId === 'string' && continuation.responseId.trim() ? continuation.responseId : undefined;
  const historyMessageCount = providerState?.historyMessageCount;
  if (providerState && (responseId === undefined || typeof historyMessageCount !== 'number' || !Number.isSafeInteger(historyMessageCount)
    || historyMessageCount < 0 || historyMessageCount > request.messages.length)) {
    throw new Error('OpenAI Responses Provider State is malformed or incompatible with this request.');
  }
  let messages = request.messages;
  if (responseId !== undefined && historyMessageCount !== undefined) {
    messages = request.messages.slice(historyMessageCount);
    if (messages[0]?.role === 'assistant') messages = messages.slice(1);
  }
  const input: JsonObject[] = [];
  for (const message of messages) {
    const inputStart = input.length;
    let text = '';
    for (const part of message.content) {
      if (part.type === 'text') text += part.text;
      else if (part.type === 'tool_call') {
        input.push({ type: 'function_call', call_id: part.call.id, name: part.call.name, arguments: JSON.stringify(part.call.arguments) });
      } else if (part.type === 'tool_result') {
        if (part.result.content.some((item) => item.type !== 'text')) throw new Error('OpenAI Responses does not support non-text tool result content.');
        input.push({ type: 'function_call_output', call_id: part.result.callId, output: part.result.content.map((item) => item.type === 'text' ? item.text : '').join('') });
      } else if (part.type === 'refusal') {
        text += part.text ?? '';
      } else {
        throw new Error('OpenAI Responses adapter does not support QMP content part: ' + part.type);
      }
    }
    if (message.role !== 'tool' && (text.length > 0 || input.length === inputStart)) {
      // Keep assistant text before its calls so the outputs immediately follow the call group.
      input.splice(inputStart, 0, { role: message.role, content: text });
    }
  }

  const body: JsonObject = { model: request.model, input, stream: true, ...(responseId ? { previous_response_id: responseId } : {}) };
  const providerOptions = request.providerOptions;
  if (providerOptions && Object.keys(providerOptions).some((key) => key !== 'openai-responses')) {
    throw new Error('OpenAI Responses adapter received provider options for another adapter.');
  }
  const responsesOptions = providerOptions?.['openai-responses'];
  if (responsesOptions) {
    if (Object.keys(responsesOptions).some((key) => key !== 'reasoning')) {
      throw new Error('OpenAI Responses supports only the configured reasoning provider option.');
    }
    const reasoning = responsesOptions.reasoning;
    if (reasoning !== undefined) {
      if (reasoning === null || typeof reasoning !== 'object' || Array.isArray(reasoning)
        || Object.keys(reasoning).some((key) => key !== 'effort')
        || !['none', 'low', 'high', 'max'].includes(String((reasoning as Record<string, unknown>).effort))) {
        throw new Error('OpenAI Responses reasoning option must set effort to none, low, high, or max.');
      }
      body.reasoning = reasoning;
    }
  }
  if (request.tools?.length) {
    body.tools = request.tools.map((tool) => ({
      type: 'function', name: tool.name, description: tool.description,
      parameters: tool.inputSchema, strict: tool.strict ?? false,
    }));
  }
  if (request.toolChoice) {
    body.tool_choice = request.toolChoice.type === 'specific'
      ? { type: 'function', name: request.toolChoice.name }
      : request.toolChoice.type;
  }
  if (request.generation?.temperature !== undefined) body.temperature = request.generation.temperature;
  if (request.generation?.topP !== undefined) body.top_p = request.generation.topP;
  if (request.generation?.maxOutputTokens !== undefined) body.max_output_tokens = request.generation.maxOutputTokens;
  if (request.generation?.stopSequences !== undefined) body.stop = request.generation.stopSequences;
  if (request.responseFormat?.type === 'json') body.text = { format: { type: 'json_object' } };
  if (request.responseFormat?.type === 'json_schema') {
    body.text = { format: { type: 'json_schema', name: request.responseFormat.name, schema: request.responseFormat.schema, strict: request.responseFormat.strict ?? false } };
  }
  return body;
}

export type OpenAIResponsesDecodedEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'refusal_delta'; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: Record<string, unknown> }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'completed'; usage?: { inputTokens: number; outputTokens: number }; responseId?: string; finishReason?: 'length' | 'content_filter' | 'continuation_required' | 'unknown' };

export function decodeOpenAIResponsesEvent(value: unknown): OpenAIResponsesDecodedEvent | null {
  const event = object(value);
  if (!event || typeof event.type !== 'string') throw new Error('Invalid OpenAI Responses event.');
  if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') return { type: 'text_delta', text: event.delta };
  if (event.type === 'response.refusal.delta' && typeof event.delta === 'string') return { type: 'refusal_delta', text: event.delta };
  if (event.type === 'response.output_item.done') {
    const item = object(event.item);
    if (item?.type !== 'function_call') return null;
    if (typeof item.call_id !== 'string' || typeof item.name !== 'string' || typeof item.arguments !== 'string') throw new Error('Invalid OpenAI Responses function call.');
    const args = object(JSON.parse(item.arguments));
    if (!args) throw new Error('OpenAI Responses tool arguments must be a JSON object.');
    return { type: 'tool_call', id: item.call_id, name: item.name, arguments: args };
  }
  if (event.type === 'response.completed') {
    const response = object(event.response);
    const usage = object(response?.usage);
    if (usage && Number.isSafeInteger(usage.input_tokens) && Number.isSafeInteger(usage.output_tokens)) {
      return { type: 'completed', usage: { inputTokens: Number(usage.input_tokens), outputTokens: Number(usage.output_tokens) }, ...(typeof response?.id === 'string' ? { responseId: response.id } : {}) };
    }
    return { type: 'completed', ...(typeof response?.id === 'string' ? { responseId: response.id } : {}) };
  }
  if (event.type === 'response.incomplete') {
    const response = object(event.response);
    const details = object(response?.incomplete_details);
    const reason = details?.reason === 'max_output_tokens' || details?.reason === 'max_messages' ? 'length'
      : details?.reason === 'content_filter' ? 'content_filter'
        : details?.reason === 'steered' ? 'continuation_required' : 'unknown';
    const usage = object(response?.usage);
    return {
      type: 'completed', finishReason: reason,
      ...(usage && Number.isSafeInteger(usage.input_tokens) && Number.isSafeInteger(usage.output_tokens)
        ? { usage: { inputTokens: Number(usage.input_tokens), outputTokens: Number(usage.output_tokens) } } : {}),
      ...(typeof response?.id === 'string' ? { responseId: response.id } : {}),
    };
  }
  if (event.type === 'response.failed' || event.type === 'error') throw new Error('OpenAI Responses stream reported a failure.');
  return null;
}

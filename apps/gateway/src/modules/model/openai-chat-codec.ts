import type { ModelRequest } from './protocol/index.js';
import { mediaDataUrl, textFromParts } from './media-codec.js';
import { decodeProviderToolName, encodeProviderToolName } from './provider-tool-name.js';

type Obj = Record<string, unknown>;
function obj(value: unknown): Obj | undefined { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : undefined; }
export function encodeOpenAIChatRequest(request: ModelRequest): Obj {
  const messages: Obj[] = [];
  for (const message of request.messages) {
    const media = message.content.filter((part) => part.type === 'image' || part.type === 'audio' || part.type === 'video' || part.type === 'file');
    const body: Obj = { role: message.role, content: media.length === 0
      ? message.content.filter((part) => part.type === 'text' || part.type === 'refusal')
        .map((part) => part.type === 'text' ? part.text : part.text ?? '').join('')
      : message.content.flatMap((part): Obj[] => {
        if (part.type === 'text') return [{ type: 'text', text: part.text }];
        if (part.type === 'refusal') return [{ type: 'text', text: part.text ?? '' }];
        if (part.type === 'image') {
          const url = mediaDataUrl(part.source);
          return url ? [{ type: 'image_url', image_url: { url } }] : [{ type: 'text', text: '[image]' }];
        }
        if (part.type === 'audio' && part.source.type === 'inline') {
          return [{ type: 'input_audio', input_audio: { data: part.source.data, format: part.source.mediaType.includes('wav') ? 'wav' : 'mp3' } }];
        }
        if (part.type === 'video' || part.type === 'audio' || part.type === 'file') return [{ type: 'text', text: textFromParts([part]) }];
        return [];
      }) };
    if (message.role === 'system' && typeof body.content === 'string' && !body.content.trim()) continue;
    const calls = message.content.filter((part) => part.type === 'tool_call');
    const results = message.content.filter((part) => part.type === 'tool_result');
    if (calls.length) body.tool_calls = calls.map((part) => part.type === 'tool_call' ? ({ id: part.call.id, type: 'function', function: { name: encodeProviderToolName(part.call.name), arguments: JSON.stringify(part.call.arguments) } }) : null);
    if (message.role === 'tool') {
      if (!results.length || results.length !== message.content.length) throw new Error('OpenAI Chat tool messages must contain only tool results.');
      for (const result of results) {
        if (result.type !== 'tool_result') throw new Error('OpenAI Chat tool messages must contain only tool results.');
        messages.push({ role: 'tool', tool_call_id: result.result.callId, content: textFromParts(result.result.content) });
        const toolMedia = result.result.content.filter((part) => part.type === 'image' || part.type === 'audio' || part.type === 'video');
        if (toolMedia.length) {
          messages.push({ role: 'user', content: toolMedia.flatMap((part): Obj[] => {
            if (part.type === 'image') {
              const url = mediaDataUrl(part.source);
              return url ? [{ type: 'image_url', image_url: { url } }] : [];
            }
            if (part.type === 'audio' && part.source.type === 'inline') {
              return [{ type: 'input_audio', input_audio: { data: part.source.data, format: part.source.mediaType.includes('wav') ? 'wav' : 'mp3' } }];
            }
            return [{ type: 'text', text: textFromParts([part]) }];
          }) });
        }
      }
    } else messages.push(body);
  }
  const body: Obj = { model: request.model, messages, stream: true, stream_options: { include_usage: true } };
  const providerOptions=request.providerOptions;
  if(providerOptions&&Object.keys(providerOptions).some((key)=>key!=='openai-chat'))throw new Error('OpenAI Chat adapter received provider options for another adapter.');
  const openAIOptions=providerOptions?.['openai-chat'];
  if(openAIOptions){
    if(Object.keys(openAIOptions).some((key)=>key!=='thinking'))throw new Error('OpenAI Chat supports only the configured thinking provider option.');
    const thinking=openAIOptions.thinking;
    if(thinking!==undefined){
      if(thinking===null||typeof thinking!=='object'||Array.isArray(thinking)
        ||Object.keys(thinking).some((key)=>key!=='type')||!['enabled','disabled'].includes(String((thinking as Record<string,unknown>).type)))
        throw new Error('OpenAI Chat thinking option must set type to enabled or disabled.');
      body.thinking=thinking;
    }
  }
  if (request.tools?.length) body.tools = request.tools.map((tool) => ({ type: 'function', function: { name: encodeProviderToolName(tool.name), description: tool.description, parameters: tool.inputSchema, strict: tool.strict } }));
  if (request.toolChoice) body.tool_choice = request.toolChoice.type === 'specific' ? { type: 'function', function: { name: encodeProviderToolName(request.toolChoice.name) } } : request.toolChoice.type === 'required' ? 'required' : request.toolChoice.type;
  if (request.generation?.temperature !== undefined) body.temperature = request.generation.temperature;
  if (request.generation?.topP !== undefined) body.top_p = request.generation.topP;
  if (request.generation?.maxOutputTokens !== undefined) body.max_completion_tokens = request.generation.maxOutputTokens;
  if (request.generation?.stopSequences !== undefined) body.stop = request.generation.stopSequences;
  if (request.responseFormat?.type === 'json') body.response_format = { type: 'json_object' };
  if (request.responseFormat?.type === 'json_schema') body.response_format = { type: 'json_schema', json_schema: { name: request.responseFormat.name, schema: request.responseFormat.schema, strict: request.responseFormat.strict ?? false } };
  return body;
}
export function decodeOpenAIChatChunk(value: unknown, knownNames?: readonly string[], rawNames = false): { content?: string; refusal?: string; tools?: Array<{ index: number; id?: string; name?: string; arguments?: string }>; functionCall?: { name?: string; arguments?: string }; usage?: { inputTokens: number; outputTokens: number }; finishReason?: string } {
  const chunk = obj(value); if (!chunk) throw new Error('Invalid OpenAI Chat chunk.');
  if (chunk.error != null) throw new Error('Provider stream reported a failure.');
  const usage = obj(chunk.usage);
  const normalized: { content?: string; refusal?: string; tools?: Array<{ index: number; id?: string; name?: string; arguments?: string }>; functionCall?: { name?: string; arguments?: string }; usage?: { inputTokens: number; outputTokens: number }; finishReason?: string } = {};
  if (usage && Number.isSafeInteger(usage.prompt_tokens) && Number.isSafeInteger(usage.completion_tokens)) normalized.usage = { inputTokens: Number(usage.prompt_tokens), outputTokens: Number(usage.completion_tokens) };
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  const choice = obj(choices[0]);
  const delta = obj(choice?.delta);
  if (typeof delta?.content === 'string') normalized.content = delta.content;
  if (typeof delta?.refusal === 'string') normalized.refusal = delta.refusal;
  const toolCalls = Array.isArray(delta?.tool_calls) ? delta.tool_calls : [];
  normalized.tools = toolCalls.flatMap((raw) => {
    const call = obj(raw), fn = obj(call?.function);
    if (!call || !Number.isInteger(call.index)) return [];
    return [{ index: Number(call.index), ...(typeof call.id === 'string' ? { id: call.id } : {}), ...(typeof fn?.name === 'string' ? { name: rawNames ? fn.name : decodeProviderToolName(fn.name, knownNames) } : {}), ...(typeof fn?.arguments === 'string' ? { arguments: fn.arguments } : {}) }];
  });
  const functionCall = obj(delta?.function_call);
  if (functionCall) normalized.functionCall = {
    ...(typeof functionCall.name === 'string' ? { name: rawNames ? functionCall.name : decodeProviderToolName(functionCall.name, knownNames) } : {}),
    ...(typeof functionCall.arguments === 'string' ? { arguments: functionCall.arguments } : {}),
  };
  if (typeof choice?.finish_reason === 'string') normalized.finishReason = choice.finish_reason;
  return normalized;
}

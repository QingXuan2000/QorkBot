import { ModelEventSchema, type ModelEvent, type ModelRequest, type ModelUsage, type JsonValue } from './protocol/index.js';
import type { CanonicalModelAdapter } from './service.js';
import { encodeOpenAIChatRequest, decodeOpenAIChatChunk } from './openai-chat-codec.js';
import { decodeProviderToolName, knownToolNames } from './provider-tool-name.js';
import { FetchHttpSseTransport, type HttpSseTransport } from './http-sse-transport.js';

export class OpenAIChatAdapter implements CanonicalModelAdapter {
  readonly id = 'openai-chat';
  readonly version = '1';
  constructor(private readonly apiKey: string, private readonly transport: HttpSseTransport = new FetchHttpSseTransport(), private readonly now: () => number = Date.now, private readonly apiBaseUrl = 'https://api.openai.com/v1') {
    if (!apiKey.trim()) throw new Error('OPENAI_API_KEY is required for the OpenAI Chat adapter.');
  }
  async *stream(request: ModelRequest, signal?: AbortSignal): AsyncIterable<ModelEvent> {
    if (request.reasoning || request.generation?.topK !== undefined || request.generation?.seed !== undefined) {
      throw new Error('OpenAI Chat adapter does not support the requested reasoning, topK, or seed configuration.');
    }
    if (request.messages.some((m) => m.content.some((p) => !['text','image','audio','video','file','tool_call','tool_result','refusal'].includes(p.type)))) throw new Error('OpenAI Chat adapter does not support this QMP content part.');
    let sequence=1, text='', refusalText='', finishReason:string|undefined, usage:ModelUsage|undefined, done=false;
    const tools=new Map<number,{id:string;name:string;arguments:string}>();
    const calls:Array<{id:string;name:string;arguments:Record<string,JsonValue>}>=[];
    const emit=(e:Record<string,unknown>)=>ModelEventSchema.parse({...e,invocationId:request.invocationId,sequence:sequence++,timestamp:this.now()});
    const toolNames=knownToolNames(request);
    yield emit({type:'response.started',responseId:request.invocationId+':response'});
    const endpoint=this.apiBaseUrl.replace(/\/$/,'')+'/chat/completions';
    for await (const payload of this.transport.stream({url:endpoint,headers:{authorization:'Bearer '+this.apiKey},body:encodeOpenAIChatRequest(request),signal})) {
      if (payload==='[DONE]') { done=true; continue; }
      signal?.throwIfAborted();
      // Consume the response through EOF so the transport can reuse its connection.
      if (done) continue;
      const chunk=decodeOpenAIChatChunk(JSON.parse(payload), toolNames, true);
      if(chunk.content){text+=chunk.content;yield emit({type:'text.delta',partId:request.invocationId+':text',text:chunk.content});}
      if(chunk.refusal)refusalText+=chunk.refusal;
      for(const delta of chunk.tools??[]){
        const prior=tools.get(delta.index)??{id:delta.id??request.invocationId+':tool:'+delta.index,name:'',arguments:''};
        if(delta.id)prior.id=delta.id;if(delta.name)prior.name+=delta.name;if(delta.arguments)prior.arguments+=delta.arguments;tools.set(delta.index,prior);
      }
      if(chunk.functionCall){
        const prior=tools.get(0)??{id:request.invocationId+':tool:0',name:'',arguments:''};
        if(chunk.functionCall.name)prior.name+=chunk.functionCall.name;
        if(chunk.functionCall.arguments)prior.arguments+=chunk.functionCall.arguments;
        tools.set(0,prior);
      }
      if(chunk.usage)usage={inputTokens:chunk.usage.inputTokens,outputTokens:chunk.usage.outputTokens,totalTokens:chunk.usage.inputTokens+chunk.usage.outputTokens,source:'provider',completeness:'complete'};
      if(chunk.finishReason)finishReason=chunk.finishReason;
    }
    // A DONE marker without a choice finish reason is not proof that generation completed.
    if(!done || finishReason === undefined) return;
    const canonicalFinishReason = finishReason === 'tool_calls' || finishReason === 'function_call' ? 'tool_calls'
      : finishReason === 'length' ? 'length'
        : finishReason === 'content_filter' ? 'content_filter'
          : refusalText ? 'refusal' : finishReason === 'stop' ? 'stop' : 'unknown';
    if(refusalText)yield emit({type:'content.completed',partId:request.invocationId+':refusal',content:{type:'refusal',text:refusalText}});
    if (canonicalFinishReason === 'tool_calls') {
      for(const call of [...tools.entries()].sort(([a],[b])=>a-b).map(([,call])=>call)){
        let args:unknown;try{args=JSON.parse(call.arguments||'{}');}catch{throw new Error('OpenAI Chat returned malformed function arguments.');}
        if(!call.name||args===null||typeof args!=='object'||Array.isArray(args))throw new Error('OpenAI Chat returned an invalid function call.');
        calls.push({id:call.id,name:decodeProviderToolName(call.name, toolNames),arguments:args as Record<string,JsonValue>});
      }
    }
    for (const call of calls) yield emit({ type: 'tool_call.completed', call });
    if(usage)yield emit({type:'usage.updated',usage});
    yield emit({type:'response.completed',response:{requestId:request.requestId,invocationId:request.invocationId,model:request.model,message:{id:request.invocationId+':message',role:'assistant',content:[...(text?[{type:'text',text} as const]:[]),...(refusalText?[{type:'refusal' as const,text:refusalText}]:[]),...calls.map((call)=>({type:'tool_call' as const,call}))]},finishReason:canonicalFinishReason,...(usage?{usage}:{})}});
  }
}

import { ModelEventSchema,type ModelEvent,type ModelRequest,type ModelUsage,type JsonValue } from './protocol/index.js';
import type {CanonicalModelAdapter} from './service.js';
import {encodeAnthropicMessagesRequest,asObject} from './anthropic-codec.js';
import {decodeProviderToolName, knownToolNames} from './provider-tool-name.js';
import {FetchHttpSseTransport,type HttpSseTransport} from './http-sse-transport.js';

export class AnthropicMessagesAdapter implements CanonicalModelAdapter {
  readonly id='anthropic-messages'; readonly version='1';
  constructor(private readonly apiKey:string,private readonly transport:HttpSseTransport=new FetchHttpSseTransport(),private readonly now:()=>number=Date.now,private readonly endpoint='https://api.anthropic.com/v1/messages'){
    if(!apiKey.trim())throw new Error('ANTHROPIC_API_KEY is required for the Anthropic Messages adapter.');
  }
  async *stream(request:ModelRequest,signal?:AbortSignal):AsyncIterable<ModelEvent>{
    if(request.reasoning||request.generation?.seed!==undefined||request.responseFormat&&request.responseFormat.type!=='text'){
      throw new Error('Anthropic Messages adapter does not support the requested reasoning, seed, or response format.');
    }
    let sequence=1,text='',refusalText='',pendingBytes=0,finishReason:'stop'|'length'|'tool_calls'|'refusal'|'continuation_required'|'unknown'|undefined,inputTokens:number|undefined,cacheReadInputTokens:number|undefined,cacheWriteTokens:number|undefined,outputTokens:number|undefined,transportTerminated=false;
    const reserve = (chunk: string) => {
      pendingBytes += Buffer.byteLength(chunk);
      if (pendingBytes > 1_048_576) throw new Error('Provider response exceeds configured limits.');
    };
    const tools=new Map<number,{id:string;name:string;arguments:string;initial:Record<string,unknown>}>();
    const calls:Array<{id:string;name:string;arguments:Record<string,JsonValue>}>=[];
    const emit=(e:Record<string,unknown>)=>ModelEventSchema.parse({...e,invocationId:request.invocationId,sequence:sequence++,timestamp:this.now()});
    const toolNames=knownToolNames(request);
    const usage=():ModelUsage|undefined=>inputTokens!==undefined&&outputTokens!==undefined?{inputTokens:inputTokens+(cacheReadInputTokens??0)+(cacheWriteTokens??0),outputTokens,totalTokens:inputTokens+(cacheReadInputTokens??0)+(cacheWriteTokens??0)+outputTokens,...(cacheReadInputTokens===undefined?{}:{cachedInputTokens:cacheReadInputTokens}),...(cacheWriteTokens===undefined?{}:{cacheWriteTokens}),source:'provider',completeness:'complete'}:undefined;
    yield emit({type:'response.started',responseId:request.invocationId+':response'});
    for await(const payload of this.transport.stream({url:this.endpoint,headers:{'x-api-key':this.apiKey,'anthropic-version':'2023-06-01'},body:encodeAnthropicMessagesRequest(request),signal})){
      if(transportTerminated)continue;
      if(payload==='[DONE]')continue;
      signal?.throwIfAborted();
      const event=asObject(JSON.parse(payload));if(!event||typeof event.type!=='string')throw new Error('Invalid Anthropic Messages event.');
      if(event.type==='message_start'){
        const message=asObject(event.message),u=asObject(message?.usage);if(Number.isSafeInteger(u?.input_tokens))inputTokens=Number(u!.input_tokens);if(Number.isSafeInteger(u?.cache_read_input_tokens))cacheReadInputTokens=Number(u!.cache_read_input_tokens);if(Number.isSafeInteger(u?.cache_creation_input_tokens))cacheWriteTokens=Number(u!.cache_creation_input_tokens);
      }else if(event.type==='content_block_start'){
        const block=asObject(event.content_block);
        if(block?.type==='tool_use'&&Number.isInteger(event.index)){
          const item={id:String(block.id??request.invocationId+':tool:'+event.index),name:decodeProviderToolName(String(block.name??''), toolNames),arguments:'',initial:asObject(block.input)??{}};
          reserve(JSON.stringify(item));
          tools.set(Number(event.index),item);
        }
      }else if(event.type==='content_block_delta'){
        const delta=asObject(event.delta);
        if(delta?.type==='text_delta'&&typeof delta.text==='string'){
          reserve(delta.text);text+=delta.text;
          if(delta.text)yield emit({type:'text.delta',partId:request.invocationId+':text',text:delta.text});
        }
        else if(delta?.type==='input_json_delta'&&typeof delta.partial_json==='string'){
          const index=Number(event.index),item=tools.get(index);if(!item)throw new Error('Anthropic sent tool arguments before tool_use start.');reserve(delta.partial_json);item.arguments+=delta.partial_json;
        }
      }else if(event.type==='content_block_stop'){
        const item=tools.get(Number(event.index));
        if(item){
          let parsed:unknown;try{parsed=item.arguments?JSON.parse(item.arguments):item.initial;}catch{throw new Error('Anthropic returned malformed tool arguments.');}
          if(parsed===null||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('Anthropic tool arguments must be an object.');
          const call={id:item.id,name:item.name,arguments:parsed as Record<string,JsonValue>};calls.push(call);tools.delete(Number(event.index));
        }
      }else if(event.type==='message_delta'){
        const delta=asObject(event.delta),u=asObject(event.usage),stopDetails=asObject(event.stop_details)??asObject(delta?.stop_details);
        if(Number.isSafeInteger(u?.input_tokens))inputTokens=Number(u!.input_tokens);if(Number.isSafeInteger(u?.cache_read_input_tokens))cacheReadInputTokens=Number(u!.cache_read_input_tokens);if(Number.isSafeInteger(u?.cache_creation_input_tokens))cacheWriteTokens=Number(u!.cache_creation_input_tokens);if(Number.isSafeInteger(u?.output_tokens))outputTokens=Number(u!.output_tokens);
        if (finishReason === 'refusal') {
          // A later usage update cannot reverse a refusal.
        } else if(delta?.stop_reason==='tool_use')finishReason='tool_calls';
        else if(delta?.stop_reason==='max_tokens'||delta?.stop_reason==='model_context_window_exceeded')finishReason='length';
        else if(delta?.stop_reason==='refusal'){
          finishReason='refusal';
          if(typeof stopDetails?.explanation==='string')refusalText=stopDetails.explanation;
        }else if(delta?.stop_reason==='pause_turn')finishReason='continuation_required';
        else if(delta?.stop_reason==='end_turn'||delta?.stop_reason==='stop_sequence')finishReason='stop';
        else if(typeof delta?.stop_reason==='string'&&delta.stop_reason)finishReason='unknown';
        const current=usage();if(current)yield emit({type:'usage.updated',usage:current});
      }else if(event.type==='error')throw new Error('Anthropic Messages stream reported a failure.');
      else if(event.type==='message_stop'){
        transportTerminated=true;
        // message_stop closes the transport; only message_delta's stop_reason proves a model result.
        if (finishReason === undefined) continue;
        // QMP cannot retract text or calls after a late refusal.
        if (finishReason === 'refusal') {
          text = '';
          calls.length = 0;
        } else {
          if (tools.size) throw new Error('Anthropic returned an unfinished tool call.');
          if (finishReason !== 'tool_calls') calls.length = 0;
          for (const call of calls) yield emit({type:'tool_call.completed',call});
        }
        const current=usage();
        if(finishReason==='refusal')yield emit({type:'content.completed',partId:request.invocationId+':refusal',content:{type:'refusal',...(refusalText?{text:refusalText}:{})}});
        const response = {
          requestId: request.requestId, invocationId: request.invocationId, model: request.model,
          message: { id: request.invocationId+':message', role: 'assistant' as const, content: [...(text?[{type:'text' as const,text}]:[]), ...(finishReason==='refusal'?[{type:'refusal' as const,...(refusalText?{text:refusalText}:{})}]:[]), ...calls.map((call)=>({type:'tool_call' as const,call}))] },
          finishReason, ...(current ? { usage: current } : {}),
        };
        yield emit({ type: 'response.completed', response });
      }
    }
  }
}

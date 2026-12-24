import {ModelEventSchema,type ModelEvent,type ModelRequest,type ModelUsage,type JsonValue} from './protocol/index.js';
import type {CanonicalModelAdapter} from './service.js';
import {encodeGoogleGenerateContentRequest,asObject} from './google-generate-content-codec.js';
import {decodeProviderToolName, knownToolNames} from './provider-tool-name.js';
import {FetchHttpSseTransport,type HttpSseTransport} from './http-sse-transport.js';
const googleFinishReason = (reason: string, hasCalls: boolean): 'stop'|'length'|'tool_calls'|'content_filter'|'continuation_required'|'unknown' => {
 const normalized=reason.toUpperCase();
 if(normalized==='MAX_TOKENS')return 'length';
 if(['SAFETY','RECITATION','BLOCKLIST','PROHIBITED_CONTENT','SPII','LANGUAGE','IMAGE_SAFETY','IMAGE_PROHIBITED_CONTENT','IMAGE_RECITATION','ESCALATION','PUP_LIMITED_DISABLED'].includes(normalized))return 'content_filter';
 if(normalized==='CONTINUATION')return 'continuation_required';
 if(normalized==='STOP')return hasCalls?'tool_calls':'stop';
 return 'unknown';
};
const googlePromptBlockReason = (reason: string): 'content_filter'|'unknown'|undefined => {
 const normalized=reason.toUpperCase();
 if(!normalized||normalized==='BLOCK_REASON_UNSPECIFIED')return undefined;
 if(['SAFETY','OTHER','BLOCKLIST','PROHIBITED_CONTENT','IMAGE_SAFETY'].includes(normalized))return 'content_filter';
 return 'unknown';
};
export class GoogleGenerateContentAdapter implements CanonicalModelAdapter{
 readonly id='google-generate-content';readonly version='1';
 constructor(private readonly apiKey:string,private readonly transport:HttpSseTransport=new FetchHttpSseTransport(),private readonly now:()=>number=Date.now,private readonly apiBaseUrl='https://generativelanguage.googleapis.com/v1beta'){if(!apiKey.trim())throw new Error('GOOGLE_API_KEY is required for the Google GenerateContent adapter.');}
 async *stream(request:ModelRequest,signal?:AbortSignal):AsyncIterable<ModelEvent>{
  if(request.reasoning||request.providerOptions&&Object.keys(request.providerOptions).length){
   throw new Error('Google GenerateContent adapter does not support the requested reasoning or provider options.');
  }
  let sequence=1,text='',finishReason:'stop'|'length'|'tool_calls'|'content_filter'|'continuation_required'|'unknown'='unknown',usage:ModelUsage|undefined,terminalSeen=false,promptBlocked=false,callOrdinal=0;
  const calls:Array<{id:string;name:string;arguments:Record<string,JsonValue>}>=[];
  const emit=(e:Record<string,unknown>)=>ModelEventSchema.parse({...e,invocationId:request.invocationId,sequence:sequence++,timestamp:this.now()});
  const toolNames=knownToolNames(request);
  yield emit({type:'response.started',responseId:request.invocationId+':response'});
  const endpoint=this.apiBaseUrl.replace(/\/$/,'')+'/models/'+encodeURIComponent(request.model)+':streamGenerateContent?alt=sse';
  for await(const payload of this.transport.stream({url:endpoint,headers:{'x-goog-api-key':this.apiKey},body:encodeGoogleGenerateContentRequest(request),signal})){
   if(payload==='[DONE]')continue;signal?.throwIfAborted();
   const chunk=asObject(JSON.parse(payload));if(!chunk)throw new Error('Invalid Google GenerateContent stream chunk.');
  if (chunk.error != null) throw new Error('Provider stream reported a failure.');
   const meta=asObject(chunk.usageMetadata);if(meta&&Number.isSafeInteger(meta.promptTokenCount)&&Number.isSafeInteger(meta.candidatesTokenCount)){
    const input=Number(meta.promptTokenCount),output=Number(meta.candidatesTokenCount);
    usage={inputTokens:input,outputTokens:output,totalTokens:Number.isSafeInteger(meta.totalTokenCount)?Number(meta.totalTokenCount):input+output,source:'provider',completeness:'complete'};
   }
   const feedback=asObject(chunk.promptFeedback);
   if(typeof feedback?.blockReason==='string'){
    const blockedReason=googlePromptBlockReason(feedback.blockReason);
    if(blockedReason){promptBlocked=true;terminalSeen=true;finishReason=blockedReason;}
   }
   if(promptBlocked)continue;
   const candidates=Array.isArray(chunk.candidates)?chunk.candidates:[],candidate=asObject(candidates[0]),content=asObject(candidate?.content),parts=Array.isArray(content?.parts)?content.parts:[];
   for(const raw of parts){const part=asObject(raw);if(!part)continue;
    if(typeof part.text==='string'){text+=part.text;yield emit({type:'text.delta',partId:request.invocationId+':text',text:part.text});}
    const fc=asObject(part.functionCall);if(fc&&typeof fc.name==='string'){const args=asObject(fc.args)??{};const call={id:request.invocationId+':function:'+callOrdinal++,name:decodeProviderToolName(fc.name, toolNames),arguments:args as Record<string,JsonValue>};calls.push(call);}
   }
   if(typeof candidate?.finishReason==='string'&&candidate.finishReason&&candidate.finishReason.toUpperCase()!=='FINISH_REASON_UNSPECIFIED'){
    terminalSeen=true;
    finishReason=googleFinishReason(candidate.finishReason,calls.length>0);
   }
  }
  if(!terminalSeen)return;
  const acceptedCalls=finishReason==='tool_calls'?calls:[];
  for(const call of acceptedCalls)yield emit({type:'tool_call.completed',call});
  if(usage)yield emit({type:'usage.updated',usage});
  yield emit({type:'response.completed',response:{requestId:request.requestId,invocationId:request.invocationId,model:request.model,message:{id:request.invocationId+':message',role:'assistant',content:[...(text?[{type:'text',text} as const]:[]),...acceptedCalls.map((call)=>({type:'tool_call' as const,call}))]},finishReason,...(usage?{usage}:{})}});
 }
}

import type {ModelRequest} from './protocol/index.js';
import {inlineMedia,textFromParts} from './media-codec.js';
import {encodeProviderToolName} from './provider-tool-name.js';
type Obj=Record<string,unknown>;
export function encodeGoogleGenerateContentRequest(request:ModelRequest):Obj{
 const system:Obj[]=[];const contents:Obj[]=[];const names=new Map<string,string>();
 for(const m of request.messages){
  const parts:Obj[]=[];
  for(const p of m.content){
   if(p.type==='text')parts.push({text:p.text});
   else if(p.type==='tool_call'){const wireName=encodeProviderToolName(p.call.name);names.set(p.call.id,wireName);parts.push({functionCall:{name:wireName,args:p.call.arguments}});}
   else if(p.type==='tool_result'){const name=names.get(p.result.callId);if(!name)throw new Error('Google GenerateContent cannot resolve the function name for tool result '+p.result.callId);const text=textFromParts(p.result.content);
    let response:unknown;try{response=JSON.parse(text);}catch{response={output:text};}
    if(response===null||typeof response!=='object'||Array.isArray(response))response={output:response};
    parts.push({functionResponse:{name,response,willContinue:false}});
    for(const item of p.result.content){if(item.type==='image'||item.type==='audio'||item.type==='video'){const media=inlineMedia(item.source);if(media)parts.push({inlineData:{mimeType:media.mediaType,data:media.data}});}}}
   else if(p.type==='image'||p.type==='audio'||p.type==='video'){const media=inlineMedia(p.source);if(media)parts.push({inlineData:{mimeType:media.mediaType,data:media.data}});else parts.push({text:textFromParts([p])});}
   else if(p.type==='file')parts.push({text:textFromParts([p])});
   else if(p.type==='refusal')parts.push({text:p.text??''});
   else throw new Error('Google GenerateContent adapter does not support QMP content part: '+p.type);
  }
  if(m.role==='system'||m.role==='developer')system.push(...parts);
  else contents.push({role:m.role==='assistant'?'model':'user',parts});
 }
 const body:Obj={contents};
 if(system.length)body.systemInstruction={parts:system};
 if(request.tools?.length)body.tools=[{functionDeclarations:request.tools.map((t)=>({name:encodeProviderToolName(t.name),description:t.description,parameters:t.inputSchema}))}];
 if(request.toolChoice)body.toolConfig={functionCallingConfig:{mode:request.toolChoice.type==='none'?'NONE':request.toolChoice.type==='required'?'ANY':'AUTO',...(request.toolChoice.type==='specific'?{allowedFunctionNames:[encodeProviderToolName(request.toolChoice.name)]}:{})}};
 const generation:Obj={};
 if(request.generation?.maxOutputTokens!==undefined)generation.maxOutputTokens=request.generation.maxOutputTokens;
 if(request.generation?.temperature!==undefined)generation.temperature=request.generation.temperature;
 if(request.generation?.topP!==undefined)generation.topP=request.generation.topP;
 if(request.generation?.topK!==undefined)generation.topK=request.generation.topK;
 if(request.generation?.stopSequences!==undefined)generation.stopSequences=request.generation.stopSequences;
 if(request.generation?.seed!==undefined)generation.seed=request.generation.seed;
 if(request.responseFormat?.type==='json'||request.responseFormat?.type==='json_schema'){generation.responseMimeType='application/json';if(request.responseFormat.type==='json_schema')generation.responseSchema=toGoogleSchema(request.responseFormat.schema);}
 if(Object.keys(generation).length)body.generationConfig=generation;
 return body;
}
export function asObject(value:unknown):Obj|undefined{return value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Obj:undefined;}

function toGoogleSchema(value:Record<string,import('./protocol/index.js').JsonValue>):Obj {
 const allowed=new Set(['type','properties','required','items','enum','description','nullable']);
 for(const key of Object.keys(value))if(!allowed.has(key))throw new Error('Google GenerateContent cannot map JSON Schema key: '+key);
 const result:Obj={};
 if(typeof value.type==='string'){
  const types:Record<string,string>={object:'OBJECT',array:'ARRAY',string:'STRING',number:'NUMBER',integer:'INTEGER',boolean:'BOOLEAN'};
  const mapped=types[value.type];if(!mapped)throw new Error('Google GenerateContent cannot map JSON Schema type: '+value.type);result.type=mapped;
 }
 if(value.description!==undefined)result.description=value.description;
 if(value.nullable!==undefined)result.nullable=value.nullable;
 if(Array.isArray(value.required))result.required=value.required;
 if(Array.isArray(value.enum))result.enum=value.enum;
 if(value.items&&typeof value.items==='object'&&!Array.isArray(value.items))result.items=toGoogleSchema(value.items as Record<string,import('./protocol/index.js').JsonValue>);
 if(value.properties&&typeof value.properties==='object'&&!Array.isArray(value.properties)){
  result.properties=Object.fromEntries(Object.entries(value.properties).map(([key,schema])=>{
   if(!schema||typeof schema!=='object'||Array.isArray(schema))throw new Error('Invalid Google GenerateContent JSON Schema property.');
   return [key,toGoogleSchema(schema as Record<string,import('./protocol/index.js').JsonValue>)];
  }));
 }
 return result;
}

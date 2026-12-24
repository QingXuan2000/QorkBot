import type { ModelRequest } from './protocol/index.js';
import { inlineMedia, textFromParts } from './media-codec.js';
import { encodeProviderToolName } from './provider-tool-name.js';
type Obj=Record<string,unknown>;
export function encodeAnthropicMessagesRequest(request:ModelRequest):Obj {
  const system:string[]=[];
  const messages:Obj[]=[];
  for(const message of request.messages){
    const blocks:Obj[]=[];
    for(const part of message.content){
      if(part.type==='text')blocks.push({type:'text',text:part.text});
      else if(part.type==='tool_call')blocks.push({type:'tool_use',id:part.call.id,name:encodeProviderToolName(part.call.name),input:part.call.arguments});
      else if(part.type==='tool_result'){
        const textOnly=part.result.content.every((item)=>item.type==='text');
        if(textOnly)blocks.push({type:'tool_result',tool_use_id:part.result.callId,content:part.result.content.map((item)=>item.type==='text'?item.text:'').join(''),is_error:part.result.isError});
        else{
          const resultBlocks:Obj[]=[];
          for(const item of part.result.content){
            if(item.type==='text')resultBlocks.push({type:'text',text:item.text});
            else if(item.type==='image'){const media=inlineMedia(item.source);resultBlocks.push(media?{type:'image',source:{type:'base64',media_type:media.mediaType,data:media.data}}:{type:'text',text:textFromParts([item])});}
            else resultBlocks.push({type:'text',text:textFromParts([item])});
          }
          blocks.push({type:'tool_result',tool_use_id:part.result.callId,is_error:part.result.isError,content:resultBlocks});
        }
      }
      else if(part.type==='image'){const media=inlineMedia(part.source);if(media)blocks.push({type:'image',source:{type:'base64',media_type:media.mediaType,data:media.data}});else blocks.push({type:'text',text:textFromParts([part])});}
      else if(part.type==='audio'||part.type==='video'||part.type==='file')blocks.push({type:'text',text:textFromParts([part])});
      else if(part.type==='refusal')blocks.push({type:'text',text:part.text??''});
      else throw new Error('Anthropic Messages adapter does not support QMP content part: '+part.type);
    }
    if(message.role==='system'||message.role==='developer')system.push(blocks.map((b)=>typeof b.text==='string'?b.text:'').join(''));
    else messages.push({role:message.role==='assistant'?'assistant':'user',content:blocks});
  }
  const body:Obj={model:request.model,max_tokens:request.generation?.maxOutputTokens??4096,messages,stream:true};
  const providerOptions=request.providerOptions;
  if(providerOptions&&Object.keys(providerOptions).some((key)=>key!=='anthropic-messages'))throw new Error('Anthropic Messages adapter received provider options for another adapter.');
  const anthropicOptions=providerOptions?.['anthropic-messages'];
  if(anthropicOptions){
    if(Object.keys(anthropicOptions).some((key)=>key!=='thinking'))throw new Error('Anthropic Messages supports only the configured thinking provider option.');
    const thinking=anthropicOptions.thinking;
    if(thinking!==undefined){
      if(thinking===null||typeof thinking!=='object'||Array.isArray(thinking)
        ||Object.keys(thinking).some((key)=>key!=='type')||!['enabled','disabled'].includes(String((thinking as Record<string,unknown>).type)))
        throw new Error('Anthropic Messages thinking option must set type to enabled or disabled.');
      body.thinking=thinking;
    }
  }
  if(system.length)body.system=system.join('\n\n');
  if(request.tools?.length)body.tools=request.tools.map((tool)=>({name:encodeProviderToolName(tool.name),description:tool.description,input_schema:tool.inputSchema}));
  if(request.toolChoice)body.tool_choice=request.toolChoice.type==='specific'?{type:'tool',name:encodeProviderToolName(request.toolChoice.name)}:request.toolChoice.type==='none'?{type:'none'}:request.toolChoice.type==='required'?{type:'any'}:{type:'auto'};
  if(request.generation?.temperature!==undefined)body.temperature=request.generation.temperature;
  if(request.generation?.topP!==undefined)body.top_p=request.generation.topP;
  if(request.generation?.topK!==undefined)body.top_k=request.generation.topK;
  if(request.generation?.stopSequences!==undefined)body.stop_sequences=request.generation.stopSequences;
  return body;
}
export function asObject(value:unknown):Obj|undefined{return value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Obj:undefined;}

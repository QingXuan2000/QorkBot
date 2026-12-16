import type { Plugin } from 'cordis';
import type { GatewayContext } from '../kernel/context.js';
import type { CanonicalModelAdapter } from '../modules/model/service.js';
import { ModelAdapterRegistry } from '../modules/model/service.js';
import { ModelRoutingCatalog, type AdapterProtocol, type ModelCapability } from '../modules/model/routing-catalog.js';
import { MockProtocolAdapter } from '../modules/model/adapters/mock.js';
import { OpenAIResponsesAdapter } from '../modules/model/openai-responses.js';
import { OpenAIChatAdapter } from '../modules/model/openai-chat.js';
import { AnthropicMessagesAdapter } from '../modules/model/anthropic-messages.js';
import { GoogleGenerateContentAdapter } from '../modules/model/google-generate-content.js';
import { protocolForApiMode } from '../config.js';

const credentialFamily:Record<string,string>={'openai-responses':'openai','openai-chat':'openai','anthropic-messages':'anthropic','google-generate-content':'google'};
function credentialReference(protocol:AdapterProtocol,providerId:string,keyEnv?:string):string|null{
  const family=credentialFamily[protocol];return family?family+'.'+providerId+(keyEnv?'.'+keyEnv:''):null;
}
function resolveApiKey(ctx:GatewayContext,requestedReference:string|null|undefined):string{
  if(!requestedReference)throw new Error('Remote Channel must declare a credential reference.');
  const reference=ctx.store.read((db)=>db.prepare('SELECT provider,external_ref,status FROM secret_refs WHERE name=?').get(requestedReference)) as {provider:string;external_ref:string;status:string}|undefined;
  if(!reference||reference.status!=='active'||reference.provider!=='env'||!/^env:[A-Z][A-Z0-9_]{0,127}$/.test(reference.external_ref))throw new Error('Model adapter credential reference is inactive or unsupported.');
  return process.env[reference.external_ref.slice(4)]??'';
}
function endpoint(protocol:AdapterProtocol,baseUrl:string):string{
  const base=baseUrl.replace(/\/+$/,'');
  if(protocol==='openai-responses')return base.endsWith('/responses')?base:base+'/responses';
  if(protocol==='openai-chat')return base.endsWith('/chat/completions')?base.slice(0,-'/chat/completions'.length):base;
  if(protocol==='anthropic-messages')return base.endsWith('/messages')?base:base+(base.endsWith('/v1')?'/messages':'/v1/messages');
  return base;
}

export const modelAdapterPlugin: Plugin.Function<GatewayContext> = async (ctx) => {
  const config=ctx.gatewayConfig,override=ctx.modelAdapterOverride.adapter;
  const routing=new ModelRoutingCatalog(ctx.store,Date.now,Math.random,(db,action,payload)=>{
    db.prepare('INSERT INTO audit_log(principal_id,action,decision,payload,created_at) VALUES (?,?,?,?,?)').run('local-admin',action,'allow',JSON.stringify(payload),Date.now());
  },ctx.modelWrites);
  const ids=Object.keys(config.providers);
  for(const [providerId,provider] of Object.entries(config.providers)){
    const protocol=protocolForApiMode(provider.api_mode) as AdapterProtocol;
    const reference=credentialReference(protocol,providerId,provider.key_env);
    await ctx.modelWrites.submitCommand('model.provider.sync', {
      id:providerId,name:provider.name??providerId,protocol,baseUrl:provider.api??'mock://local',credentialRef:reference,
      priority:provider.priority,defaultModelId:provider.default_model,isDefault:providerId===config.default_provider,
      modelsDiscovered:provider.models_discovered,
      models:Object.entries(provider.models).map(([upstreamModelId,metadata])=>({
        upstreamModelId,capabilities:metadata.capabilities??['text','streaming','tools'],
        ...(metadata.context_window?{contextWindow:metadata.context_window}:{}),
        ...(metadata.max_output_tokens?{maxOutputTokens:metadata.max_output_tokens}:{}),
        ...(metadata.provider_options?{providerOptions:metadata.provider_options}:{}),
      } as {upstreamModelId:string;capabilities:ModelCapability[];contextWindow?:number;maxOutputTokens?:number;providerOptions?:Record<string,Record<string,unknown>>})),
      ...(provider.key_env ? { keyEnv: provider.key_env } : {}),
    });
  }
  await ctx.modelWrites.submitCommand('model.providers.disable_missing', { activeIds: ids });
  const registry=new ModelAdapterRegistry();
  registry.registerFactory('mock',()=>new MockProtocolAdapter());
  registry.registerFactory('openai-responses',(reference,base)=>new OpenAIResponsesAdapter(resolveApiKey(ctx,reference),undefined,endpoint('openai-responses',base??'https://api.openai.com/v1')));
  registry.registerFactory('openai-chat',(reference,base)=>new OpenAIChatAdapter(resolveApiKey(ctx,reference),undefined,Date.now,(base??'https://api.openai.com/v1').replace(/\/+$/,'')));
  registry.registerFactory('anthropic-messages',(reference,base)=>new AnthropicMessagesAdapter(resolveApiKey(ctx,reference),undefined,Date.now,endpoint('anthropic-messages',base??'https://api.anthropic.com')));
  registry.registerFactory('google-generate-content',(reference,base)=>new GoogleGenerateContentAdapter(resolveApiKey(ctx,reference),undefined,Date.now,(base??'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/,'')));
  const defaultConfig=config.providers[config.default_provider]!;
  const defaultProtocol=protocolForApiMode(defaultConfig.api_mode) as AdapterProtocol;
  const defaultReference=credentialReference(defaultProtocol,config.default_provider,defaultConfig.key_env);
  if(override)registry.replace(override,defaultProtocol);
  const adapter=override??registry.resolve(defaultProtocol,defaultReference,defaultConfig.api??'mock://local');
  ctx.set('modelAdapter',adapter);ctx.set('modelAdapters',registry);ctx.set('modelRouting',routing);
  ctx.gatewayLogger.info({event:'gateway.plugin.loaded',plugin:'model-adapter',adapter:adapter.id,providers:ids.length},'Model protocol adapters loaded from YAML');
};
modelAdapterPlugin.inject=['gatewayConfig','gatewayLogger','store','modelAdapterOverride','storageWriteProcessor','modelWrites'];

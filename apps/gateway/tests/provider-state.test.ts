import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { TestBotRuntime as BotRuntime } from './helpers/bot-runtime.js';
import { TestModelRoutingCatalog as ModelRoutingCatalog } from './helpers/model-routing.js';
import { ProviderStateStore, type ProviderStateBinding } from '../src/modules/model/provider-state-store.js';
import type { ModelMessage } from '../src/modules/model/protocol/index.js';

let dataDir: string;
let store: GatewayStore;
let runtime: BotRuntime;
let stateStore: ProviderStateStore;
let binding: ProviderStateBinding;
const historyMessages=[{id:'context-0',role:'user',content:[{type:'text',text:'hello'}]}];
const historyDigest=createHash('sha256').update(JSON.stringify(historyMessages)).digest('hex');
let now: number;

beforeEach(async () => {
  now=1000; dataDir=await mkdtemp(join(tmpdir(),'qorkbot-provider-state-')); store=await GatewayStore.open(dataDir);
  const routing=new ModelRoutingCatalog(store,()=>now);
  routing.createLogicalModel({id:'default',displayName:'Default'});
  routing.createChannel({id:'state-channel',name:'State Channel',protocol:'openai-responses'});
  routing.putChannelModel({channelId:'state-channel',logicalModelId:'default',upstreamModelId:'gpt-state',capabilities:{supported:['text','streaming']}});
  store.transaction((db)=>{
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('admin','user','Admin','{}','active',?)").run(now);
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('client','user','Client','{}','active',?)").run(now);
  });
  runtime=new BotRuntime(store,{authorizeAdministrator:(id)=>{if(id!=='admin')throw new Error('not admin');},now:()=>now});
  runtime.createBot('admin',{id:'state-bot',name:'State Bot',workspacePath:'/tmp/state-bot',model:'default'});
  const run=runtime.admitMessage({principalId:'client',botId:'state-bot',idempotencyKey:'state-input',expectedHistoryRevision:1,content:'hello'}).runId;
  const claim=runtime.claimNext('state-bot')!;
  const invocationId='state-invocation';
  store.transaction((db)=>{
    db.prepare("INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,created_at) VALUES (?, ?, 1, 'openai-responses','gpt-state','invoking','dispatched','not_reported',?, ?,?)").run(invocationId,run,'a'.repeat(64),JSON.stringify({request:{messages:historyMessages}}),now);
    db.prepare("INSERT INTO model_attempts(id,invocation_id,attempt_number,channel_id,channel_revision,channel_model_id,upstream_model_id,status,transport_status,request_digest,request_snapshot,created_at,started_at) VALUES ('state-attempt',?,1,'state-channel',1,(SELECT id FROM channel_models WHERE channel_id='state-channel'),'gpt-state','dispatched','dispatched',?, '{}',?,?)").run(invocationId,'a'.repeat(64),now,now);
  });
  binding={botId:'state-bot',invocationId,contextVersion:Number(claim.inputSnapshot.contextVersion),channelId:'state-channel',channelRevision:1,protocol:'openai-responses',upstreamModelId:'gpt-state'};
  stateStore=new ProviderStateStore(store,'0123456789abcdef0123456789abcdef0123456789abcdef',()=>now);
});

afterEach(async()=>{store.close();await rm(dataDir,{recursive:true,force:true});});

function saveProviderState(input: Parameters<ProviderStateStore['saveInTransaction']>[1]): string {
  return store.transaction((db) => stateStore.saveInTransaction(db, input));
}

describe('ProviderStateStore',()=>{
  it('encrypts adapter payloads and binds them to Bot, context, Invocation, protocol, model and revision',()=>{
    const payload={responseId:'resp-1',reasoning:[{type:'encrypted',data:'provider-private-state'}]};
    const id=saveProviderState({...binding,payload,historyDigest,expiresAt:2000});
    const persisted=store.read((db)=>db.prepare('SELECT ciphertext,nonce,auth_tag FROM provider_states WHERE id=?').get(id)) as {ciphertext:Uint8Array;nonce:Uint8Array;auth_tag:Uint8Array};
    expect(Buffer.from(persisted.ciphertext).includes(Buffer.from('provider-private-state'))).toBe(false);
    expect(stateStore.load(id,binding)).toMatchObject({id,...binding,payload,historyDigest});
    expect(Buffer.from(persisted.ciphertext).includes(Buffer.from('resp-1'))).toBe(false);
    expect(store.read((db)=>db.prepare('SELECT upstream_response_id FROM provider_states WHERE id=?').get(id))).toMatchObject({upstream_response_id:null});
    expect(()=>stateStore.load(id,{...binding,channelRevision:2})).toThrow(/incompatible/i);
  });

  it('rejects an Invocation or Attempt binding mismatch and expired state',()=>{
    expect(()=>saveProviderState({...binding,botId:'other-bot',payload:{token:'x'},historyDigest})).toThrow(/does not match/i);
    const id=saveProviderState({...binding,payload:{token:'x'},historyDigest,expiresAt:1100});
    now=1100;
    expect(()=>stateStore.load(id,binding)).toThrow(/expired/i);
  });

  it('replays only state whose route matches and whose original request is an exact history prefix',()=>{
    const payload={responseId:'resp-prefix'};
    const id=saveProviderState({...binding,payload,historyDigest});
    store.transaction((db)=>db.prepare("UPDATE model_invocations SET status='completed' WHERE id=?").run(binding.invocationId));
    const nextMessages:ModelMessage[]=[...(historyMessages as ModelMessage[]),{id:'assistant-call',role:'assistant',content:[{type:'tool_call',call:{id:'call-1',name:'test',arguments:{}}}]}];
    expect(stateStore.loadLatestCompatible({
      botId:binding.botId,contextVersion:binding.contextVersion,channelId:binding.channelId,
      channelRevision:binding.channelRevision,protocol:binding.protocol,upstreamModelId:binding.upstreamModelId,
    },nextMessages)).toMatchObject({id,payload,historyMessageCount:1});
    expect(stateStore.loadLatestCompatible({
      botId:binding.botId,contextVersion:binding.contextVersion,channelId:binding.channelId,
      channelRevision:2,protocol:binding.protocol,upstreamModelId:binding.upstreamModelId,
    },nextMessages)).toBeUndefined();
    expect(stateStore.loadLatestCompatible({
      botId:binding.botId,contextVersion:binding.contextVersion,channelId:binding.channelId,
      channelRevision:binding.channelRevision,protocol:binding.protocol,upstreamModelId:binding.upstreamModelId,
    },[{id:'context-0',role:'user',content:[{type:'text',text:'different'}]} as ModelMessage])).toBeUndefined();
  });

  it('requires a sufficiently strong encryption key',()=>{
    expect(()=>new ProviderStateStore(store,'short')).toThrow(/at least 32 bytes/i);
  });
});

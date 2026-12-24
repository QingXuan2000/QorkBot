import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { GatewayStore } from '../store/sqlite-store.js';
import type { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import type { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';
import type { ModelPricing } from './pricing-catalog.js';

export type ModelCapability = 'text' | 'tools' | 'vision' | 'json' | 'streaming' | 'reasoning';
export type AdapterProtocol = 'mock' | 'openai-responses' | 'openai-chat' | 'anthropic-messages' | 'google-generate-content';
export interface ChannelInput {
  id: string; name: string; protocol: AdapterProtocol; enabled?: boolean; priority?: number; weight?: number;
  timeoutMs?: number; maxConcurrentRequests?: number | null; credentialRef?: string | null; baseUrl?: string;
  adapterConfig?: Record<string, unknown>; retryPolicy?: Record<string, unknown>;
}
export interface RoutingPolicyInput {
  strategy: 'fixed' | 'priority' | 'weighted';
  fixedChannelId?: string;
  maxAttempts?: number;
  preserveAffinity?: boolean;
  allowFailover?: boolean;
  allowCrossProviderFailover?: boolean;
}
export class ModelRoutingPolicyError extends Error {
  constructor(readonly code: 'invalid_max_attempts' | 'fixed_channel_required' | 'fixed_channel_not_allowed' | 'fixed_channel_not_mapped' | 'cross_provider_requires_failover' | 'fixed_channel_failover_not_allowed') {
    super(code);
    this.name = 'ModelRoutingPolicyError';
  }
}
export interface ChannelModelInput {
  id?: string; channelId: string; logicalModelId: string; upstreamModelId: string;
  enabled?: boolean; priority?: number; weight?: number; capabilities: { supported: ModelCapability[]; contextWindow?: number; maxOutputTokens?: number; source?: 'manual'|'adapter'|'discovery'; verifiedAt?: number|null };
}
export interface ResolvedModelRoute {
  logicalModelId: string; providerId:string; baseUrl:string; channelId: string; channelRevision: number; channelModelId: string; protocol: AdapterProtocol;
  upstreamModelId: string; credentialRef: string | null; adapterConfig: Record<string, unknown>;
  capabilities: ModelCapability[]; contextWindow?: number; maxOutputTokens?: number; timeoutMs: number; attemptLimit: number; routingStrategy: RoutingPolicyInput['strategy'];
  allowFailover: boolean; allowCrossProviderFailover: boolean; maxConcurrentRequests: number | null;
  pricing?: ModelPricing;
}
type Row = Record<string, unknown>;
const json = (v: unknown) => JSON.stringify(v);
const protocolHosts: Record<AdapterProtocol, string> = {
  mock: 'mock://local', 'openai-responses': 'https://api.openai.com', 'openai-chat': 'https://api.openai.com',
  'anthropic-messages': 'https://api.anthropic.com', 'google-generate-content': 'https://generativelanguage.googleapis.com',
};

/** Persistent control-plane catalog. Channel revisions are append-only; Admin API cannot supply endpoint URLs. */
export class ModelRoutingCatalog {
  #lastRateLimitExpiryAt = Number.NEGATIVE_INFINITY;
  #rateLimitExpiryInFlight: Promise<void> | undefined;

  constructor(
    private readonly store: GatewayStore,
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
    private readonly audit?: (db: DatabaseSync, action: string, payload: Record<string, unknown>) => void,
    private readonly storageWrites?: StorageWriteCommandQueue,
  ) {}

  async expireRateLimitedChannels(): Promise<void> {
    if (!this.storageWrites) return;
    if (this.#rateLimitExpiryInFlight) return this.#rateLimitExpiryInFlight;
    const monotonicNow = performance.now();
    if (monotonicNow - this.#lastRateLimitExpiryAt < 1_000) return;

    const now = this.now();
    const due = this.store.read((db) => db.prepare(
      "SELECT 1 FROM channel_health WHERE state='rate_limited' AND COALESCE(cooldown_until,0)<=? LIMIT 1"
    ).get(now));
    if (!due) return;
    this.#lastRateLimitExpiryAt = monotonicNow;
    const operation = this.storageWrites.submitCommand('model.channel_health.expire_rate_limits', { now })
      .then(() => undefined)
      .finally(() => {
        if (this.#rateLimitExpiryInFlight === operation) this.#rateLimitExpiryInFlight = undefined;
      });
    this.#rateLimitExpiryInFlight = operation;
    await operation;
  }

  syncConfiguredProviderInTransaction(database: DatabaseSync, input: { id:string; name:string; protocol:AdapterProtocol; baseUrl:string; credentialRef:string|null; priority:number; models:Array<{upstreamModelId:string;capabilities:ModelCapability[];contextWindow?:number;maxOutputTokens?:number;providerOptions?:Record<string,Record<string,unknown>>}>; defaultModelId:string; isDefault:boolean; modelsDiscovered:boolean }): number {
    if (!input.id || !input.models.some((model)=>model.upstreamModelId===input.defaultModelId)) throw new TypeError('Configured Provider must include its default model.');
    if (!this.#validBaseUrl(input.baseUrl,input.protocol)) throw new TypeError('Configured Provider API base URL is invalid.');
    const channelId='yaml-'+input.id, now=this.now(), source=input.modelsDiscovered?'discovery':'manual';
    const models=[...input.models].sort((a,b)=>a.upstreamModelId.localeCompare(b.upstreamModelId));
    const adapterConfig={managedBy:'yaml',providerId:input.id,models:models.map((model)=>({id:model.upstreamModelId,capabilities:[...model.capabilities].sort(),...(model.providerOptions?{providerOptions:model.providerOptions}:{})})),defaultModelId:input.defaultModelId,modelsDiscovered:input.modelsDiscovered};
      const db = database;
      const upsertLogical=(id:string,name:string)=>{
        db.prepare(`INSERT INTO logical_models(id,display_name,enabled,required_capabilities,created_at,updated_at) VALUES (?,?,1,'["text"]',?,?)
          ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name,enabled=1,updated_at=excluded.updated_at WHERE logical_models.deleted_at IS NULL`).run(id,name,now,now);
        db.prepare(`INSERT OR IGNORE INTO routing_policies(logical_model_id,strategy,max_attempts,preserve_affinity,policy,updated_at) VALUES (?,'priority',1,1,'{}',?)`).run(id,now);
      };
      const configuredLogicalIds=new Set(models.map((model)=>input.id+'/'+model.upstreamModelId));
      const legacyPrefix='yaml/'+input.id+'/';
      for(const row of db.prepare('SELECT id FROM logical_models WHERE id LIKE ?').all(legacyPrefix+'%') as Row[]){
        const legacyId=String(row.id),upstreamModelId=legacyId.slice(legacyPrefix.length),modelId=input.id+'/'+upstreamModelId;
        if(configuredLogicalIds.has(modelId)){
          const bots=db.prepare('SELECT id,config_revision,context_version FROM bots WHERE model=?').all(legacyId) as Row[];
          for(const bot of bots){
            const configRevision=Number(bot.config_revision)+1,contextVersion=Number(bot.context_version)+1;
            db.prepare('UPDATE bots SET model=?,config_revision=?,context_version=?,history_revision=history_revision+1,updated_at=? WHERE id=?')
              .run(modelId,configRevision,contextVersion,now,String(bot.id));
            db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,NULL,'bot.configuration_changed',?,?)")
              .run(String(bot.id),json({botId:String(bot.id),configRevision,contextVersion,modelMigration:'bare_model_id'}),now);
          }
        }
        db.prepare('UPDATE logical_models SET enabled=0,updated_at=? WHERE id=?').run(now,legacyId);
        db.prepare('UPDATE channel_models SET enabled=0,updated_at=? WHERE logical_model_id=?').run(now,legacyId);
      }
      for(const model of models){
        const logicalModelId=input.id+'/'+model.upstreamModelId;
        const mappedProviders=Number(db.prepare(`SELECT COUNT(DISTINCT c.id) AS n FROM channel_models cm JOIN channels c ON c.id=cm.channel_id AND c.current_revision=cm.channel_revision
          WHERE cm.logical_model_id=? AND cm.enabled=1 AND c.enabled=1 AND c.id LIKE 'yaml-%'`).get(model.upstreamModelId)?.n??0);
        if(mappedProviders===1&&db.prepare('SELECT 1 FROM channel_models WHERE logical_model_id=? AND channel_id=? AND enabled=1 AND channel_revision=(SELECT current_revision FROM channels WHERE id=?)').get(model.upstreamModelId,channelId,channelId)){
          const bots=db.prepare('SELECT id,config_revision,context_version FROM bots WHERE model=?').all(model.upstreamModelId) as Row[];
          for(const bot of bots){
            const configRevision=Number(bot.config_revision)+1,contextVersion=Number(bot.context_version)+1;
            db.prepare('UPDATE bots SET model=?,config_revision=?,context_version=?,history_revision=history_revision+1,updated_at=? WHERE id=?')
              .run(logicalModelId,configRevision,contextVersion,now,String(bot.id));
            db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,NULL,'bot.configuration_changed',?,?)")
              .run(String(bot.id),json({botId:String(bot.id),configRevision,contextVersion,modelMigration:'provider_model_id'}),now);
          }
          db.prepare('UPDATE logical_models SET enabled=0,updated_at=? WHERE id=?').run(now,model.upstreamModelId);
          db.prepare('UPDATE channel_models SET enabled=0,updated_at=? WHERE logical_model_id=?').run(now,model.upstreamModelId);
        }
        upsertLogical(logicalModelId,model.upstreamModelId);
      }
      if(input.isDefault){
        upsertLogical('default','Default Model');
        db.prepare(`UPDATE channel_models SET enabled=0,updated_at=? WHERE logical_model_id='default' AND channel_id<>?`).run(now,channelId);
      }
      const current=db.prepare(`SELECT c.current_revision,c.created_at,c.name,r.protocol,r.base_url,r.credential_ref,r.adapter_config
        FROM channels c JOIN channel_revisions r ON r.channel_id=c.id AND r.revision=c.current_revision WHERE c.id=?`).get(channelId) as Row|undefined;
      let revision:number;
      if(!current){
        revision=1;
        db.prepare(`INSERT INTO channels(id,name,protocol,enabled,priority,weight,timeout_ms,max_concurrent_requests,retry_policy,current_revision,created_at,updated_at)
          VALUES (?,?,?,1,?,1,60000,NULL,'{"maxAttempts":1}',1,?,?)`).run(channelId,input.name,input.protocol,input.priority,now,now);
        db.prepare('INSERT INTO channel_revisions(channel_id,revision,protocol,base_url,credential_ref,adapter_config,created_at) VALUES (?,?,?,?,?,?,?)')
          .run(channelId,revision,input.protocol,input.baseUrl,input.credentialRef,json(adapterConfig),now);
        db.prepare("INSERT INTO channel_health(channel_id,state,updated_at) VALUES (?,'unknown',?)").run(channelId,now);
      }else{
        const changed=String(current.protocol)!==input.protocol||String(current.base_url)!==input.baseUrl
          ||(current.credential_ref===null?null:String(current.credential_ref))!==input.credentialRef
          ||String(current.adapter_config)!==json(adapterConfig);
        revision=Number(current.current_revision)+(changed?1:0);
        db.prepare('UPDATE channels SET name=?,protocol=?,enabled=1,priority=?,updated_at=? WHERE id=? AND deleted_at IS NULL').run(input.name,input.protocol,input.priority,now,channelId);
        if(changed){
          db.prepare('UPDATE channels SET current_revision=? WHERE id=?').run(revision,channelId);
          db.prepare('INSERT INTO channel_revisions(channel_id,revision,protocol,base_url,credential_ref,adapter_config,created_at) VALUES (?,?,?,?,?,?,?)')
            .run(channelId,revision,input.protocol,input.baseUrl,input.credentialRef,json(adapterConfig),now);
        }
      }
      const mappings=[...models.map((model)=>({logical:input.id+'/'+model.upstreamModelId,model})),
        ...(input.isDefault?[{logical:'default',model:models.find((item)=>item.upstreamModelId===input.defaultModelId)!}]:[])];
      for(const {logical,model} of mappings){
        const limits={
          ...(Number.isSafeInteger(model.contextWindow)&&Number(model.contextWindow)>0?{contextWindow:model.contextWindow}:{}),
          ...(Number.isSafeInteger(model.maxOutputTokens)&&Number(model.maxOutputTokens)>0?{maxOutputTokens:model.maxOutputTokens}:{}),
        };
        const existing=db.prepare('SELECT capabilities,upstream_model_id,enabled FROM channel_models WHERE channel_id=? AND channel_revision=? AND logical_model_id=?').get(channelId,revision,logical) as Row|undefined;
        if(!existing)db.prepare(`INSERT INTO channel_models(id,channel_id,channel_revision,logical_model_id,upstream_model_id,enabled,priority,weight,capabilities,created_at,updated_at)
          VALUES (?,?,?,?,?,1,100,1,?,?,?)`).run(randomUUID(),channelId,revision,logical,model.upstreamModelId,json({supported:model.capabilities,source,verifiedAt:null,...limits}),now,now);
        else {
          // The default alias can already exist when the configured default changes.
          // Synchronize it too; otherwise routing continues to send the old upstream ID.
          if (String(existing.upstream_model_id) !== model.upstreamModelId || Number(existing.enabled) !== 1) {
            db.prepare('UPDATE channel_models SET upstream_model_id=?,enabled=1,updated_at=? WHERE channel_id=? AND channel_revision=? AND logical_model_id=?')
              .run(model.upstreamModelId,now,channelId,revision,logical);
          }
          const current=JSON.parse(String(existing.capabilities)) as Record<string,unknown>;
          const next=json({...current,supported:model.capabilities,...limits});
          if(next!==String(existing.capabilities))db.prepare('UPDATE channel_models SET capabilities=?,updated_at=? WHERE channel_id=? AND channel_revision=? AND logical_model_id=?')
            .run(next,now,channelId,revision,logical);
        }
      }
    return revision;
  }

  disableMissingConfiguredProvidersInTransaction(database: DatabaseSync, activeIds:readonly string[]): { activeProviderCount: number } {
    const active=new Set(activeIds),now=this.now();
    const db = database;
      const channels=db.prepare("SELECT id FROM channels WHERE id LIKE 'yaml-%'").all() as Row[];
      for(const row of channels){const id=String(row.id).slice(5);if(!active.has(id))db.prepare('UPDATE channels SET enabled=0,updated_at=? WHERE id=?').run(now,String(row.id));}
      db.prepare("UPDATE logical_models SET enabled=0,updated_at=? WHERE id LIKE 'yaml/%'").run(now);
      db.prepare("UPDATE channel_models SET enabled=0,updated_at=? WHERE logical_model_id LIKE 'yaml/%'").run(now);
      db.prepare(`UPDATE logical_models AS lm SET enabled=0,updated_at=?
        WHERE lm.id<>'default' AND lm.enabled=1 AND NOT EXISTS (
          SELECT 1 FROM channel_models cm JOIN channels c ON c.id=cm.channel_id AND c.current_revision=cm.channel_revision
          WHERE cm.logical_model_id=lm.id AND cm.enabled=1 AND c.enabled=1
        )`).run(now);
    return { activeProviderCount: active.size };
  }

  createLogicalModelInTransaction(database: DatabaseSync, input: { id: string; displayName: string; requiredCapabilities?: ModelCapability[]; enabled?: boolean }): { id: string; enabled: boolean } {
    const id = input.id.trim(), name = input.displayName.trim();
    if (!id || !name) throw new TypeError('Logical model id and display name are required.');
    const now = this.now();
    database.prepare('INSERT INTO logical_models(id,display_name,enabled,required_capabilities,created_at,updated_at) VALUES (?,?,?,?,?,?)')
      .run(id, name, input.enabled === false ? 0 : 1, json(input.requiredCapabilities ?? []), now, now);
    database.prepare("INSERT INTO routing_policies(logical_model_id,strategy,max_attempts,preserve_affinity,policy,updated_at) VALUES (?,'priority',1,1,'{}',?)").run(id, now);
    this.audit?.(database,'model.logical_model.create',{logicalModelId:id,requiredCapabilities:input.requiredCapabilities??[]});
    return { id, enabled: input.enabled !== false };
  }

  createChannelInTransaction(database: DatabaseSync, input: ChannelInput): number {
    const id = input.id.trim(), name = input.name.trim();
    if (!id || !name) throw new TypeError('Channel id and name are required.');
    const revision = 1, now = this.now(), baseUrl = input.baseUrl ?? protocolHosts[input.protocol];
    if (!baseUrl) throw new TypeError('Unsupported Channel protocol.');
    if(!this.#validBaseUrl(baseUrl,input.protocol))throw new TypeError('Channel API base URL is invalid.');
    database.prepare(`INSERT INTO channels(id,name,protocol,enabled,priority,weight,timeout_ms,max_concurrent_requests,retry_policy,current_revision,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,name,input.protocol,input.enabled===false?0:1,input.priority??100,input.weight??1,input.timeoutMs??60_000,input.maxConcurrentRequests??null,json(input.retryPolicy??{maxAttempts:1}),revision,now,now);
    database.prepare('INSERT INTO channel_revisions(channel_id,revision,protocol,base_url,credential_ref,adapter_config,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id,revision,input.protocol,baseUrl,input.credentialRef??null,json(input.adapterConfig??{}),now);
    database.prepare("INSERT INTO channel_health(channel_id,state,updated_at) VALUES (?,'unknown',?)").run(id,now);
    this.audit?.(database,'model.channel.create',{channelId:id,protocol:input.protocol,credentialRef:input.credentialRef??null});
    return revision;
  }

  reviseChannelInTransaction(database: DatabaseSync, channelId: string, expectedRevision: number, input: Omit<ChannelInput, 'id'>): number {
    const next = expectedRevision + 1, now = this.now(), baseUrl = input.baseUrl ?? protocolHosts[input.protocol];
    if (!baseUrl) throw new TypeError('Unsupported Channel protocol.');
    if(!this.#validBaseUrl(baseUrl,input.protocol))throw new TypeError('Channel API base URL is invalid.');
    const current = database.prepare('SELECT name,enabled,priority,weight,timeout_ms,max_concurrent_requests,retry_policy FROM channels WHERE id=? AND deleted_at IS NULL AND current_revision=?').get(channelId,expectedRevision) as Row | undefined;
    if (!current) throw new Error('Channel revision conflict or Channel not found.');
    const changed = database.prepare(`UPDATE channels SET name=?,protocol=?,enabled=?,priority=?,weight=?,timeout_ms=?,max_concurrent_requests=?,retry_policy=?,current_revision=?,updated_at=? WHERE id=? AND current_revision=?`)
      .run(input.name.trim() || String(current.name),input.protocol,input.enabled===undefined?Number(current.enabled):(input.enabled?1:0),input.priority??Number(current.priority),input.weight??Number(current.weight),input.timeoutMs??Number(current.timeout_ms),input.maxConcurrentRequests===undefined?(current.max_concurrent_requests===null?null:Number(current.max_concurrent_requests)):input.maxConcurrentRequests,json(input.retryPolicy??JSON.parse(String(current.retry_policy))),next,now,channelId,expectedRevision);
    if (changed.changes !== 1) throw new Error('Channel revision conflict or Channel not found.');
    database.prepare('INSERT INTO channel_revisions(channel_id,revision,protocol,base_url,credential_ref,adapter_config,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(channelId,next,input.protocol,baseUrl,input.credentialRef??null,json(input.adapterConfig??{}),now);
    this.audit?.(database,'model.channel.revise',{channelId,revision:next,protocol:input.protocol,credentialRef:input.credentialRef??null});
    return next;
  }

  putChannelModelInTransaction(database: DatabaseSync, input: ChannelModelInput): string {
    const id = input.id ?? randomUUID(), now = this.now();
    const channel = database.prepare('SELECT current_revision FROM channels WHERE id=? AND deleted_at IS NULL').get(input.channelId) as Row | undefined;
    if (!channel) throw new Error('Channel does not exist.');
    if (!database.prepare('SELECT 1 FROM logical_models WHERE id=? AND deleted_at IS NULL').get(input.logicalModelId)) throw new Error('Logical model does not exist.');
    const revision = Number(channel.current_revision);
    const capabilities = { ...input.capabilities, source: input.capabilities.source ?? 'manual', verifiedAt: input.capabilities.verifiedAt ?? null };
    database.prepare(`INSERT INTO channel_models(id,channel_id,channel_revision,logical_model_id,upstream_model_id,enabled,priority,weight,capabilities,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id,input.channelId,revision,input.logicalModelId,input.upstreamModelId.trim(),input.enabled===false?0:1,input.priority??100,input.weight??1,json(capabilities),now,now);
    this.audit?.(database,'model.channel_model.create',{channelModelId:id,channelId:input.channelId,channelRevision:revision,logicalModelId:input.logicalModelId,upstreamModelId:input.upstreamModelId.trim()});
    return id;
  }

  setPolicyInTransaction(database: DatabaseSync, logicalModelId: string, input: RoutingPolicyInput): { logicalModelId: string; strategy: RoutingPolicyInput['strategy']; maxAttempts: number; preserveAffinity: boolean; allowFailover: boolean; allowCrossProviderFailover: boolean; fixedChannelId?: string } {
    const maxAttempts = input.maxAttempts ?? 1;
    const preserveAffinity = input.preserveAffinity ?? true;
    const allowFailover = input.allowFailover ?? false;
    const allowCrossProviderFailover = input.allowCrossProviderFailover ?? false;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new ModelRoutingPolicyError('invalid_max_attempts');
    if (typeof allowFailover !== 'boolean' || typeof allowCrossProviderFailover !== 'boolean') throw new TypeError('Routing failover flags must be boolean.');
    if (input.strategy === 'fixed' && (allowFailover || allowCrossProviderFailover)) throw new ModelRoutingPolicyError('fixed_channel_failover_not_allowed');
    if (allowCrossProviderFailover && !allowFailover) throw new ModelRoutingPolicyError('cross_provider_requires_failover');
    if (input.strategy === 'fixed' && (typeof input.fixedChannelId !== 'string' || !input.fixedChannelId.trim() || input.fixedChannelId.length > 256)) {
      throw new ModelRoutingPolicyError('fixed_channel_required');
    }
    if (input.strategy !== 'fixed' && input.fixedChannelId !== undefined) throw new ModelRoutingPolicyError('fixed_channel_not_allowed');
    const policy = {
      ...(input.fixedChannelId ? { fixedChannelId: input.fixedChannelId } : {}),
      ...(allowFailover ? { allowFailover: true } : {}),
      ...(allowCrossProviderFailover ? { allowCrossProviderFailover: true } : {}),
    };
    if (input.fixedChannelId) {
      const mapping = database.prepare(`SELECT 1 FROM channel_models cm JOIN channels c ON c.id=cm.channel_id AND cm.channel_revision=c.current_revision
        WHERE cm.logical_model_id=? AND cm.channel_id=? AND cm.deleted_at IS NULL AND c.deleted_at IS NULL`).get(logicalModelId, input.fixedChannelId);
      if (!mapping) throw new ModelRoutingPolicyError('fixed_channel_not_mapped');
    }
    const changed = database.prepare('UPDATE routing_policies SET strategy=?,max_attempts=?,preserve_affinity=?,policy=?,updated_at=? WHERE logical_model_id=? AND logical_model_id IN (SELECT id FROM logical_models WHERE deleted_at IS NULL)')
      .run(input.strategy,maxAttempts,preserveAffinity?1:0,json(policy),this.now(),logicalModelId);
    if (changed.changes !== 1) throw new Error('Logical Model routing policy not found.');
    this.audit?.(database,'model.routing_policy.update',{logicalModelId,...input,maxAttempts,preserveAffinity,allowFailover,allowCrossProviderFailover});
    return { logicalModelId, strategy: input.strategy, maxAttempts, preserveAffinity, allowFailover, allowCrossProviderFailover,
      ...(input.fixedChannelId ? { fixedChannelId: input.fixedChannelId } : {}) };
  }

  #validBaseUrl(value:string,protocol:AdapterProtocol):boolean {
    if(protocol==='mock')return value==='mock://local';
    try { const url=new URL(value); return (url.protocol==='http:'||url.protocol==='https:')&&!url.username&&!url.password&&!url.search&&!url.hash; }
    catch { return false; }
  }

  preserveAffinity(logicalModelId: string): boolean {
    return this.store.read((db)=>Number((db.prepare('SELECT preserve_affinity FROM routing_policies WHERE logical_model_id=?').get(logicalModelId) as Row|undefined)?.preserve_affinity??0)===1);
  }

  resolvePinned(logicalModelId: string, snapshot: ResolvedModelRoute, required: readonly ModelCapability[] = []): ResolvedModelRoute {
    return this.store.read((db)=>{
      const model=db.prepare('SELECT enabled,required_capabilities FROM logical_models WHERE id=?').get(logicalModelId) as Row|undefined;
      if(!model||Number(model.enabled)!==1)throw new Error('Logical Model is unavailable: '+logicalModelId);
      const policy=db.prepare('SELECT strategy,max_attempts,policy FROM routing_policies WHERE logical_model_id=?').get(logicalModelId) as Row|undefined;
      if(!policy)throw new Error('Logical Model has no routing policy.');
      const row=db.prepare("SELECT cm.enabled AS model_enabled,cm.logical_model_id,cm.channel_id,cm.channel_revision,cm.upstream_model_id,cm.capabilities, "+
        "c.enabled AS channel_enabled,r.protocol,r.base_url,r.credential_ref,r.adapter_config,h.state AS health_state,h.cooldown_until FROM channel_models cm JOIN channels c ON c.id=cm.channel_id "+
        "JOIN channel_revisions r ON r.channel_id=cm.channel_id AND r.revision=cm.channel_revision "+
        "LEFT JOIN channel_health h ON h.channel_id=c.id "+
        "WHERE cm.id=? AND cm.channel_id=? AND cm.channel_revision=?").get(snapshot.channelModelId,snapshot.channelId,snapshot.channelRevision) as Row|undefined;
      if(!row||Number(row.model_enabled)!==1||Number(row.channel_enabled)!==1
        ||String(row.logical_model_id)!==logicalModelId||snapshot.logicalModelId!==logicalModelId||String(row.protocol)!==snapshot.protocol
        ||String(row.upstream_model_id)!==snapshot.upstreamModelId||String(row.base_url)!==snapshot.baseUrl)throw new Error('NoAvailableChannel: pinned Channel Revision is no longer available.');
      if((row.health_state==='unhealthy'||row.health_state==='rate_limited')&&Number(row.cooldown_until??0)>this.now())
        throw new Error('NoAvailableChannel: pinned Channel is in health cooldown.');
      const capabilities=JSON.parse(String(row.capabilities)) as {supported?:ModelCapability[];contextWindow?:unknown;maxOutputTokens?:unknown};
      const requiredCapabilities=new Set<ModelCapability>([...JSON.parse(String(model.required_capabilities)),...required]);
      if(![...requiredCapabilities].every((capability)=>capabilities.supported?.includes(capability)))throw new Error('NoAvailableChannel: pinned Channel does not satisfy the required capabilities.');
      const dbConfig=JSON.parse(String(row.adapter_config)) as Record<string,unknown>;
      if((row.credential_ref===null?null:String(row.credential_ref))!==snapshot.credentialRef
        ||JSON.stringify(dbConfig)!==JSON.stringify(snapshot.adapterConfig))throw new Error('NoAvailableChannel: pinned Channel configuration does not match its immutable Revision.');
      const policyConfig=JSON.parse(String(policy.policy)) as {allowFailover?:unknown;allowCrossProviderFailover?:unknown};
      const providerId=typeof dbConfig.providerId==='string'?dbConfig.providerId:snapshot.baseUrl;
      return {...snapshot,...contextLimits(capabilities),providerId,routingStrategy:String(policy.strategy) as RoutingPolicyInput['strategy'],attemptLimit:Number(policy.max_attempts),
        allowFailover:policyConfig.allowFailover===true,allowCrossProviderFailover:policyConfig.allowCrossProviderFailover===true};
    });
  }

  resolve(logicalModelId: string, required: readonly ModelCapability[] = [], excludedChannelIds: readonly string[] = []): ResolvedModelRoute {
    return this.store.read((db) => {
      const model = db.prepare('SELECT enabled,required_capabilities FROM logical_models WHERE id=?').get(logicalModelId) as Row | undefined;
      if (!model || Number(model.enabled) !== 1) throw new Error('Logical Model is unavailable: ' + logicalModelId);
      const policy = db.prepare('SELECT strategy,max_attempts,policy FROM routing_policies WHERE logical_model_id=?').get(logicalModelId) as Row | undefined;
      if (!policy) throw new Error('Logical Model has no routing policy.');
      const requiredCapabilities = new Set<ModelCapability>([...JSON.parse(String(model.required_capabilities)), ...required]);
      const rows = db.prepare(`SELECT cm.id AS channel_model_id,cm.channel_id,cm.channel_revision,cm.upstream_model_id,cm.priority AS model_priority,cm.weight AS model_weight,cm.capabilities,
        c.protocol,c.priority AS channel_priority,c.weight AS channel_weight,c.timeout_ms,c.enabled AS channel_enabled,
        r.base_url,r.credential_ref,r.adapter_config,h.state AS health_state,h.cooldown_until,c.max_concurrent_requests,
        (SELECT COUNT(*) FROM model_attempts a WHERE a.channel_id=c.id AND a.status IN ('prepared','dispatched')) AS active_attempts
        FROM channel_models cm JOIN channels c ON c.id=cm.channel_id AND c.current_revision=cm.channel_revision
        JOIN channel_revisions r ON r.channel_id=cm.channel_id AND r.revision=cm.channel_revision
        LEFT JOIN channel_health h ON h.channel_id=c.id
        WHERE cm.logical_model_id=? AND cm.enabled=1 AND c.enabled=1`).all(logicalModelId) as Row[];
      const candidates = rows.filter((row) => {
        if (excludedChannelIds.includes(String(row.channel_id))) return false;
        if ((row.health_state === 'unhealthy'||row.health_state==='rate_limited') && Number(row.cooldown_until ?? 0) > this.now()) return false;
        if (row.max_concurrent_requests!==null && Number(row.active_attempts)>=Number(row.max_concurrent_requests)) return false;
        const capabilities = JSON.parse(String(row.capabilities)) as { supported?: ModelCapability[] };
        return [...requiredCapabilities].every((capability) => capabilities.supported?.includes(capability));
      }).sort((a,b) => Number(a.channel_priority)-Number(b.channel_priority) || Number(a.model_priority)-Number(b.model_priority) || String(a.channel_id).localeCompare(String(b.channel_id)));
      if (!candidates.length) throw new Error('NoAvailableChannel: no enabled Channel Model satisfies the required capabilities.');
      const strategy = String(policy.strategy);
      const policyConfig = JSON.parse(String(policy.policy)) as { fixedChannelId?: unknown;allowFailover?:unknown;allowCrossProviderFailover?:unknown };
      const routedCandidates = strategy === 'fixed'
        ? candidates.filter((row) => typeof policyConfig.fixedChannelId === 'string' && String(row.channel_id) === policyConfig.fixedChannelId)
        : candidates;
      if (!routedCandidates.length) {
        throw new Error(strategy === 'fixed'
          ? 'NoAvailableChannel: fixed Channel is disabled, unhealthy, at capacity, or does not satisfy the required capabilities.'
          : 'NoAvailableChannel: no enabled Channel Model satisfies the required capabilities.');
      }
      let selected = routedCandidates[0]!;
      if (strategy === 'weighted') {
        const highestPriority = routedCandidates.filter((row) =>
          Number(row.channel_priority) === Number(routedCandidates[0]!.channel_priority)
          && Number(row.model_priority) === Number(routedCandidates[0]!.model_priority));
        const total = highestPriority.reduce((sum,row)=>sum+Number(row.channel_weight)*Number(row.model_weight),0);
        let point = Math.min(this.random(),0.999999999)*total;
        selected = highestPriority.find((row)=>{ point -= Number(row.channel_weight)*Number(row.model_weight); return point < 0; })
          ?? highestPriority[highestPriority.length-1]!;
      }
      const capabilities = JSON.parse(String(selected.capabilities)) as { supported?: ModelCapability[]; contextWindow?: unknown; maxOutputTokens?: unknown };
      return {
        logicalModelId,providerId:typeof (JSON.parse(String(selected.adapter_config)) as Row).providerId==='string'?String((JSON.parse(String(selected.adapter_config)) as Row).providerId):String(selected.base_url),
        baseUrl:String(selected.base_url),channelId:String(selected.channel_id),channelRevision:Number(selected.channel_revision),channelModelId:String(selected.channel_model_id),
        protocol:String(selected.protocol) as AdapterProtocol,upstreamModelId:String(selected.upstream_model_id),credentialRef:selected.credential_ref===null?null:String(selected.credential_ref),
        adapterConfig:JSON.parse(String(selected.adapter_config)) as Record<string,unknown>,capabilities:capabilities.supported??[],...contextLimits(capabilities),timeoutMs:Number(selected.timeout_ms),attemptLimit:Number(policy.max_attempts),routingStrategy:strategy as RoutingPolicyInput['strategy'],
        allowFailover:policyConfig.allowFailover===true,allowCrossProviderFailover:policyConfig.allowCrossProviderFailover===true,
        maxConcurrentRequests:selected.max_concurrent_requests===null?null:Number(selected.max_concurrent_requests),
      };
    });
  }
}

function contextLimits(capabilities: { contextWindow?: unknown; maxOutputTokens?: unknown }): { contextWindow?: number; maxOutputTokens?: number } {
  const contextWindow = Number(capabilities.contextWindow);
  const maxOutputTokens = Number(capabilities.maxOutputTokens);
  return {
    ...(Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
    ...(Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0 ? { maxOutputTokens } : {}),
  };
}

const expireRateLimitsSchema = z.strictObject({ now: z.number().int().nonnegative() });
export function registerModelRoutingStorageCommands(processor: StorageWriteCommandProcessor): void {
  processor.register('model.channel_health.expire_rate_limits', (value) => expireRateLimitsSchema.parse(value), (database, input) =>
    ({ updated: Number(database.prepare("UPDATE channel_health SET state='unknown',cooldown_until=NULL,updated_at=? WHERE state='rate_limited' AND COALESCE(cooldown_until,0)<=?").run(input.now,input.now).changes) }));
}

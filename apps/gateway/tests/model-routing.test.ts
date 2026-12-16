import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { TestModelRoutingCatalog as ModelRoutingCatalog } from './helpers/model-routing.js';
import { TestModelPricingCatalog as ModelPricingCatalog } from './helpers/model-pricing.js';
import { registerModelRoutingStorageCommands } from '../src/modules/model/routing-catalog.js';
import { StorageWriteCommandProcessor } from '../src/modules/store/storage-write-processor.js';
import { StorageWriteCommandQueue } from '../src/modules/store/storage-write-command-queue.js';

let dataDir: string;
let store: GatewayStore;
let catalog: ModelRoutingCatalog;
let writes: StorageWriteCommandQueue;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-model-routing-'));
  store = await GatewayStore.open(dataDir);
  const processor = new StorageWriteCommandProcessor(store);
  registerModelRoutingStorageCommands(processor);
  writes = new StorageWriteCommandQueue(processor);
  catalog = new ModelRoutingCatalog(store, () => 1000, () => 0.4, undefined, writes);
  catalog.createLogicalModel({ id: 'chat', displayName: 'Chat', requiredCapabilities: ['text','streaming'] });
  catalog.createChannel({ id: 'primary', name: 'Primary', protocol: 'openai-responses', priority: 10, credentialRef: 'openai.api_key' });
  catalog.createChannel({ id: 'secondary', name: 'Secondary', protocol: 'anthropic-messages', priority: 20 });
  catalog.putChannelModel({ channelId: 'primary', logicalModelId: 'chat', upstreamModelId: 'gpt-test', capabilities: { supported: ['text','streaming','tools'] } });
  catalog.putChannelModel({ channelId: 'secondary', logicalModelId: 'chat', upstreamModelId: 'claude-test', capabilities: { supported: ['text','streaming'] } });
});

afterEach(async () => { await writes.close(); store.close(); await rm(dataDir, { recursive: true, force: true }); });

describe('ModelRoutingCatalog', () => {
  it('selects the highest priority capability-compatible Channel Model and snapshots its revision', () => {
    expect(catalog.resolve('chat', ['tools'])).toMatchObject({
      channelId: 'primary', channelRevision: 1, upstreamModelId: 'gpt-test', protocol: 'openai-responses',
      credentialRef: 'openai.api_key', capabilities: ['text','streaming','tools'],
    });
    expect(() => catalog.resolve('chat', ['vision'])).toThrow(/NoAvailableChannel/);
  });

  it('carries the channel model context window onto the resolved route', () => {
    catalog.createLogicalModel({ id: 'windowed', displayName: 'Windowed', requiredCapabilities: ['text'] });
    catalog.putChannelModel({ channelId: 'primary', logicalModelId: 'windowed', upstreamModelId: 'gpt-window', capabilities: { supported: ['text', 'streaming'], contextWindow: 131_072, maxOutputTokens: 8_192 } });
    expect(catalog.resolve('windowed')).toMatchObject({ upstreamModelId: 'gpt-window', contextWindow: 131_072, maxOutputTokens: 8_192 });
  });

  it('pins fixed routing to the configured Channel and fails closed when it is unavailable', () => {
    catalog.setPolicy('chat', { strategy: 'fixed', fixedChannelId: 'secondary' });
    expect(catalog.resolve('chat')).toMatchObject({ channelId: 'secondary', upstreamModelId: 'claude-test' });
    expect(store.read((db) => db.prepare('SELECT strategy,policy FROM routing_policies WHERE logical_model_id=?').get('chat')))
      .toEqual({ strategy: 'fixed', policy: '{"fixedChannelId":"secondary"}' });

    store.transaction((db) => db.prepare("UPDATE channels SET enabled=0 WHERE id='secondary'").run());
    expect(() => catalog.resolve('chat')).toThrow(/fixed Channel is disabled/);
    expect(() => catalog.setPolicy('chat', { strategy: 'fixed', fixedChannelId: 'missing' }))
      .toThrow('fixed_channel_not_mapped');
    expect(() => catalog.setPolicy('chat', { strategy: 'fixed', fixedChannelId: 'secondary', allowFailover: true }))
      .toThrow('fixed_channel_failover_not_allowed');
    expect(() => catalog.setPolicy('chat', { strategy: 'priority', fixedChannelId: 'secondary' }))
      .toThrow('fixed_channel_not_allowed');
  });

  it('uses the active attempt index for both route selection and dispatch admission', () => {
    const plans = store.read((db) => [
      db.prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM model_attempts WHERE channel_id=? AND status IN ('prepared','dispatched')").all('primary'),
      db.prepare(`EXPLAIN QUERY PLAN SELECT c.id, (SELECT COUNT(*) FROM model_attempts a
        WHERE a.channel_id=c.id AND a.status IN ('prepared','dispatched')) FROM channels c`).all(),
    ]);
    for (const plan of plans) {
      expect(plan.some(row => String(row.detail).includes('SEARCH') && String(row.detail).includes('ix_model_attempts_active_channel'))).toBe(true);
    }
  });

  it('requires explicit failover permission and defaults cross-provider failover off', () => {
    catalog.setPolicy('chat',{strategy:'priority',maxAttempts:3,allowFailover:true});
    expect(store.read((db)=>db.prepare('SELECT policy FROM routing_policies WHERE logical_model_id=?').get('chat')))
      .toEqual({policy:'{"allowFailover":true}'});
    expect(catalog.resolve('chat')).toMatchObject({allowFailover:true,allowCrossProviderFailover:false,providerId:'https://api.openai.com'});
    expect(()=>catalog.setPolicy('chat',{strategy:'priority',allowCrossProviderFailover:true}))
      .toThrow('cross_provider_requires_failover');
  });

  it('excludes rate-limited Channels until Retry-After cooldown expires, then returns them to unknown', async () => {
    store.transaction((db)=>db.prepare("UPDATE channel_health SET state='rate_limited',cooldown_until=1500 WHERE channel_id='primary'").run());
    expect(catalog.resolve('chat')).toMatchObject({channelId:'secondary'});
    const afterCooldown=new ModelRoutingCatalog(store,()=>1500,()=>0.4,undefined,writes);
    await afterCooldown.expireRateLimitedChannels();
    expect(afterCooldown.resolve('chat')).toMatchObject({channelId:'primary'});
    expect(store.read((db)=>db.prepare('SELECT state,cooldown_until FROM channel_health WHERE channel_id=?').get('primary')))
      .toEqual({state:'unknown',cooldown_until:null});
  });

  it('coalesces concurrent and recent cooldown cleanup writes', async () => {
    const submit = vi.spyOn(writes, 'submitCommand');
    await catalog.expireRateLimitedChannels();
    expect(submit).not.toHaveBeenCalled();
    store.transaction((db) => db.prepare("UPDATE channel_health SET state='rate_limited',cooldown_until=1001 WHERE channel_id='primary'").run());
    await catalog.expireRateLimitedChannels();
    expect(submit).not.toHaveBeenCalled();
    store.transaction((db) => db.prepare("UPDATE channel_health SET cooldown_until=1000 WHERE channel_id='primary'").run());
    await Promise.all([
      catalog.expireRateLimitedChannels(),
      catalog.expireRateLimitedChannels(),
      catalog.expireRateLimitedChannels(),
    ]);
    await catalog.expireRateLimitedChannels();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith('model.channel_health.expire_rate_limits', { now: 1000 });
  });

  it('routes through an expired cooldown immediately while health cleanup is throttled', () => {
    store.transaction((db) => db.prepare("UPDATE channel_health SET state='rate_limited',cooldown_until=1500 WHERE channel_id='primary'").run());
    const afterCooldown = new ModelRoutingCatalog(store, () => 1500, () => 0.4, undefined, writes);
    expect(afterCooldown.resolve('chat')).toMatchObject({ channelId: 'primary' });
    expect(store.read((db) => db.prepare('SELECT state,cooldown_until FROM channel_health WHERE channel_id=?').get('primary')))
      .toEqual({ state: 'rate_limited', cooldown_until: 1500 });
  });

  it('applies priority before weighted selection and weights only equal-priority routes', () => {
    catalog.setPolicy('chat', { strategy: 'weighted' });
    store.transaction((db) => db.prepare("UPDATE channels SET weight=100 WHERE id='secondary'").run());
    const weighted = new ModelRoutingCatalog(store, () => 1000, () => 0.95);

    expect(weighted.resolve('chat')).toMatchObject({ channelId: 'primary' });

    catalog.createChannel({ id: 'peer', name: 'Peer', protocol: 'openai-chat', priority: 10, weight: 9 });
    catalog.putChannelModel({ channelId: 'peer', logicalModelId: 'chat', upstreamModelId: 'peer-model', capabilities: { supported: ['text','streaming'] } });
    const weightedPeer = new ModelRoutingCatalog(store, () => 1000, () => 0.1);
    expect(weightedPeer.resolve('chat')).toMatchObject({ channelId: 'peer', upstreamModelId: 'peer-model' });
  });

  it('keeps prior Channel revisions immutable and requires a mapping for the new revision', () => {
    const revision = catalog.reviseChannel('primary', 1, { name: 'Primary v2', protocol: 'openai-chat', credentialRef: 'openai.api_key' });
    expect(revision).toBe(2);
    expect(() => store.transaction((db) => db.prepare('UPDATE channel_revisions SET base_url=? WHERE channel_id=? AND revision=1').run('https://invalid.example','primary'))).toThrow(/immutable/i);
    expect(catalog.resolve('chat')).toMatchObject({ channelId: 'secondary', channelRevision: 1 });
    catalog.putChannelModel({ channelId: 'primary', logicalModelId: 'chat', upstreamModelId: 'gpt-new', capabilities: { supported: ['text','streaming'] } });
    expect(store.read((db) => db.prepare("SELECT channel_id,channel_revision,enabled FROM channel_models ORDER BY channel_id,channel_revision").all())).toHaveLength(3);
    expect(catalog.resolve('chat')).toMatchObject({ channelId: 'primary', channelRevision: 2, upstreamModelId: 'gpt-new', protocol: 'openai-chat' });
  });

  it('uses provider-prefixed model IDs without YAML prefixes and routes the Bot default to the configured provider default', () => {
    catalog.ensureBootstrap('mock','mock/default');
    catalog.syncConfiguredProvider({
      id:'a6-api',name:'A6 API',protocol:'openai-chat',baseUrl:'https://api.example.test/v1',credentialRef:null,priority:100,
      models:[
        {upstreamModelId:'deepseek-v4.1-flash-1017',capabilities:['text','streaming','tools']},
        {upstreamModelId:'other-model',capabilities:['text','streaming']},
      ],
      defaultModelId:'deepseek-v4.1-flash-1017',isDefault:true,modelsDiscovered:true,
    });

    expect(catalog.resolve('a6-api/deepseek-v4.1-flash-1017')).toMatchObject({
      logicalModelId:'a6-api/deepseek-v4.1-flash-1017',channelId:'yaml-a6-api',upstreamModelId:'deepseek-v4.1-flash-1017',
    });
    expect(catalog.resolve('default')).toMatchObject({
      logicalModelId:'default',channelId:'yaml-a6-api',upstreamModelId:'deepseek-v4.1-flash-1017',
    });
    expect(() => catalog.resolve('yaml/a6-api/deepseek-v4.1-flash-1017')).toThrow(/Logical Model is unavailable/);
    expect(() => catalog.resolve('deepseek-v4.1-flash-1017')).toThrow(/Logical Model is unavailable/);
  });

  it('defines the required persisted Attempt route and transport snapshots', async () => {
    const columns = store.read((db) => db.prepare("PRAGMA table_info('model_attempts')").all().map((row) => String(row.name)));
    expect(columns).toContain('channel_revision');
    expect(columns).toContain('request_snapshot');
    expect(columns).toContain('transport_status');
  });

  it('skips a Channel during its unhealthy cooldown window', () => {
    store.transaction((db) => db.prepare("UPDATE channel_health SET state='unhealthy',cooldown_until=1500 WHERE channel_id='primary'").run());
    expect(catalog.resolve('chat')).toMatchObject({ channelId:'secondary',upstreamModelId:'claude-test' });
  });

  it('estimates token cost against an immutable effective Pricing Revision', () => {
    const channelModelId=String(store.read((db)=>db.prepare("SELECT id FROM channel_models WHERE channel_id='primary'").get()?.id));
    const pricing=new ModelPricingCatalog(store,()=>1000);
    const first=pricing.createRevision({channelModelId,currency:'USD',inputMicrosPerMillion:2_000_000,outputMicrosPerMillion:10_000_000,cachedInputMicrosPerMillion:500_000});
    expect(pricing.estimate(first,{inputTokens:100,outputTokens:10,cachedInputTokens:20,source:'provider',completeness:'complete'})).toBe(270);
    const second=pricing.createRevision({channelModelId,currency:'USD',inputMicrosPerMillion:1_000_000,outputMicrosPerMillion:3_000_000,effectiveAt:1100});
    expect(pricing.at(channelModelId,1000)?.revision).toBe(1);
    expect(pricing.at(channelModelId,1200)?.revision).toBe(2);
    expect(()=>store.transaction((db)=>db.prepare("UPDATE model_pricings SET input_micros_per_million=0 WHERE channel_model_id=? AND revision=1").run(channelModelId))).toThrow(/immutable/i);
  });
});

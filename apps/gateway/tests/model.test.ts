import { renderAgentPrompt } from '../src/modules/model/agent-prompt.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TestBotRuntime as BotRuntime } from './helpers/bot-runtime.js';
import { ModelInvocationService } from '../src/modules/model/model-invocation.js';
import { MockProtocolAdapter } from '../src/modules/model/adapters/mock.js';
import { scriptedAdapter, fixtureUsage } from './helpers/model-adapter.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { TestModelRoutingCatalog as ModelRoutingCatalog } from './helpers/model-routing.js';
import { ModelAdapterRegistry } from '../src/modules/model/service.js';
import { TestModelPricingCatalog as ModelPricingCatalog } from './helpers/model-pricing.js';
import { ProviderStateStore } from '../src/modules/model/provider-state-store.js';
import type { CanonicalModelAdapter, ProviderStateContinuation } from '../src/modules/model/service.js';
import type { ModelEvent } from '../src/modules/model/protocol/index.js';
import { RecoveryGate } from '../src/modules/recovery/recovery-gate.js';
import { BudgetReconciliationService } from '../src/modules/ops/budget-reconciliation.js';
import { StorageWriteCommandProcessor } from '../src/modules/store/storage-write-processor.js';
import { StorageWriteCommandQueue } from '../src/modules/store/storage-write-command-queue.js';
import { historyMessageDigest, parseModelInvocationSnapshot, parseRunInputSnapshot, parseRunTaintSources, registerModelInvocationStorageCommands,
  serializeModelInvocationSnapshot, serializeRunInputSnapshot, serializeRunTaintSources } from '../src/modules/model/model-invocation-storage.js';

let dataDir: string;
let store: GatewayStore;
let runtime: BotRuntime;
let runId: string;
let modelWrites: StorageWriteCommandQueue;
let activeProviderStates: ProviderStateStore | undefined;
let settleCompletedRun: ((database: Parameters<Parameters<GatewayStore['transaction']>[0]>[0], input: { runId: string; target: 'completed'; finalContent: string }, now: number) => void) | undefined;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-model-'));
  store = await GatewayStore.open(dataDir);
  const storageProcessor = new StorageWriteCommandProcessor(store);
  registerModelInvocationStorageCommands(storageProcessor, () => activeProviderStates,
    (database, input, now) => settleCompletedRun?.(database, input, now));
  modelWrites = new StorageWriteCommandQueue(storageProcessor);
  const routing = new ModelRoutingCatalog(store);
  routing.createLogicalModel({ id: 'default', displayName: 'Default', requiredCapabilities: ['text','streaming'] });
  routing.createChannel({ id: 'fixture', name: 'Fixture', protocol: 'mock' });
  routing.putChannelModel({ channelId: 'fixture', logicalModelId: 'default', upstreamModelId: 'mock/default', capabilities: { supported: ['text','streaming','tools'] } });
  store.transaction((db) => {
    const now = Date.now();
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('admin','user','Admin','{}','active',?)").run(now);
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('client','user','Client','{}','active',?)").run(now);
  });
  runtime = new BotRuntime(store, { authorizeAdministrator: (id) => { if (id !== 'admin') throw new Error('not admin'); } });
  runtime.createBot('admin', { id: 'bot-a', name: 'A', workspacePath: '/tmp/workspace-a', model: 'default', soul: 'Be useful.' });
  const admitted = runtime.admitMessage({ principalId: 'client', botId: 'bot-a', idempotencyKey: 'input-1', expectedHistoryRevision: 1, content: 'hello' });
  runId = admitted.runId;
  runtime.claimNext('bot-a');
});

afterEach(async () => {
  activeProviderStates = undefined;
  settleCompletedRun = undefined;
  await modelWrites.close({ rejectQueuedStreaming: false });
  store.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('A4 model invocation persistence', () => {
  const serviceFor = (adapter: CanonicalModelAdapter, tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }> = [], reservationMicros = 0, timeoutMs = 60_000, pricing?: ModelPricingCatalog) => {
    const adapters = new ModelAdapterRegistry();
    adapters.register(adapter, 'mock');
    return new ModelInvocationService(store, adapter, undefined, tools, Date.now, reservationMicros, timeoutMs, new ModelRoutingCatalog(store), adapters, pricing, undefined, modelWrites);
  };
  it('compresses large Run input snapshots losslessly and reads legacy JSON', () => {
    const snapshot = { messages: [{ role: 'user', content: 'run-input-snapshot-'.repeat(3_000) }] };
    const serialized = serializeRunInputSnapshot(snapshot);
    expect(JSON.parse(serialized)).toMatchObject({ kind: 'compressed_run_input_snapshot', version: 1, encoding: 'deflate-base64' });
    expect(Buffer.byteLength(serialized)).toBeLessThan(Buffer.byteLength(JSON.stringify(snapshot)) / 2);
    expect(parseRunInputSnapshot(serialized)).toEqual(snapshot);
    expect(parseRunInputSnapshot(JSON.stringify(snapshot))).toEqual(snapshot);
    const damaged = JSON.parse(serialized) as Record<string, unknown>;
    damaged.sha256 = '0'.repeat(64);
    expect(() => parseRunInputSnapshot(JSON.stringify(damaged))).toThrow(/digest does not match/i);
  });
  it('compresses large invocation snapshots losslessly and rejects corrupted data while reading legacy JSON', () => {
    const snapshot = { protocolVersion: '1', request: { messages: [{ role: 'user', content: 'history-snapshot-'.repeat(3_000) }] } };
    const serialized = serializeModelInvocationSnapshot(snapshot);
    expect(Buffer.byteLength(serialized)).toBeLessThan(Buffer.byteLength(JSON.stringify(snapshot)) / 2);
    expect(JSON.parse(serialized)).toMatchObject({ kind: 'compressed_model_invocation_snapshot', version: 1, encoding: 'deflate-base64' });
    expect(parseModelInvocationSnapshot(serialized)).toEqual(snapshot);
    expect(parseModelInvocationSnapshot(JSON.stringify(snapshot))).toEqual(snapshot);
    const damaged = JSON.parse(serialized) as Record<string, unknown>;
    damaged.sha256 = '0'.repeat(64);
    expect(() => parseModelInvocationSnapshot(JSON.stringify(damaged))).toThrow(/digest does not match/i);
  });
  it('compresses accumulated Run taint sources while keeping the JSON array shape and reading legacy JSON', () => {
    const sources = Array.from({ length: 300 }, (_, index) => `message:${String(index).padStart(6, '0')}:${'source-label-'.repeat(4)}`);
    const serialized = serializeRunTaintSources(sources);
    const stored = JSON.parse(serialized) as unknown[];
    expect(Array.isArray(stored)).toBe(true);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ kind: 'compressed_run_taint_sources', version: 1, encoding: 'deflate-base64' });
    expect(Buffer.byteLength(serialized)).toBeLessThan(Buffer.byteLength(JSON.stringify(sources)) / 2);
    expect(parseRunTaintSources(serialized)).toEqual(sources);
    expect(parseRunTaintSources(JSON.stringify(sources))).toEqual(sources);
    expect(store.read((db) => db.prepare('SELECT json_type(?) AS type').get(serialized))).toEqual({ type: 'array' });
    const damaged = structuredClone(stored) as Array<Record<string, unknown>>;
    damaged[0]!.sha256 = '0'.repeat(64);
    expect(() => parseRunTaintSources(JSON.stringify(damaged))).toThrow(/digest does not match/i);
  });
  it('settles a final response in the response transaction when a settler is available', async () => {
    settleCompletedRun = (database, input, now) => runtime.settleRunInTransaction(database, input, now);
    const adapter = scriptedAdapter('final-settlement', async function* () {
      yield { type: 'text', text: 'finished' };
      yield { type: 'complete' };
    });

    const result = await serviceFor(adapter).invoke(runId);

    expect(result).toMatchObject({ runId, text: 'finished', settled: true });
    expect(store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId))).toEqual({ status: 'completed' });
    expect(store.read((db) => db.prepare("SELECT content,visibility FROM messages WHERE run_id=? AND visibility='public' AND role='assistant'").all(runId)))
      .toEqual([{ content: 'finished', visibility: 'public' }]);
    expect(store.read((db) => db.prepare("SELECT COUNT(*) AS count FROM events WHERE run_id=? AND type='run.settled'").get(runId)))
      .toEqual({ count: 1 });
  });

  it('keeps a final response committed when optional settlement is rejected', async () => {
    settleCompletedRun = () => { throw new Error('settlement blocked'); };
    const adapter = scriptedAdapter('rejected-settlement', async function* () {
      yield { type: 'text', text: 'finished later' };
      yield { type: 'complete' };
    });

    const result = await serviceFor(adapter).invoke(runId);

    expect(result).toMatchObject({ runId, text: 'finished later' });
    expect(result.settled).toBeUndefined();
    expect(store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId))).toEqual({ status: 'running' });
    expect(store.read((db) => db.prepare('SELECT status FROM model_invocations WHERE run_id=?').get(runId))).toEqual({ status: 'completed' });
    expect(store.read((db) => db.prepare("SELECT COUNT(*) AS count FROM messages WHERE run_id=? AND visibility='staged'").get(runId)))
      .toEqual({ count: 1 });
  });

  it('hides mutation tools when the Bot workspace quota is unavailable', async () => {
    store.transaction((db) => {
      db.prepare("UPDATE channel_models SET capabilities=? WHERE channel_id='fixture'")
        .run(JSON.stringify({ supported: ['text', 'streaming', 'tools'] }));
      const row = db.prepare('SELECT input_snapshot FROM runs WHERE id=?').get(runId) as { input_snapshot: string };
      const snapshot = parseRunInputSnapshot(row.input_snapshot) as { permissionProfile?: Record<string, unknown> };
      snapshot.permissionProfile = { tools: { read: true, write: true, edit: true } };
      db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serializeRunInputSnapshot(snapshot), runId);
    });
    let exposedTools: string[] = [];
    const adapter = scriptedAdapter('quota-hidden-mutation-tools', async function* (request) {
      exposedTools = request.tools?.map((tool) => tool.name) ?? [];
      yield { type: 'complete' };
    });
    const adapters = new ModelAdapterRegistry();
    adapters.register(adapter, 'mock');
    const service = new ModelInvocationService(store, adapter, undefined, [
      { name: 'read', description: 'Read', parameters: { type: 'object' } },
      { name: 'write', description: 'Write', parameters: { type: 'object' } },
      { name: 'edit', description: 'Edit', parameters: { type: 'object' } },
    ], Date.now, 0, 60_000, new ModelRoutingCatalog(store), adapters, undefined, undefined, modelWrites, async () => false);

    await service.invoke(runId);
    expect(exposedTools).toEqual(['read']);
  });
  it('stores immutable Run history as verified message references and replays it into later model turns', async () => {
    const historyContent = 'history-reference-fixture-'.repeat(800);
    store.transaction((db) => {
      const run = db.prepare('SELECT input_snapshot FROM runs WHERE id=?').get(runId) as { input_snapshot: string };
      const snapshot = parseRunInputSnapshot(run.input_snapshot) as {
        historyMessageRefs: Array<{ kind: string; id: string; digest: string; admissionSequence?: number }>;
      };
      const ref = snapshot.historyMessageRefs[0]!;
      const messageId = ref.id;
      const message = db.prepare(`SELECT m.id,m.run_id AS runId,r.admission_sequence AS admissionSequence,
        m.message_ordinal AS messageOrdinal,m.role,m.source,m.content,m.content_trust AS contentTrust,
        m.instruction_authority AS instructionAuthority,m.provenance
        FROM messages m JOIN runs r ON r.id=m.run_id WHERE m.id=?`).get(messageId) as Record<string, unknown>;
      message.content = historyContent;
      db.prepare('UPDATE messages SET content=? WHERE id=?').run(historyContent, messageId);
      ref.digest = historyMessageDigest(message);
      db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serializeRunInputSnapshot(snapshot), runId);
    });

    const requests: Array<{ messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }> }> = [];
    const adapter = scriptedAdapter('history-reference', async function* (request) {
      requests.push(request);
      yield { type: 'text', text: 'turn-' + requests.length };
      yield { type: 'complete' };
    });
    const service = serviceFor(adapter);
    await service.invoke(runId);
    const checkpoint = store.read((db) => JSON.parse(String(db.prepare('SELECT checkpoint FROM runs WHERE id=?').get(runId)?.checkpoint)) as Record<string, unknown>);
    expect(checkpoint).not.toHaveProperty('includedMessageIds');

    const compacted = store.read((db) => parseRunInputSnapshot(String(db.prepare('SELECT input_snapshot FROM runs WHERE id=?').get(runId)?.input_snapshot)) as {
      messages: unknown[]; historyMessageRefs: Array<{ kind: string; id: string; digest: string }>;
    });
    expect(compacted.messages).toEqual([]);
    expect(compacted.historyMessageRefs).toHaveLength(1);
    expect(compacted.historyMessageRefs[0]).toMatchObject({ kind: 'message', digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(Buffer.byteLength(JSON.stringify(compacted))).toBeLessThan(2_000);
    expect(JSON.stringify(requests[0]?.messages)).toContain(historyContent);

    await service.invoke(runId);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.messages.slice(0, requests[0]!.messages.length)).toEqual(requests[0]?.messages);

    store.transaction((db) => {
      compacted.historyMessageRefs[0]!.digest = '0'.repeat(64);
      db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(JSON.stringify(compacted), runId);
    });
    await expect(service.invoke(runId)).rejects.toThrow(/digest does not match/i);
    expect(requests).toHaveLength(2);
    store.transaction((db) => {
      compacted.historyMessageRefs[0]!.id = 'missing-history-message';
      compacted.historyMessageRefs[0]!.digest = 'f'.repeat(64);
      db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(JSON.stringify(compacted), runId);
    });
    await expect(service.invoke(runId)).rejects.toThrow(/message reference is missing/i);
    expect(requests).toHaveLength(2);
    store.transaction((db) => {
      db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(JSON.stringify({ ...compacted, historyMessageRefs: 'invalid' }), runId);
    });
    await expect(service.invoke(runId)).rejects.toThrow(/compact Run history references are invalid/i);
    expect(requests).toHaveLength(2);
  });
  it('streams a QMP adapter response and atomically stores response, usage, checkpoint, and tool-call protocol', async () => {
    const adapter = scriptedAdapter('fixture', async function* () {
      yield { type: 'text', text: 'partial ' };
      yield { type: 'text', text: 'answer' };
      yield { type: 'tool', id: 'call-1', name: 'mock.echo', arguments: { input: 'x' } };
      yield { type: 'usage', usage: { ...fixtureUsage, inputTokens: 3, outputTokens: 2, totalTokens: 5, cachedInputTokens: 1, cacheWriteTokens: 0, reasoningTokens: 1 } };
      yield { type: 'complete' };
    });
    const channelModelId=String(store.read((db)=>db.prepare("SELECT id FROM channel_models WHERE channel_id='fixture'").get()?.id));
    const pricing=new ModelPricingCatalog(store);
    pricing.createRevision({channelModelId,currency:'USD',inputMicrosPerMillion:1_000_000,outputMicrosPerMillion:2_000_000});
    const service = serviceFor(adapter, [
      { name: 'mock.echo', description: 'Echo test', parameters: { type: 'object' } },
    ],0,60_000,pricing);
    const result = await service.invoke(runId);
    expect(result).toMatchObject({ runId, text: 'partial answer', usageStatus: 'known' });
    expect(store.read((db) => db.prepare("SELECT COUNT(*) AS count FROM storage_commit_ledger WHERE operation='model.invocation.stage_response_chunk'").get()?.count)).toBe(0);
    const snapshot = parseModelInvocationSnapshot(String(store.read((db) =>
      db.prepare('SELECT request_snapshot FROM model_invocations WHERE id=?').get(result.invocationId)?.request_snapshot,
    ))) as { protocolVersion: string; route: unknown; request: { protocolVersion: string; requestId: string; invocationId: string; messages: Array<{ content: unknown[] }> } };
    const canonicalRequest = snapshot.request;
    expect(snapshot.route).toBeTruthy();
    expect(canonicalRequest).toMatchObject({ protocolVersion: '1', invocationId: result.invocationId });
    expect(canonicalRequest.requestId).toBeTruthy();
    expect(canonicalRequest.messages[0]?.content).toEqual([{ type: 'text', text: renderAgentPrompt('Be useful.') }]);
    expect(JSON.stringify(canonicalRequest)).not.toContain('costMicros');
    const attemptSnapshot = store.read((db) => db.prepare('SELECT request_snapshot AS snapshot,request_digest AS digest FROM model_attempts WHERE invocation_id=? AND attempt_number=1').get(result.invocationId)) as { snapshot: string; digest: string };
    expect(JSON.parse(attemptSnapshot.snapshot)).toEqual({ kind: 'invocation_request_ref', invocationId: result.invocationId });
    expect(attemptSnapshot.digest).toBe(store.read((db) => db.prepare('SELECT request_digest FROM model_invocations WHERE id=?').get(result.invocationId)?.request_digest));
    const invocationSnapshot = String(store.read((db) => db.prepare('SELECT request_snapshot FROM model_invocations WHERE id=?').get(result.invocationId)?.request_snapshot));
    expect(Buffer.byteLength(invocationSnapshot)).toBeGreaterThan(Buffer.byteLength(attemptSnapshot.snapshot) * 5);
    expect(result.toolCallIds).toHaveLength(1);
    expect(store.read((db) => db.prepare('SELECT status, transport_status, usage_status FROM model_invocations WHERE id=?').get(result.invocationId)))
      .toEqual({ status: 'completed', transport_status: 'succeeded', usage_status: 'reported' });
    expect(store.read((db) => db.prepare('SELECT status, reserved_micros FROM budget_reservations WHERE invocation_id=?').get(result.invocationId)))
      .toEqual({ status: 'unknown', reserved_micros: 0 });
    expect(store.read((db) => db.prepare('SELECT tool_name, arguments, status FROM tool_calls WHERE invocation_id=?').get(result.invocationId)))
      .toEqual({ tool_name: 'mock.echo', arguments: '{"input":"x"}', status: 'proposed' });
    expect(JSON.parse(String(store.read((db) => db.prepare('SELECT response_snapshot FROM model_attempts WHERE invocation_id=? AND attempt_number=1').get(result.invocationId)?.response_snapshot))))
      .toEqual({ kind: 'invocation_response_ref', invocationId: result.invocationId, attemptNumber: 1 });
    expect(store.read((db) => db.prepare('SELECT attempt_number,channel_id,channel_revision,upstream_model_id,status,transport_status FROM model_attempts WHERE invocation_id=?').get(result.invocationId)))
      .toEqual({ attempt_number: 1, channel_id: 'fixture', channel_revision: 1, upstream_model_id: 'mock/default', status: 'succeeded', transport_status: 'succeeded' });
    expect(store.read((db)=>db.prepare('SELECT cost_micros,currency,usage_status,cost_status,pricing_revision FROM usage WHERE invocation_id=?').get(result.invocationId)))
      .toEqual({cost_micros:7,currency:'USD',usage_status:'known',cost_status:'estimated',pricing_revision:1});
    expect(store.read((db)=>db.prepare('SELECT total_tokens,cached_input_tokens,cache_write_tokens,reasoning_tokens,usage_source,usage_completeness FROM usage WHERE invocation_id=?').get(result.invocationId)))
      .toEqual({total_tokens:5,cached_input_tokens:1,cache_write_tokens:0,reasoning_tokens:1,usage_source:'provider',usage_completeness:'complete'});
    expect(store.read((db)=>db.prepare('SELECT pricing_revision FROM model_attempts WHERE invocation_id=?').get(result.invocationId)?.pricing_revision)).toBe(1);
    expect(store.read((db) => db.prepare("SELECT json_extract(checkpoint, '$.phase') AS phase FROM runs WHERE id=?").get(runId)?.phase))
      .toBe('tool_governance');
  });

  it('caps provider response persistence by combined UTF-8 text bytes', async () => {
    const oversizedText = '界'.repeat(349_526);
    expect(Buffer.byteLength(oversizedText, 'utf8')).toBeGreaterThan(1_048_576);
    const adapter = scriptedAdapter('oversized-text', async function* () {
      yield { type: 'text', text: oversizedText };
    });
    const service = serviceFor(adapter);

    await expect(service.invoke(runId)).rejects.toThrow(/outcome is unknown/i);

    expect(store.read((db) => db.prepare('SELECT status,response FROM model_invocations WHERE run_id=?').get(runId)))
      .toEqual({ status: 'unknown', response: null });
  });

  it('stages a response larger than one async-writer frame and atomically commits the assembled response', async () => {
    const largeText = 'large-response-'.repeat(30_000);
    expect(Buffer.byteLength(JSON.stringify({ text: largeText, calls: [] }), 'utf8')).toBeGreaterThan(256 * 1024);
    const adapter = scriptedAdapter('large-response', async function* () {
      yield { type: 'text', text: largeText };
      yield { type: 'complete' };
    });
    const result = await serviceFor(adapter).invoke(runId);
    expect(result.text).toBe(largeText);
    expect(store.read((db) => db.prepare('SELECT length(response) AS size,status FROM model_invocations WHERE id=?').get(result.invocationId)))
      .toMatchObject({ status: 'completed' });
    expect(store.read((db) => db.prepare('SELECT COUNT(*) AS count FROM model_invocation_response_staging WHERE invocation_id=?').get(result.invocationId)?.count)).toBe(0);
    expect(store.read((db) => db.prepare("SELECT COUNT(*) AS count FROM storage_commit_ledger WHERE operation='model.invocation.stage_response_chunk'").get()?.count)).toBeGreaterThan(1);
  });

  it('caps provider response persistence including tool argument bytes', async () => {
    const adapter = scriptedAdapter('oversized-tool-arguments', async function* () {
      yield { type: 'tool', id: 'large-call', name: 'mock.echo', arguments: { input: 'x'.repeat(1_048_576) } };
    });
    const service = serviceFor(adapter, [
      { name: 'mock.echo', description: 'Echo test', parameters: { type: 'object' } },
    ]);

    await expect(service.invoke(runId)).rejects.toThrow(/outcome is unknown/i);

    expect(store.read((db) => db.prepare('SELECT status,response FROM model_invocations WHERE run_id=?').get(runId)))
      .toEqual({ status: 'unknown', response: null });
    expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM tool_calls WHERE run_id=?').get(runId)?.count)))
      .toBe(0);
  });

  it('records dispatched failures as unknown and refuses to retry them automatically', async () => {
    const adapter = scriptedAdapter('failing-fixture', async function* () { throw new Error('adapter secret must not escape'); });
    const service = serviceFor(adapter);
    await expect(service.invoke(runId)).rejects.toThrow(/outcome is unknown/i);
    const invocationId = store.read((db) => db.prepare('SELECT id FROM model_invocations WHERE run_id=?').get(runId)?.id);
    expect(store.read((db) => db.prepare('SELECT status, transport_status, usage_status FROM model_invocations WHERE id=?').get(String(invocationId))))
      .toEqual({ status: 'unknown', transport_status: 'unknown', usage_status: 'unknown' });
    expect(store.read((db) => db.prepare('SELECT status FROM budget_reservations WHERE invocation_id=?').get(String(invocationId))?.status)).toBe('unknown');
    await expect(service.invoke(runId)).rejects.toThrow(/automatic retry is unsafe/i);
  });

  it('settles an explicit provider HTTP rejection as known failure without retrying on recovery', async () => {
    const adapter: CanonicalModelAdapter = {
      id: 'http-rejection-fixture', version: '1',
      async *stream(request) {
        yield { type: 'response.failed', invocationId: request.invocationId, sequence: 1, timestamp: Date.now(),
          error: { category: 'billing', code: 'http_402', message: 'Provider returned HTTP 402.', retryable: false, upstreamStatus: 402 } };
      },
    };
    const service = serviceFor(adapter, [], 25_000);
    await expect(service.invoke(runId)).rejects.toThrow(/HTTP 402; automatic retry is not performed/i);
    const invocationId = String(store.read((db) => db.prepare('SELECT id FROM model_invocations WHERE run_id=?').get(runId)?.id));
    expect(store.read((db) => db.prepare('SELECT status,transport_status,usage_status FROM model_invocations WHERE id=?').get(invocationId)))
      .toEqual({ status: 'failed', transport_status: 'succeeded', usage_status: 'unknown' });
    expect(store.read((db) => db.prepare('SELECT status,transport_status FROM model_attempts WHERE invocation_id=?').get(invocationId)))
      .toEqual({ status: 'failed', transport_status: 'succeeded' });
    expect(store.read((db) => db.prepare('SELECT status,reserved_micros FROM budget_reservations WHERE invocation_id=?').get(invocationId)))
      .toEqual({ status: 'unknown', reserved_micros: 25_000 });
    expect(store.read((db) => db.prepare('SELECT usage_status,input_tokens,cost_micros FROM usage WHERE invocation_id=?').get(invocationId)))
      .toEqual({ usage_status: 'unknown', input_tokens: null, cost_micros: null });
    expect(store.read((db) => JSON.parse(String(db.prepare('SELECT checkpoint FROM runs WHERE id=?').get(runId)?.checkpoint))))
      .toMatchObject({ phase: 'provider_rejected', invocationId, providerFailure: { category: 'billing', code: 'http_402', upstreamStatus: 402 } });
    expect(await new RecoveryGate(store).reconcile(runId)).toEqual({ kind: 'safe_failure', runId, reason: 'provider_rejected' });
  });

  it('marks a rate-limited Channel unavailable until the upstream cooldown expires', async () => {
    const adapter: CanonicalModelAdapter = {
      id:'rate-limit-fixture',version:'1',
      async *stream(request){
        yield {type:'response.failed',invocationId:request.invocationId,sequence:1,timestamp:Date.now(),
          error:{category:'rate_limit',code:'http_429',message:'Provider returned HTTP 429.',retryable:true,upstreamStatus:429,retryAfterMs:5000}} as ModelEvent;
      },
    };
    const service=serviceFor(adapter);
    await expect(service.invoke(runId)).rejects.toThrow(/HTTP 429/i);
    expect(store.read((db)=>db.prepare("SELECT state,cooldown_until FROM channel_health WHERE channel_id='fixture'").get()))
      .toMatchObject({state:'rate_limited',cooldown_until:expect.any(Number)});
    expect(store.read((db)=>Number(db.prepare("SELECT cooldown_until FROM channel_health WHERE channel_id='fixture'").get()?.cooldown_until)-Date.now()))
      .toBeGreaterThan(4500);
  });

  it('fails over a retryable HTTP response before exposing output and records both Attempts', async () => {
    const routing = new ModelRoutingCatalog(store);
    routing.createChannel({ id: 'cross-provider', name: 'Cross Provider', protocol: 'openai-chat', priority: 150 });
    routing.putChannelModel({ channelId: 'cross-provider', logicalModelId: 'default', upstreamModelId: 'other-provider/model', capabilities: { supported: ['text','streaming'] } });
    routing.createChannel({ id: 'same-provider-fallback', name: 'Same Provider Fallback', protocol: 'mock', priority: 200 });
    routing.putChannelModel({ channelId: 'same-provider-fallback', logicalModelId: 'default', upstreamModelId: 'mock/fallback', capabilities: { supported: ['text','streaming'] } });
    routing.setPolicy('default', { strategy: 'priority', maxAttempts: 2, preserveAffinity: false, allowFailover: true });
    const adapter: CanonicalModelAdapter = {
      id: 'mock', version: 'retry-fixture',
      async *stream(request) {
        if(request.model==='mock/default'){
          yield { type: 'response.failed', invocationId: request.invocationId, sequence: 1, timestamp: Date.now(),
            error: { category: 'provider_unavailable', code: 'http_503', message: 'Provider returned HTTP 503.', retryable: true, upstreamStatus: 503, retryAfterMs: 0 } } as ModelEvent;
          return;
        }
        yield { type: 'text.delta', invocationId: request.invocationId, sequence: 1, timestamp: Date.now(), partId: 'part-1', text: 'fallback answer' } as ModelEvent;
        yield { type: 'response.completed', invocationId: request.invocationId, sequence: 2, timestamp: Date.now(), response: {
          requestId: request.requestId, invocationId: request.invocationId, model: request.model,
          message: { id: 'message-1', role: 'assistant', content: [{ type: 'text', text: 'fallback answer' }] }, finishReason: 'stop',
          usage: { ...fixtureUsage, inputTokens: 3, outputTokens: 2, totalTokens: 5 },
        } } as ModelEvent;
      },
    };
    const adapters = new ModelAdapterRegistry(); adapters.register(adapter, 'mock');
    const service = new ModelInvocationService(store, adapter, undefined, [], Date.now, 25_000, 60_000, routing, adapters, undefined, undefined, modelWrites);
    const streamed: string[] = [];
    const result = await service.invoke(runId, undefined, (chunk) => streamed.push(chunk));
    expect(result).toMatchObject({ text: 'fallback answer', usage: null, usageStatus: 'unknown' });
    expect(streamed).toEqual(['fallback answer']);
    expect(store.read((db) => db.prepare('SELECT attempt_number,channel_id,upstream_model_id,status,transport_status FROM model_attempts WHERE invocation_id=? ORDER BY attempt_number').all(result.invocationId)))
      .toEqual([
        { attempt_number: 1, channel_id: 'fixture', upstream_model_id: 'mock/default', status: 'failed', transport_status: 'succeeded' },
        { attempt_number: 2, channel_id: 'same-provider-fallback', upstream_model_id: 'mock/fallback', status: 'succeeded', transport_status: 'succeeded' },
      ]);
    expect(store.read((db) => db.prepare('SELECT response_snapshot FROM model_attempts WHERE invocation_id=? AND attempt_number=1').get(result.invocationId)?.response_snapshot))
      .toBe(JSON.stringify({ failure: { code: 'http_503', upstreamStatus: 503, retryAfterMs: 0 } }));
    const requestSnapshots = store.read((db) => db.prepare('SELECT attempt_number AS attemptNumber,request_snapshot AS snapshot FROM model_attempts WHERE invocation_id=? ORDER BY attempt_number').all(result.invocationId)) as Array<{ attemptNumber: number; snapshot: string }>;
    expect(JSON.parse(requestSnapshots[0]!.snapshot)).toEqual({ kind: 'invocation_request_ref', invocationId: result.invocationId });
    expect(JSON.parse(requestSnapshots[1]!.snapshot)).toMatchObject({ protocolVersion: '1', invocationId: result.invocationId, model: 'mock/fallback' });
    expect(JSON.parse(String(store.read((db) => db.prepare('SELECT response_snapshot FROM model_attempts WHERE invocation_id=? AND attempt_number=2').get(result.invocationId)?.response_snapshot))))
      .toEqual({ kind: 'invocation_response_ref', invocationId: result.invocationId, attemptNumber: 2 });
    expect(store.read((db) => db.prepare(`SELECT u.usage_status AS usageStatus,a.attempt_number AS attemptNumber,a.reserved_micros AS reservedMicros,
        u.input_tokens AS inputTokens,u.output_tokens AS outputTokens
      FROM model_attempt_usage u JOIN model_attempts a ON a.id=u.attempt_id WHERE a.invocation_id=? ORDER BY a.attempt_number`).all(result.invocationId)))
      .toEqual([
        { usageStatus: 'unknown', attemptNumber: 1, reservedMicros: 25_000, inputTokens: null, outputTokens: null },
        { usageStatus: 'tokens_only', attemptNumber: 2, reservedMicros: 25_000, inputTokens: 3, outputTokens: 2 },
      ]);
    expect(store.read((db) => db.prepare('SELECT reserved_micros,status FROM budget_reservations WHERE invocation_id=?').get(result.invocationId)))
      .toEqual({ reserved_micros: 50_000, status: 'unknown' });
  });

  it('does not switch channels after text has been exposed to the caller', async () => {
    const routing = new ModelRoutingCatalog(store);
    routing.createChannel({ id: 'alternate', name: 'Alternate', protocol: 'openai-chat', priority: 200 });
    routing.putChannelModel({ channelId: 'alternate', logicalModelId: 'default', upstreamModelId: 'alternate/model', capabilities: { supported: ['text','streaming'] } });
    routing.setPolicy('default', { strategy: 'priority', maxAttempts: 2, preserveAffinity: false, allowFailover: true, allowCrossProviderFailover: true });
    const adapter: CanonicalModelAdapter = {
      id: 'mock', version: 'partial-failure-fixture',
      async *stream(request) {
        yield { type: 'text.delta', invocationId: request.invocationId, sequence: 1, timestamp: Date.now(), partId: 'part-1', text: 'partial' } as ModelEvent;
        yield { type: 'response.failed', invocationId: request.invocationId, sequence: 2, timestamp: Date.now(),
          error: { category: 'provider_unavailable', code: 'http_503', message: 'Provider returned HTTP 503.', retryable: true, upstreamStatus: 503 } } as ModelEvent;
      },
    };
    const adapters = new ModelAdapterRegistry(); adapters.register(adapter, 'mock');
    const service = new ModelInvocationService(store, adapter, undefined, [], Date.now, 0, 60_000, routing, adapters, undefined, undefined, modelWrites);
    const visible: string[] = [];
    await expect(service.invoke(runId, undefined, (chunk) => visible.push(chunk))).rejects.toThrow(/outcome is unknown/i);
    expect(visible).toEqual(['partial']);
    expect(store.read((db) => db.prepare('SELECT attempt_number,channel_id,status FROM model_attempts WHERE invocation_id=(SELECT id FROM model_invocations WHERE run_id=?)').all(runId)))
      .toEqual([{ attempt_number: 1, channel_id: 'fixture', status: 'unknown' }]);
  });

  it('reconciles a single Attempt cost into both Invocation and Attempt accounting records', async () => {
    const adapter = scriptedAdapter('reconcile-fixture', async function* () {
      yield { type: 'usage', usage: { ...fixtureUsage, inputTokens: 4, outputTokens: 2, totalTokens: 6 } };
      yield { type: 'complete' };
    });
    const result = await serviceFor(adapter).invoke(runId);
    expect(result.usageStatus).toBe('tokens_only');
    const reconciliation = store.transaction((db) => new BudgetReconciliationService(store).reconcileInTransaction(db, {
      invocationId: result.invocationId, principalId: 'admin', expectedRevision: 0,
      inputTokens: 4, outputTokens: 2, costMicros: 900, currency: 'USD',
      evidenceRef: 'provider-export:single-attempt', reason: 'Matched the provider record.',
    }));
    expect(reconciliation).toMatchObject({ usageStatus: 'known', costStatus: 'reconciled', costMicros: 900 });
    expect(store.read((db) => db.prepare(`SELECT usage_status,cost_status,cost_micros,currency FROM model_attempt_usage
      WHERE attempt_id=(SELECT id FROM model_attempts WHERE invocation_id=?)`).get(result.invocationId)))
      .toEqual({ usage_status: 'known', cost_status: 'reconciled', cost_micros: 900, currency: 'USD' });
  });

  it('reuses encrypted Provider State only while the pinned revision and canonical history prefix still match', async () => {
    const routing=new ModelRoutingCatalog(store);
    routing.createChannel({id:'responses-state',name:'Responses State',protocol:'openai-responses',priority:0});
    routing.putChannelModel({channelId:'responses-state',logicalModelId:'default',upstreamModelId:'gpt-state',priority:100,capabilities:{supported:['text','streaming','tools']}});
    const states:Array<ProviderStateContinuation|undefined>=[];
    let turn=0;
    const adapter:CanonicalModelAdapter={
      id:'openai-responses',version:'fixture',
      async *stream(request, _signal, providerState) {
        states.push(providerState);
        turn+=1;
        yield {type:'response.started',invocationId:request.invocationId,sequence:1,timestamp:turn,responseId:'response-'+turn} as ModelEvent;
        yield {type:'text.delta',invocationId:request.invocationId,sequence:2,timestamp:turn,partId:'text-'+turn,text:'turn '+turn} as ModelEvent;
        yield {type:'response.completed',invocationId:request.invocationId,sequence:3,timestamp:turn,response:{
          requestId:request.requestId,invocationId:request.invocationId,model:request.model,
          message:{id:'assistant-'+turn,role:'assistant',content:[{type:'text',text:'turn '+turn}]},
          finishReason:'stop',providerState:{responseId:'response-'+turn},
        }} as ModelEvent;
      },
    };
    const adapters=new ModelAdapterRegistry();adapters.register(adapter,'openai-responses');
    const statesStore=new ProviderStateStore(store,'0123456789abcdef0123456789abcdef0123456789abcdef');
    activeProviderStates=statesStore;
    const service=new ModelInvocationService(store,adapter,undefined,[],Date.now,0,60_000,routing,adapters,undefined,statesStore,modelWrites);
    const first=await service.invoke(runId);
    expect(first).not.toHaveProperty('providerStateRef');
    expect(store.read((db)=>db.prepare('SELECT upstream_response_id FROM provider_states').get())).toEqual({upstream_response_id:null});
    routing.createChannel({id:'aaa-mock-alt',name:'Alternative',protocol:'mock',priority:0});
    routing.putChannelModel({channelId:'aaa-mock-alt',logicalModelId:'default',upstreamModelId:'mock/alt',priority:100,capabilities:{supported:['text','streaming']}});
    routing.reviseChannel('responses-state',1,{name:'Responses State Revised',protocol:'openai-responses',priority:50});
    expect(await service.invoke(runId)).toMatchObject({text:'turn 2'});
    expect(states[0]).toBeUndefined();
    const requests=store.read((db)=>db.prepare('SELECT request_snapshot FROM model_invocations WHERE run_id=? ORDER BY ordinal').all(runId)) as Array<{request_snapshot:string}>;
    const firstRequest=parseModelInvocationSnapshot(requests[0]!.request_snapshot) as {route:{channelId:string;channelRevision:number;protocol:string;upstreamModelId:string};request:{messages:unknown[]}};
    const secondRequest=parseModelInvocationSnapshot(requests[1]!.request_snapshot) as {route:{channelId:string;channelRevision:number;protocol:string;upstreamModelId:string};request:{messages:unknown[]}};
    expect(secondRequest.route).toMatchObject({...firstRequest.route,channelRevision:1});
    expect(secondRequest.request.messages.slice(0,firstRequest.request.messages.length)).toEqual(firstRequest.request.messages);
    expect(secondRequest.request.messages).toHaveLength(firstRequest.request.messages.length + 1);
    expect(states[1]).toEqual({ payload: { responseId: 'response-1' }, historyMessageCount: 2 });
    expect(store.read((db)=>db.prepare('SELECT COUNT(*) AS n FROM provider_states').get()?.n)).toBe(2);
    routing.reviseChannel('responses-state',2,{name:'Responses State Disabled',protocol:'openai-responses',priority:50,enabled:false});
    await expect(service.invoke(runId)).rejects.toThrow(/pinned Channel Revision is no longer available/i);
    expect(store.read((db)=>db.prepare('SELECT COUNT(*) AS n FROM model_invocations WHERE run_id=?').get(runId)?.n)).toBe(2);
  });

  it('provides deterministic streaming from the Mock Protocol Adapter', async () => {
    const service = serviceFor(new MockProtocolAdapter());
    const result = await service.invoke(runId);
    expect(result.text).toContain('hello');
    expect(result.usageStatus).toBe('tokens_only');
  });
});


it("marks a timed out dispatched invocation unknown and aborts the provider stream", async () => {
  let observedAbort = false;
  const adapter = scriptedAdapter('deadline-fixture', async function* (_request, signal) {
    await new Promise<void>((_resolve, reject) => {
      if (signal?.aborted) { observedAbort = true; reject(signal.reason); return; }
      signal?.addEventListener('abort', () => { observedAbort = true; reject(signal.reason); }, { once: true });
    });
  });
  const adapters = new ModelAdapterRegistry(); adapters.register(adapter, 'mock');
  const service = new ModelInvocationService(store, adapter, undefined, [], Date.now, 500_000, 5, new ModelRoutingCatalog(store), adapters, undefined, undefined, modelWrites);
  await expect(service.invoke(runId)).rejects.toThrow(/outcome is unknown/i);
  expect(observedAbort).toBe(true);
  const invocation = store.read((db) => db.prepare("SELECT id,status,transport_status,deadline_at FROM model_invocations WHERE run_id=?").get(runId)) as { id: string; status: string; transport_status: string; deadline_at: number };
  expect(invocation.status).toBe("unknown");
  expect(invocation.transport_status).toBe("unknown");
  expect(invocation.deadline_at).toBeGreaterThan(0);
  expect(store.read((db) => db.prepare("SELECT status FROM budget_reservations WHERE invocation_id=?").get(invocation.id)?.status)).toBe("unknown");
  await expect(service.invoke(runId)).rejects.toThrow(/automatic retry is unsafe/i);
});

it('keeps a streaming invocation alive while the provider keeps making progress', async () => {
  let observedAbort = false;
  const adapter = scriptedAdapter('stream-progress-fixture', async function* (_request, signal) {
    signal?.addEventListener('abort', () => { observedAbort = true; }, { once: true });
    for (let index = 0; index < 15; index += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      signal?.throwIfAborted();
      yield { type: 'text', text: String(index) };
    }
    yield { type: 'complete' };
  });
  const adapters = new ModelAdapterRegistry();
  adapters.register(adapter, 'mock');
  const service = new ModelInvocationService(
    store, adapter, undefined, [], Date.now, 0, 200,
    new ModelRoutingCatalog(store), adapters, undefined, undefined, modelWrites,
  );
  const result = await service.invoke(runId);
  expect(result.text).toBe('01234567891011121314');
  expect(observedAbort).toBe(false);
});

it('discards incomplete response chunks when recovery finds an interrupted dispatched invocation', async () => {
  const adapter = scriptedAdapter('response-stage-recovery', async function* () {
    yield { type: 'text', text: 'completed before simulated crash' };
    yield { type: 'complete' };
  });
  const adapters = new ModelAdapterRegistry(); adapters.register(adapter, 'mock');
  const service = new ModelInvocationService(store, adapter, undefined, [], Date.now, 0, 60_000, new ModelRoutingCatalog(store), adapters, undefined, undefined, modelWrites);
  const result = await service.invoke(runId);
  store.transaction((db) => {
    db.prepare("UPDATE model_invocations SET status='invoking',transport_status='dispatched',response=NULL WHERE id=?").run(result.invocationId);
    db.prepare("UPDATE model_attempts SET status='dispatched',transport_status='dispatched' WHERE invocation_id=? AND attempt_number=1").run(result.invocationId);
    db.prepare(`INSERT INTO model_invocation_response_staging(invocation_id,attempt_number,chunk_index,chunk_count,payload_sha256,chunk_base64,created_at)
      VALUES (?,1,0,1,?,?,?)`).run(result.invocationId,'a'.repeat(64),Buffer.from('incomplete').toString('base64'),Date.now());
  });
  expect(await new RecoveryGate(store).reconcile(runId)).toEqual({ kind: 'safe_failure', runId, reason: 'provider_outcome_unknown' });
  expect(store.read((db) => db.prepare('SELECT COUNT(*) AS count FROM model_invocation_response_staging WHERE invocation_id=?').get(result.invocationId)?.count)).toBe(0);
});

import { OpenAIResponsesAdapter } from '../src/modules/model/openai-responses.js';
import { FetchHttpSseTransport } from '../src/modules/model/http-sse-transport.js';

it('maps OpenAI Responses SSE without storing the credential and retains token-only usage', async () => {
  const encoder = new TextEncoder();
  const frames = [
    { type: 'response.output_text.delta', delta: 'OpenAI ' },
    { type: 'response.output_text.delta', delta: 'answer' },
    { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'openai-call', name: 'mock.echo', arguments: '{"input":"x"}' } },
    { type: 'response.completed', response: { usage: { input_tokens: 9, output_tokens: 4 } } },
  ].map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('');
  let authorization = '';
  const adapter = new OpenAIResponsesAdapter('test-secret', new FetchHttpSseTransport(async (_input, init) => {
    authorization = new Headers(init?.headers).get('authorization') ?? '';
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode(frames)); controller.close(); },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }));
  const adapters = new ModelAdapterRegistry(); adapters.register(adapter, 'mock');
  const service = new ModelInvocationService(store, adapter, undefined, [
    { name: 'mock.echo', description: 'Echo test', parameters: { type: 'object' } },
  ], Date.now, 250_000, 60_000, new ModelRoutingCatalog(store), adapters, undefined, undefined, modelWrites);
  const result = await service.invoke(runId);
  expect(authorization).toBe('Bearer test-secret');
  expect(result).toMatchObject({ text: 'OpenAI answer', usageStatus: 'tokens_only' });
  expect(result.toolCallIds).toHaveLength(1);
  const persisted = store.read((db) => db.prepare('SELECT request_snapshot FROM model_invocations WHERE id=?').get(result.invocationId)?.request_snapshot);
  expect(String(persisted)).not.toContain('test-secret');
  expect(store.read((db) => db.prepare('SELECT input_tokens, output_tokens, cost_micros, currency, usage_status FROM usage WHERE invocation_id=?').get(result.invocationId)))
    .toEqual({ input_tokens: 9, output_tokens: 4, cost_micros: null, currency: null, usage_status: 'tokens_only' });
  expect(store.read((db) => db.prepare('SELECT status, reserved_micros FROM budget_reservations WHERE invocation_id=?').get(result.invocationId)))
    .toEqual({ status: 'unknown', reserved_micros: 250_000 });
});

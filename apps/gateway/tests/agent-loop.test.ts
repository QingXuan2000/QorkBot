import { resolveToolCapabilities, type ToolCapabilityDescriptor } from '../src/modules/execution/capabilities.js';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentLoop } from '../src/modules/runtime/agent-loop.js';
import { ContextBuilder } from '../src/modules/model/context-builder.js';
import { RecoveryGate } from '../src/modules/recovery/recovery-gate.js';
import { TestBotRuntime as BotRuntime } from './helpers/bot-runtime.js';
import { ModelInvocationService } from '../src/modules/model/model-invocation.js';
import { scriptedAdapter, fixtureUsage } from './helpers/model-adapter.js';
import { createMockTools } from '../src/modules/execution/mock-tools.js';
import { NativeReadExecutor } from '../src/modules/execution/native-read-executor.js';
import { NativeMutationExecutor } from '../src/modules/execution/native-mutation-executor.js';
import { WorkerPool } from '../src/worker/pool.js';
import { OpenAIResponsesAdapter } from '../src/modules/model/openai-responses.js';
import { FetchHttpSseTransport } from '../src/modules/model/http-sse-transport.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { TestModelRoutingCatalog as ModelRoutingCatalog } from './helpers/model-routing.js';
import { StorageWriteCommandProcessor } from '../src/modules/store/storage-write-processor.js';
import { StorageWriteCommandQueue } from '../src/modules/store/storage-write-command-queue.js';
import { registerRuntimeStorageCommands } from '../src/modules/runtime/storage-commands.js';
import { ModelAdapterRegistry, type CanonicalModelAdapter } from '../src/modules/model/service.js';
import type { ModelEvent } from '../src/modules/model/protocol/index.js';
import { registerModelInvocationStorageCommands } from '../src/modules/model/model-invocation-storage.js';
import { parseRunInputSnapshot, serializeRunInputSnapshot } from '../src/modules/model/model-invocation-storage.js';
import { registerExecutionStorageCommands } from '../src/modules/execution/storage-commands.js';
import { authorizeToolForExecutionInTransaction } from '../src/modules/runtime/agent-loop-storage.js';

let dataDir: string;
let store: GatewayStore;
let runtime: BotRuntime;
let runtimeWrites: StorageWriteCommandQueue;
let runId: string;
let storageAvailable = true;
let workerPool: WorkerPool | undefined;
const engineBinary = fileURLToPath(new URL('../native/bin/qorkbot-engine', import.meta.url));
const workerEntry = fileURLToPath(new URL('../dist/worker/index.js', import.meta.url));
const descriptor = { name: 'mock.echo', description: 'Echo', parameters: { type: 'object' } };

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-loop-'));
  storageAvailable = true;
  store = await GatewayStore.open(dataDir);
  const routing = new ModelRoutingCatalog(store);
  routing.createLogicalModel({ id: 'default', displayName: 'Default', requiredCapabilities: ['text','streaming'] });
  routing.createChannel({ id: 'fixture', name: 'Fixture', protocol: 'mock' });
  routing.putChannelModel({ channelId: 'fixture', logicalModelId: 'default', upstreamModelId: 'mock/default', capabilities: { supported: ['text','streaming','tools'] } });
  const now = Date.now();
  store.transaction((db) => {
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('admin','user','Admin','{}','active',?)").run(now);
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('client','user','Client','{}','active',?)").run(now);
  });
  runtime = new BotRuntime(store, { authorizeAdministrator: (id) => { if (id !== 'admin') throw new Error('not admin'); }, tryReserveStorage: () => storageAvailable });
  const processor = new StorageWriteCommandProcessor(store);
  registerRuntimeStorageCommands(processor, runtime);
  registerModelInvocationStorageCommands(processor);
  registerExecutionStorageCommands(processor, authorizeToolForExecutionInTransaction);
  runtimeWrites = new StorageWriteCommandQueue(processor);
  runtime.createBot('admin', { id: 'bot-loop', name: 'Loop', workspacePath: '/tmp/loop-workspace', model: 'default', permissionProfile: { tools: ['mock.echo'] } });
  const admitted = runtime.admitMessage({ principalId: 'client', botId: 'bot-loop', idempotencyKey: 'loop-1', expectedHistoryRevision: 1, content: 'start' });
  runId = admitted.runId;
  runtime.claimNext('bot-loop');
});
afterEach(async () => { if (workerPool) { await workerPool.close(); workerPool = undefined; } await runtimeWrites.close({ rejectQueuedStreaming: false }); store.close(); await rm(dataDir, { recursive: true, force: true }); });

function service(
  adapter: ReturnType<typeof scriptedAdapter>,
  limits: { models?: number; tools?: number; denied?: number } = {},
  nativeReadExecutor?: NativeReadExecutor,
  toolMode: 'mock' | 'sandboxed_read' | 'sandboxed_mutation' | 'disabled' = 'mock',
  toolDescriptor: ToolCapabilityDescriptor = descriptor,
  nativeMutationExecutor?: NativeMutationExecutor,
) {
  const adapters = new ModelAdapterRegistry(); adapters.register(adapter, 'mock');
  const invocation = new ModelInvocationService(store, adapter, undefined, [toolDescriptor], Date.now, 0, 60_000, new ModelRoutingCatalog(store), adapters, undefined, undefined, runtimeWrites);
  return new AgentLoop(store, runtime, invocation, createMockTools(), runtimeWrites, Date.now, limits.models, limits.tools,
    limits.denied, 60_000, new RecoveryGate(store), nativeReadExecutor, toolMode, nativeMutationExecutor);
}
function twoTurnToolProvider() {
  let ordinal = 0;
  return scriptedAdapter('two-turn', async function* () {
    if (ordinal++ === 0) yield { type: 'tool', id: 'echo-1', name: 'mock.echo', arguments: { input: 'echoed' } };
    else yield { type: 'text', text: 'final answer' };
    yield { type: 'usage', usage: fixtureUsage };
    yield { type: 'complete' };
  });
}

describe('A5 Agent Loop, governance, and recovery', () => {
  it('processes calls serially, adopts each result with its checkpoint, then commits final response', async () => {
    const loop = service(twoTurnToolProvider());
    const result = await loop.run(runId);
    expect(result).toMatchObject({ runId, status: 'completed', finalContent: 'final answer' });
    expect(store.read((db) => db.prepare('SELECT status,logical_result FROM tool_calls WHERE run_id=?').get(runId)))
      .toEqual({ status: 'succeeded', logical_result: '{"kind":"mock","output":"echoed"}' });
    expect(store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status)).toBe('completed');
    expect(runtime.listMessages('bot-loop').map((message) => message.content)).toContain('final answer');
  });

  it('fails an oversized current turn before any model invocation', async () => {
    const botId = 'overflow-bot';
    runtime.createBot('admin', { id: botId, name: 'Overflow', workspacePath: '/tmp/overflow-workspace', model: 'default' });
    const admitted = runtime.admitMessage({ principalId: 'client', botId, idempotencyKey: 'overflow-1', expectedHistoryRevision: 1, content: 'x'.repeat(2_000) });
    runtime.claimNext(botId);
    let called = false;
    const adapters = new ModelAdapterRegistry();
    const adapter = scriptedAdapter('overflow', async function* () {
      called = true;
      yield { type: 'text', text: 'should not run' };
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    adapters.register(adapter, 'mock');
    const invocation = new ModelInvocationService(store, adapter, new ContextBuilder(1_000), [], Date.now, 0, 60_000, new ModelRoutingCatalog(store), adapters, undefined, undefined, runtimeWrites);
    const loop = new AgentLoop(store, runtime, invocation, createMockTools(), runtimeWrites, Date.now, undefined, undefined, undefined, 60_000, new RecoveryGate(store));
    await expect(loop.run(admitted.runId)).resolves.toMatchObject({ runId: admitted.runId, status: 'failed' });
    expect(called).toBe(false);
    expect(store.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM model_invocations WHERE run_id=?').get(admitted.runId)?.count))).toBe(0);
    expect(JSON.parse(String(store.read((db) => db.prepare("SELECT payload FROM events WHERE run_id=? AND type='run.settled'").get(admitted.runId)?.payload))).failureCode)
      .toBe('context_limit_exceeded');
  });

  it('fails when the current turn fits the character budget but not the model token window', async () => {
    store.transaction((db) => db.prepare('UPDATE channel_models SET capabilities=? WHERE channel_id=?').run(JSON.stringify({
      supported: ['text', 'streaming', 'tools'], contextWindow: 4,
    }), 'fixture'));
    let called = false;
    const loop = service(scriptedAdapter('token-window', async function* () {
      called = true;
      yield { type: 'text', text: 'no' };
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    }));
    await expect(loop.run(runId)).resolves.toMatchObject({ status: 'failed' });
    expect(called).toBe(false);
    expect(JSON.parse(String(store.read((db) => db.prepare("SELECT payload FROM events WHERE run_id=? AND type='run.settled'").get(runId)?.payload))).failureCode)
      .toBe('context_limit_exceeded');
  });

  it('keeps text shown before a provider failure out of the successful history', async () => {
    const visible: string[] = [];
    const adapter: CanonicalModelAdapter = {
      id: 'mock', version: 'fail-after-text',
      async *stream(request) {
        yield { type: 'text.delta', invocationId: request.invocationId, sequence: 1, timestamp: 1, partId: 'part', text: 'partial answer' } as ModelEvent;
        yield { type: 'response.failed', invocationId: request.invocationId, sequence: 2, timestamp: 2, error: {
          category: 'invalid_request', code: 'content_filter', message: 'Provider rejected the displayed text.', retryable: false, upstreamStatus: 400,
        } } as ModelEvent;
      },
    };
    const adapters = new ModelAdapterRegistry();
    adapters.register(adapter, 'mock');
    const invocation = new ModelInvocationService(store, adapter, undefined, [], Date.now, 0, 60_000, new ModelRoutingCatalog(store), adapters, undefined, undefined, runtimeWrites);
    const loop = new AgentLoop(store, runtime, invocation, createMockTools(), runtimeWrites, Date.now, undefined, undefined, undefined, 60_000, new RecoveryGate(store));
    loop.subscribeTextDeltas(runId, (text) => visible.push(text));
    await expect(loop.run(runId)).resolves.toMatchObject({ runId, status: 'failed' });
    expect(visible).toEqual(['partial answer']);
    expect(runtime.listMessages('bot-loop').some((message) => String(message.content).includes('partial answer'))).toBe(false);
    expect(store.read((db) => db.prepare("SELECT status FROM model_invocations WHERE run_id=?").get(runId))).toEqual({ status: 'unknown' });
    expect(store.read((db) => db.prepare("SELECT status FROM runs WHERE id=?").get(runId))).toEqual({ status: 'failed' });
  });

  it('keeps text shown before a broken provider stream out of the successful history', async () => {
    const visible: string[] = [];
    const adapter: CanonicalModelAdapter = {
      id: 'mock', version: 'stream-ended',
      async *stream(request) {
        yield { type: 'text.delta', invocationId: request.invocationId, sequence: 1, timestamp: 1, partId: 'part', text: 'partial answer' } as ModelEvent;
      },
    };
    const adapters = new ModelAdapterRegistry();
    adapters.register(adapter, 'mock');
    const invocation = new ModelInvocationService(store, adapter, undefined, [], Date.now, 0, 60_000, new ModelRoutingCatalog(store), adapters, undefined, undefined, runtimeWrites);
    const loop = new AgentLoop(store, runtime, invocation, createMockTools(), runtimeWrites, Date.now, undefined, undefined, undefined, 60_000, new RecoveryGate(store));
    loop.subscribeTextDeltas(runId, (text) => visible.push(text));
    await expect(loop.run(runId)).resolves.toMatchObject({ runId, status: 'failed' });
    expect(visible).toEqual(['partial answer']);
    expect(runtime.listMessages('bot-loop').some((message) => String(message.content).includes('partial answer'))).toBe(false);
    expect(store.read((db) => db.prepare("SELECT status,transport_status FROM model_invocations WHERE run_id=?").get(runId))).toEqual({ status: 'unknown', transport_status: 'unknown' });
  });

  it('does not store text shown before a late refusal as the successful answer', async () => {
    const visible: string[] = [];
    const adapter: CanonicalModelAdapter = {
      id: 'mock', version: 'late-refusal',
      async *stream(request) {
        yield { type: 'text.delta', invocationId: request.invocationId, sequence: 1, timestamp: 1, partId: 'part', text: 'partial answer' } as ModelEvent;
        yield { type: 'response.completed', invocationId: request.invocationId, sequence: 2, timestamp: 2, response: {
          requestId: request.requestId, invocationId: request.invocationId, model: request.model,
          message: { id: 'assistant', role: 'assistant', content: [{ type: 'text', text: 'partial answer' }, { type: 'refusal', text: 'refused' }] },
          finishReason: 'refusal',
        } } as ModelEvent;
      },
    };
    const adapters = new ModelAdapterRegistry();
    adapters.register(adapter, 'mock');
    const invocation = new ModelInvocationService(store, adapter, undefined, [], Date.now, 0, 60_000, new ModelRoutingCatalog(store), adapters, undefined, undefined, runtimeWrites);
    const loop = new AgentLoop(store, runtime, invocation, createMockTools(), runtimeWrites, Date.now, undefined, undefined, undefined, 60_000, new RecoveryGate(store));
    loop.subscribeTextDeltas(runId, (text) => visible.push(text));
    await expect(loop.run(runId)).resolves.toMatchObject({ runId, status: 'failed' });
    expect(visible).toEqual(['partial answer']);
    expect(runtime.listMessages('bot-loop').some((message) => String(message.content).includes('partial answer'))).toBe(false);
    expect(store.read((db) => db.prepare("SELECT status FROM model_invocations WHERE run_id=?").get(runId))).toEqual({ status: 'unknown' });
  });

  it('rechecks a Bot queue when a new Admission arrives as its drain observes an empty queue', async () => {
    const botId = 'drain-race-bot';
    runtime.createBot('admin', { id: botId, name: 'Drain race', workspacePath: '/tmp/drain-race-workspace', model: 'default' });
    const first = runtime.admitMessage({ principalId: 'client', botId, idempotencyKey: 'drain-race-1', expectedHistoryRevision: 1, content: 'first' });
    const loop = service(scriptedAdapter('drain-race', async function* () {
      yield { type: 'text', text: 'completed' };
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    }));
    let injected = false;
    let secondRunId: string | undefined;
    const submit = runtimeWrites.submitCommand.bind(runtimeWrites);
    runtimeWrites.submitCommand = async (operation, payload, options) => {
      const response = await submit(operation, payload, options);
      if (operation === 'runtime.run.claim' && (payload as { botId?: string }).botId === botId
        && response.result === null && !injected) {
        injected = true;
        const second = runtime.admitMessage({ principalId: 'client', botId, idempotencyKey: 'drain-race-2',
          expectedHistoryRevision: runtime.getBot(botId).historyRevision, content: 'second' });
        secondRunId = second.runId;
        void loop.enqueueBot(botId);
      }
      return response;
    };

    await loop.enqueueBot(botId);

    expect(injected).toBe(true);
    if (!secondRunId) throw new Error('Second admission was not injected');
    expect(store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(first.runId)?.status)).toBe('completed');
    expect(store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(secondRunId as string)?.status)).toBe('completed');
  });

  it('fails a confirmed read-only tool failure and continues the Bot queue', async () => {
    const botId = 'read-failure-queue-bot';
    runtime.createBot('admin', { id: botId, name: 'Read failure queue', workspacePath: '/tmp/read-failure-queue', model: 'default',
      permissionProfile: { tools: ['read'] } });
    const first = runtime.admitMessage({ principalId: 'client', botId, idempotencyKey: 'read-failure-1',
      expectedHistoryRevision: 1, content: 'read this' });
    const second = runtime.admitMessage({ principalId: 'client', botId, idempotencyKey: 'read-failure-2',
      expectedHistoryRevision: 2, content: 'next message' });
    let invocation = 0;
    const adapter = scriptedAdapter('read-failure-then-answer', async function* () {
      if (invocation++ === 0) {
        yield { type: 'tool', id: 'read-failure-call', name: 'read', arguments: { path: 'missing.txt' } };
      } else {
        yield { type: 'text', text: 'Queue continued.' };
      }
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    const executor = {
      async execute({ toolCallId }: { toolCallId: string }) {
        store.transaction(db => db.prepare("UPDATE tool_calls SET status='failed',current_execution_id=NULL,logical_result=?,updated_at=? WHERE id=?")
          .run(JSON.stringify({ ok: false, error: 'not_found' }), Date.now(), toolCallId));
        throw new Error('native_file_tool_failed:not_found');
      },
    } as unknown as NativeReadExecutor;
    const loop = service(adapter, {}, executor, 'sandboxed_read', {
      name: 'read', description: 'Read file', parameters: { type: 'object' },
    });

    await loop.enqueueBot(botId);

    expect(store.read(db => db.prepare('SELECT status FROM runs WHERE id=?').get(first.runId)?.status)).toBe('failed');
    expect(store.read(db => db.prepare('SELECT status FROM tool_calls WHERE run_id=?').get(first.runId)?.status)).toBe('failed');
    expect(store.read(db => db.prepare('SELECT status FROM runs WHERE id=?').get(second.runId)?.status)).toBe('completed');
    expect(runtime.getAvailability(botId)).toBe('available');
  });

  it('dispatches an explicitly enabled Read Tool through NativeReadExecutor and resumes after Receipt adoption', async () => {
    let ordinal = 0;
    let dispatched = 0;
    const adapter = scriptedAdapter('native-read-loop', async function* () {
      if (ordinal++ === 0) {
        yield { type: 'tool', id: 'read-1', name: 'read', arguments: { path: 'notes.txt' } };
      } else {
        yield { type: 'text', text: 'Read complete.' };
      }
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    store.transaction((db) => {
      const row = db.prepare('SELECT input_snapshot FROM runs WHERE id=?').get(runId) as { input_snapshot: string };
      const snapshot = parseRunInputSnapshot(row.input_snapshot);
      snapshot.permissionProfile = { tools: { read: true } };
      db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serializeRunInputSnapshot(snapshot), runId);
    });
    const executor = {
      async execute({ toolCallId }: { toolCallId: string }) {
        dispatched++;
        store.transaction((db) => {
          const now = Date.now();
          db.prepare("UPDATE tool_calls SET status='succeeded',logical_result=?,updated_at=? WHERE id=? AND status='intent_committed'")
            .run(JSON.stringify({ kind: 'native_read', content: 'file contents', bytesRead: 13 }), now, toolCallId);
          const checkpoint = JSON.parse(String(db.prepare('SELECT checkpoint FROM runs WHERE id=?').get(runId)?.checkpoint));
          const { pendingToolCallId: _pending, ...rest } = checkpoint;
          db.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=?')
            .run(JSON.stringify({ ...rest, phase: 'consume_result', step: Number(rest.step ?? 0) + 1, updatedAt: now }), now, runId);
        });
        return { executionId: 'native-read-test', content: 'file contents', bytesRead: 13 };
      },
    } as unknown as NativeReadExecutor;
    const readTool = {
      name: 'read',
      description: 'Read a UTF-8 text file inside the Bot workspace.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
    };

    expect(await service(adapter, {}, executor, 'sandboxed_read', readTool).run(runId))
      .toMatchObject({ runId, status: 'completed', finalContent: 'Read complete.' });
    expect(dispatched).toBe(1);
    expect(store.read((db) => db.prepare('SELECT status,logical_result FROM tool_calls WHERE run_id=?').get(runId)))
      .toEqual({ status: 'succeeded', logical_result: '{"kind":"native_read","content":"file contents","bytesRead":13}' });
  });

  it('defers native tool authorization into execution preparation when the executor supports it', async () => {
    let ordinal = 0;
    const adapter = scriptedAdapter('native-read-merge-loop', async function* () {
      if (ordinal++ === 0) {
        yield { type: 'tool', id: 'read-merge-1', name: 'read', arguments: { path: 'notes.txt' } };
      } else {
        yield { type: 'text', text: 'Read merge complete.' };
      }
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    store.transaction((db) => {
      const row = db.prepare('SELECT input_snapshot FROM runs WHERE id=?').get(runId) as { input_snapshot: string };
      const snapshot = parseRunInputSnapshot(row.input_snapshot);
      snapshot.permissionProfile = { tools: { read: true } };
      db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serializeRunInputSnapshot(snapshot), runId);
    });
    const observed: Array<{ authorizeTool: unknown; statusBefore: unknown }> = [];
    const executor = {
      supportsAuthorizationMerge: true,
      async execute({ toolCallId, authorizeTool }: { toolCallId: string; authorizeTool?: boolean }) {
        observed.push({
          authorizeTool,
          statusBefore: store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE id=?').get(toolCallId)?.status),
        });
        store.transaction((db) => {
          const now = Date.now();
          authorizeToolForExecutionInTransaction(db, 'bot-loop', toolCallId, now);
          db.prepare("UPDATE tool_calls SET status='succeeded',current_execution_id=NULL,logical_result=?,updated_at=? WHERE id=?")
            .run(JSON.stringify({ kind: 'native_read', content: 'file contents', bytesRead: 13 }), now, toolCallId);
          const checkpoint = JSON.parse(String(db.prepare('SELECT checkpoint FROM runs WHERE id=?').get(runId)?.checkpoint));
          const { pendingToolCallId: _pending, ...rest } = checkpoint;
          db.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=?')
            .run(JSON.stringify({ ...rest, phase: 'consume_result', step: Number(rest.step ?? 0) + 1, updatedAt: now }), now, runId);
        });
        return { executionId: 'native-read-merge-test', content: 'file contents', bytesRead: 13 };
      },
    } as unknown as NativeReadExecutor;
    const readTool = {
      name: 'read',
      description: 'Read a UTF-8 text file inside the Bot workspace.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
    };

    expect(await service(adapter, {}, executor, 'sandboxed_read', readTool).run(runId))
      .toMatchObject({ runId, status: 'completed', finalContent: 'Read merge complete.' });
    expect(observed).toEqual([{ authorizeTool: true, statusBefore: 'proposed' }]);
    expect(store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE run_id=?').get(runId)))
      .toEqual({ status: 'succeeded' });
  });

  it('dispatches an explicitly enabled Stat Tool through the native file executor', async () => {
    let ordinal = 0;
    let dispatched = 0;
    const adapter = scriptedAdapter('native-stat-loop', async function* () {
      if (ordinal++ === 0) yield { type: 'tool', id: 'stat-1', name: 'stat', arguments: { path: 'notes.txt' } };
      else yield { type: 'text', text: 'File metadata returned.' };
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    store.transaction((db) => {
      const row = db.prepare('SELECT input_snapshot FROM runs WHERE id=?').get(runId) as { input_snapshot: string };
      const snapshot = parseRunInputSnapshot(row.input_snapshot);
      snapshot.permissionProfile = { tools: { stat: true } };
      db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serializeRunInputSnapshot(snapshot), runId);
    });
    const executor = {
      async execute({ toolCallId }: { toolCallId: string }) {
        dispatched++;
        store.transaction((db) => {
          const now = Date.now();
          db.prepare("UPDATE tool_calls SET status='succeeded',logical_result=?,updated_at=? WHERE id=? AND status='intent_committed'")
            .run(JSON.stringify({ kind: 'file', bytes: 42 }), now, toolCallId);
          const checkpoint = JSON.parse(String(db.prepare('SELECT checkpoint FROM runs WHERE id=?').get(runId)?.checkpoint));
          const { pendingToolCallId: _pending, ...rest } = checkpoint;
          db.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=?')
            .run(JSON.stringify({ ...rest, phase: 'consume_result', step: Number(rest.step ?? 0) + 1, updatedAt: now }), now, runId);
        });
        return { executionId: 'native-stat-test', toolName: 'stat', kind: 'file', bytes: 42 };
      },
    } as unknown as NativeReadExecutor;
    const statTool = {
      name: 'stat',
      description: 'Inspect the type and size of a file or directory inside the Bot workspace.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
    };

    expect(await service(adapter, {}, executor, 'sandboxed_read', statTool).run(runId))
      .toMatchObject({ runId, status: 'completed', finalContent: 'File metadata returned.' });
    expect(dispatched).toBe(1);
    expect(store.read((db) => db.prepare('SELECT status,logical_result FROM tool_calls WHERE run_id=?').get(runId)))
      .toEqual({ status: 'succeeded', logical_result: '{"kind":"file","bytes":42}' });
  });

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'routes an authorized model Write Tool through AgentLoop and the mutation Receipt path', async () => {
      const workspace = join(dataDir, 'native-mutation-workspace');
      await mkdir(workspace, { recursive: true });
      await writeFile(join(workspace, 'hello.txt'), 'before\n', { mode: 0o400 });
      store.transaction((db) => {
        const run = db.prepare('SELECT permission_profile_id AS profileId,input_snapshot FROM runs WHERE id=?').get(runId) as {
          profileId: string; input_snapshot: string;
        };
        const snapshot = parseRunInputSnapshot(run.input_snapshot) as unknown as Record<string, unknown>;
        snapshot.permissionProfile = { tools: { write: true } };
        db.prepare('UPDATE bots SET workspace_path=? WHERE id=?').run(workspace, 'bot-loop');
        db.prepare('UPDATE permission_profiles SET profile=? WHERE id=?').run(JSON.stringify({ tools: { write: true } }), run.profileId);
        db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serializeRunInputSnapshot(snapshot), runId);
      });
      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000,
        receiptSpoolDirectory: join(dataDir, 'execution', 'receipts') });
      const readExecutor = new NativeReadExecutor(store, dataDir, workerPool, runtimeWrites);
      const mutationExecutor = new NativeMutationExecutor(store, dataDir, workerPool, runtimeWrites,
        { ensureProtection: async () => ({ status: 'protected' }) } as never,
        { ensureMutationHeadroom: async () => true } as never,
        { verify: async () => true } as never);
      const content = 'written by the authorized model tool\n';
      let ordinal = 0;
      const adapter = scriptedAdapter('native-write-e2e', async function* () {
        if (ordinal++ === 0) yield { type: 'tool', id: 'real-write-1', name: 'write', arguments: { path: 'hello.txt', content } };
        else yield { type: 'text', text: 'The file was updated.' };
        yield { type: 'usage', usage: fixtureUsage };
        yield { type: 'complete' };
      });
      const writeTool = resolveToolCapabilities({ tools: { mode: 'sandboxed_mutation' } }).tools.find((tool) => tool.name === 'write')!;
      const loopResult = await service(adapter, {}, readExecutor, 'sandboxed_mutation', writeTool, mutationExecutor).run(runId);
      expect(loopResult)
        .toMatchObject({ runId, status: 'completed', finalContent: 'The file was updated.' });
      expect(await readFile(join(workspace, 'hello.txt'), 'utf8')).toBe(content);
      expect(store.read((db) => db.prepare(`SELECT t.status AS toolStatus,e.lifecycle_status AS lifecycleStatus,
        r.adopted_at AS adoptedAt,r.spool_deleted_at AS spoolDeletedAt FROM tool_calls t
        JOIN execution_instances e ON e.id=t.selected_execution_id
        JOIN execution_receipts r ON r.execution_id=e.id WHERE t.run_id=?`).get(runId)))
        .toMatchObject({ toolStatus: 'succeeded', lifecycleStatus: 'stopped', adoptedAt: expect.any(Number), spoolDeletedAt: expect.any(Number) });
    }, 45_000,
  );

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'resolves a large Native Read Receipt into the next model context without duplicating its result', async () => {
      const workspace = join(dataDir, 'native-workspace');
      await mkdir(workspace, { recursive: true });
      const fileContent = 'x'.repeat(16_384);
      await writeFile(join(workspace, 'hello.txt'), fileContent, { mode: 0o400 });
      store.transaction((db) => {
        const run = db.prepare('SELECT permission_profile_id AS profileId,input_snapshot FROM runs WHERE id=?').get(runId) as {
          profileId: string; input_snapshot: string;
        };
        const snapshot = parseRunInputSnapshot(run.input_snapshot);
        snapshot.permissionProfile = { tools: { read: true } };
        db.prepare('UPDATE bots SET workspace_path=? WHERE id=?').run(workspace, 'bot-loop');
        db.prepare('UPDATE permission_profiles SET profile=? WHERE id=?').run(JSON.stringify({ tools: { read: true } }), run.profileId);
        db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serializeRunInputSnapshot(snapshot), runId);
      });
      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000, receiptSpoolDirectory: join(dataDir, 'execution', 'receipts') });
      const executor = new NativeReadExecutor(store, dataDir, workerPool, runtimeWrites);
      let ordinal = 0;
      let secondTurnMessages = '';
      const adapter = scriptedAdapter('native-read-e2e', async function* (request) {
        if (ordinal++ === 0) yield { type: 'tool', id: 'real-read-1', name: 'read', arguments: { path: 'hello.txt' } };
        else { secondTurnMessages = JSON.stringify(request.messages); yield { type: 'text', text: 'I read the file.' }; }
        yield { type: 'usage', usage: fixtureUsage };
        yield { type: 'complete' };
      });
      const readTool = {
        name: 'read',
        description: 'Read a UTF-8 text file inside the Bot workspace.',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
      };

      const loopResult = await service(adapter, {}, executor, 'sandboxed_read', readTool).run(runId);
      expect(loopResult).toMatchObject({ runId, status: 'completed', finalContent: 'I read the file.' });
      expect(secondTurnMessages).toContain(fileContent);
      expect(store.read((db) => db.prepare('SELECT t.status,t.logical_result,t.current_execution_id AS currentExecutionId, e.lifecycle_status AS lifecycleStatus,r.adopted_at AS adoptedAt,r.spool_deleted_at AS spoolDeletedAt FROM tool_calls t JOIN execution_instances e ON e.id=t.selected_execution_id JOIN execution_receipts r ON r.execution_id=e.id WHERE t.run_id=?').get(runId)))
        .toMatchObject({
          status: 'succeeded', currentExecutionId: null, lifecycleStatus: 'stopped',
          logical_result: expect.stringContaining('execution_receipt_ref'),
          adoptedAt: expect.any(Number), spoolDeletedAt: expect.any(Number),
        });
      const storageSizes = store.read((db) => db.prepare(`SELECT length(CAST(t.logical_result AS BLOB)) AS referenceBytes,
        length(CAST(json_extract(r.payload,'$.result.content') AS BLOB)) AS receiptResultBytes,
        json_type(r.payload,'$.result.content') AS receiptContentStorageType FROM tool_calls t
        JOIN execution_receipts r ON r.execution_id=t.selected_execution_id WHERE t.run_id=?`).get(runId)) as {
          referenceBytes: number; receiptResultBytes: number; receiptContentStorageType: string;
        };
      expect(storageSizes.referenceBytes).toBeLessThan(128);
      expect(storageSizes.referenceBytes).toBeLessThan(storageSizes.receiptResultBytes);
      expect(storageSizes.receiptContentStorageType).toBe('object');
      expect(storageSizes.receiptResultBytes).toBeLessThan(Buffer.byteLength(fileContent) / 2);
    }, 45_000,
  );

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'runs a model List Tool through AgentLoop, Worker, Supervisor, Engine, and Receipt adoption', async () => {
      const workspace = join(dataDir, 'native-list-workspace');
      await mkdir(workspace, { recursive: true });
      const fileContent = 'AgentLoop native Read integration\n';
      await writeFile(join(workspace, 'hello.txt'), fileContent, { mode: 0o400 });
      store.transaction((db) => {
        const run = db.prepare('SELECT permission_profile_id AS profileId,input_snapshot FROM runs WHERE id=?').get(runId) as {
          profileId: string; input_snapshot: string;
        };
        const snapshot = parseRunInputSnapshot(run.input_snapshot);
        snapshot.permissionProfile = { tools: { list: true } };
        db.prepare('UPDATE bots SET workspace_path=? WHERE id=?').run(workspace, 'bot-loop');
        db.prepare('UPDATE permission_profiles SET profile=? WHERE id=?').run(JSON.stringify({ tools: { list: true } }), run.profileId);
        db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serializeRunInputSnapshot(snapshot), runId);
      });
      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000, receiptSpoolDirectory: join(dataDir, 'execution', 'receipts') });
      const executor = new NativeReadExecutor(store, dataDir, workerPool, runtimeWrites);
      let ordinal = 0;
      const adapter = scriptedAdapter('native-list-e2e', async function* () {
        if (ordinal++ === 0) yield { type: 'tool', id: 'real-read-1', name: 'list', arguments: { path: '.' } };
        else yield { type: 'text', text: 'I listed the workspace.' };
        yield { type: 'usage', usage: fixtureUsage };
        yield { type: 'complete' };
      });
      const listTool = {
        name: 'list',
        description: 'List files and directories directly inside a directory in the Bot workspace.',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
      };

      expect(await service(adapter, {}, executor, 'sandboxed_read', listTool).run(runId))
        .toMatchObject({ runId, status: 'completed', finalContent: 'I listed the workspace.' });
      expect(store.read((db) => db.prepare('SELECT t.status,t.logical_result,t.current_execution_id AS currentExecutionId, e.lifecycle_status AS lifecycleStatus,r.adopted_at AS adoptedAt,r.spool_deleted_at AS spoolDeletedAt FROM tool_calls t JOIN execution_instances e ON e.id=t.selected_execution_id JOIN execution_receipts r ON r.execution_id=e.id WHERE t.run_id=?').get(runId)))
        .toMatchObject({
          status: 'succeeded', currentExecutionId: null, lifecycleStatus: 'stopped',
          logical_result: JSON.stringify({ entries: [{ bytes: Buffer.byteLength(fileContent), kind: 'file', name: 'hello.txt' }] }),
          adoptedAt: expect.any(Number), spoolDeletedAt: expect.any(Number),
        });
    }, 45_000,
  );

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'runs a model Glob Tool through AgentLoop, Worker, Supervisor, Engine, and Receipt adoption', async () => {
      const workspace = join(dataDir, 'native-glob-workspace');
      await mkdir(workspace, { recursive: true });
      const fileContent = 'AgentLoop native Read integration\n';
      await writeFile(join(workspace, 'hello.txt'), fileContent, { mode: 0o400 });
      store.transaction((db) => {
        const run = db.prepare('SELECT permission_profile_id AS profileId,input_snapshot FROM runs WHERE id=?').get(runId) as {
          profileId: string; input_snapshot: string;
        };
        const snapshot = parseRunInputSnapshot(run.input_snapshot);
        snapshot.permissionProfile = { tools: { glob: true } };
        db.prepare('UPDATE bots SET workspace_path=? WHERE id=?').run(workspace, 'bot-loop');
        db.prepare('UPDATE permission_profiles SET profile=? WHERE id=?').run(JSON.stringify({ tools: { glob: true } }), run.profileId);
        db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serializeRunInputSnapshot(snapshot), runId);
      });
      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000, receiptSpoolDirectory: join(dataDir, 'execution', 'receipts') });
      const executor = new NativeReadExecutor(store, dataDir, workerPool, runtimeWrites);
      let ordinal = 0;
      const adapter = scriptedAdapter('native-glob-e2e', async function* () {
        if (ordinal++ === 0) yield { type: 'tool', id: 'real-read-1', name: 'glob', arguments: { pattern: '**/*.txt' } };
        else yield { type: 'text', text: 'I found matching files.' };
        yield { type: 'usage', usage: fixtureUsage };
        yield { type: 'complete' };
      });
      const globTool = {
        name: 'glob',
        description: 'Find files and directories by glob pattern inside the Bot workspace.',
        parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'], additionalProperties: false },
      };

      expect(await service(adapter, {}, executor, 'sandboxed_read', globTool).run(runId))
        .toMatchObject({ runId, status: 'completed', finalContent: 'I found matching files.' });
      expect(store.read((db) => db.prepare('SELECT t.status,t.logical_result,t.current_execution_id AS currentExecutionId, e.lifecycle_status AS lifecycleStatus,r.adopted_at AS adoptedAt,r.spool_deleted_at AS spoolDeletedAt FROM tool_calls t JOIN execution_instances e ON e.id=t.selected_execution_id JOIN execution_receipts r ON r.execution_id=e.id WHERE t.run_id=?').get(runId)))
        .toMatchObject({
          status: 'succeeded', currentExecutionId: null, lifecycleStatus: 'stopped',
          logical_result: JSON.stringify({ matches: ['hello.txt'] }),
          adoptedAt: expect.any(Number), spoolDeletedAt: expect.any(Number),
        });
    }, 45_000,
  );

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'runs a model Grep Tool through AgentLoop, Worker, Supervisor, Engine, and Receipt adoption', async () => {
      const workspace = join(dataDir, 'native-grep-workspace');
      await mkdir(workspace, { recursive: true });
      const fileContent = 'AgentLoop native Read integration\n';
      await writeFile(join(workspace, 'hello.txt'), fileContent, { mode: 0o400 });
      store.transaction((db) => {
        const run = db.prepare('SELECT permission_profile_id AS profileId,input_snapshot FROM runs WHERE id=?').get(runId) as {
          profileId: string; input_snapshot: string;
        };
        const snapshot = parseRunInputSnapshot(run.input_snapshot);
        snapshot.permissionProfile = { tools: { grep: true } };
        db.prepare('UPDATE bots SET workspace_path=? WHERE id=?').run(workspace, 'bot-loop');
        db.prepare('UPDATE permission_profiles SET profile=? WHERE id=?').run(JSON.stringify({ tools: { grep: true } }), run.profileId);
        db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serializeRunInputSnapshot(snapshot), runId);
      });
      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000, receiptSpoolDirectory: join(dataDir, 'execution', 'receipts') });
      const executor = new NativeReadExecutor(store, dataDir, workerPool, runtimeWrites);
      let ordinal = 0;
      const adapter = scriptedAdapter('native-grep-e2e', async function* () {
        if (ordinal++ === 0) yield { type: 'tool', id: 'real-read-1', name: 'grep', arguments: { pattern: 'AgentLoop' } };
        else yield { type: 'text', text: 'I found a matching line.' };
        yield { type: 'usage', usage: fixtureUsage };
        yield { type: 'complete' };
      });
      const grepTool = {
        name: 'grep',
        description: 'Search workspace text files with a regular expression.',
        parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'], additionalProperties: false },
      };

      expect(await service(adapter, {}, executor, 'sandboxed_read', grepTool).run(runId))
        .toMatchObject({ runId, status: 'completed', finalContent: 'I found a matching line.' });
      expect(store.read((db) => db.prepare('SELECT t.status,t.logical_result,t.current_execution_id AS currentExecutionId, e.lifecycle_status AS lifecycleStatus,r.adopted_at AS adoptedAt,r.spool_deleted_at AS spoolDeletedAt FROM tool_calls t JOIN execution_instances e ON e.id=t.selected_execution_id JOIN execution_receipts r ON r.execution_id=e.id WHERE t.run_id=?').get(runId)))
        .toMatchObject({
          status: 'succeeded', currentExecutionId: null, lifecycleStatus: 'stopped',
          logical_result: JSON.stringify({ matches: [{ line: 1, path: 'hello.txt', text: 'AgentLoop native Read integration' }] }),
          adoptedAt: expect.any(Number), spoolDeletedAt: expect.any(Number),
        });
    }, 45_000,
  );

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'runs a model Bash Tool through AgentLoop, Worker, Supervisor, Engine, and Receipt adoption', async () => {
      const workspace = join(dataDir, 'native-bash-workspace');
      await mkdir(workspace, { recursive: true });
      const fileContent = 'AgentLoop native Read integration\n';
      await writeFile(join(workspace, 'hello.txt'), fileContent, { mode: 0o400 });
      store.transaction((db) => {
        const run = db.prepare('SELECT permission_profile_id AS profileId,input_snapshot FROM runs WHERE id=?').get(runId) as {
          profileId: string; input_snapshot: string;
        };
        const snapshot = parseRunInputSnapshot(run.input_snapshot);
        snapshot.permissionProfile = { tools: { bash: true, bash_process: true } };
        db.prepare('UPDATE bots SET workspace_path=? WHERE id=?').run(workspace, 'bot-loop');
        db.prepare('UPDATE permission_profiles SET profile=? WHERE id=?').run(JSON.stringify({ tools: { bash: true, bash_process: true } }), run.profileId);
        db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serializeRunInputSnapshot(snapshot), runId);
      });
      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000, receiptSpoolDirectory: join(dataDir, 'execution', 'receipts') });
      const executor = new NativeReadExecutor(store, dataDir, workerPool, runtimeWrites);
      let ordinal = 0;
      const adapter = scriptedAdapter('native-bash-e2e', async function* () {
        if (ordinal++ === 0) yield { type: 'tool', id: 'real-read-1', name: 'bash', arguments: { mode: 'process', command: '[[ -f hello.txt && -s hello.txt ]] && echo file; [[ -d . ]] && echo workspace; f(){ echo "$1"; }; f ok; cat < hello.txt | tr a-z A-Z | wc -w' } };
        else yield { type: 'text', text: 'Bash completed.' };
        yield { type: 'usage', usage: fixtureUsage };
        yield { type: 'complete' };
      });
      const bashTool = resolveToolCapabilities({ tools: { mode: 'sandboxed_read' } }).tools.find((tool) => tool.name === 'bash')!;

      expect(await service(adapter, {}, executor, 'sandboxed_read', bashTool).run(runId))
        .toMatchObject({ runId, status: 'completed', finalContent: 'Bash completed.' });
      expect(store.read((db) => db.prepare('SELECT t.status,t.logical_result,t.current_execution_id AS currentExecutionId, e.lifecycle_status AS lifecycleStatus,r.adopted_at AS adoptedAt,r.spool_deleted_at AS spoolDeletedAt FROM tool_calls t JOIN execution_instances e ON e.id=t.selected_execution_id JOIN execution_receipts r ON r.execution_id=e.id WHERE t.run_id=?').get(runId)))
        .toMatchObject({
          status: 'succeeded', currentExecutionId: null, lifecycleStatus: 'stopped',
          logical_result: JSON.stringify({ exitCode: 0, stderr: '', stdout: 'file\nworkspace\nok\n4\n' }),
          adoptedAt: expect.any(Number), spoolDeletedAt: expect.any(Number),
        });
    }, 45_000,
  );

  it('denies tools by default and fails closed when the denied-call budget is exhausted', async () => {
    store.transaction((db) => {
      const row = db.prepare('SELECT input_snapshot FROM runs WHERE id=?').get(runId) as { input_snapshot: string };
      const snapshot = parseRunInputSnapshot(row.input_snapshot);
      snapshot.permissionProfile = {};
      db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serializeRunInputSnapshot(snapshot), runId);
    });
    const loop = service(twoTurnToolProvider(), { denied: 1 });
    expect(await loop.run(runId)).toMatchObject({ runId, status: 'failed' });
    expect(store.read((db) => db.prepare('SELECT status,logical_result FROM tool_calls WHERE run_id=?').get(runId)))
      .toMatchObject({ status: 'denied' });
    expect(store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status)).toBe('failed');
  });

  it('does not dispatch a Provider request when a Run is already past its deadline', async () => {
    store.transaction((db) => db.prepare('UPDATE runs SET deadline_at=? WHERE id=?').run(Date.now() - 1, runId));
    let dispatches = 0;
    const adapter = scriptedAdapter('expired-deadline', async function* () {
      dispatches += 1;
      yield { type: 'text', text: 'must not be requested' };
      yield { type: 'complete' };
    });

    expect(await service(adapter).run(runId)).toMatchObject({ runId, status: 'aborted' });
    expect(dispatches).toBe(0);
    expect(store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status)).toBe('aborted');
    expect(store.read((db) => db.prepare("SELECT json_extract(cancellation_intent, '$.reason') AS reason FROM runs WHERE id=?").get(runId)?.reason))
      .toBe('run_deadline_exceeded');
  });

  it('fails closed on unsupported, foreign, or unknown durable Checkpoints', async () => {
    const gate = new RecoveryGate(store);
    const invalidCheckpoints = [
      { version: 2, runId, step: 0, phase: 'build_context', updatedAt: Date.now() },
      { version: 1, runId: 'another-run', step: 0, phase: 'build_context', updatedAt: Date.now() },
      { version: 1, runId, step: 0, phase: 'future_phase', updatedAt: Date.now() },
    ];
    for (const checkpoint of invalidCheckpoints) {
      store.transaction((db) => db.prepare('UPDATE runs SET checkpoint=? WHERE id=?').run(JSON.stringify(checkpoint), runId));
      expect(await gate.reconcile(runId)).toEqual({ kind: 'safe_failure', runId, reason: 'invalid_checkpoint' });
    }

    let dispatches = 0;
    const adapter = scriptedAdapter('invalid-checkpoint', async function* () {
      dispatches += 1;
      yield { type: 'complete' };
    });
    expect(await service(adapter).recoverOwnedRuns()).toMatchObject([{ runId, status: 'failed' }]);
    expect(dispatches).toBe(0);
  });

  it('only resumes tool checkpoints that match the committed Provider response and staged result protocol', async () => {
    const adapter = scriptedAdapter('tool-recovery-facts', async function* () {
      yield { type: 'tool', id: 'durable-echo', name: 'mock.echo', arguments: { input: 'durable input' } };
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    const adapters = new ModelAdapterRegistry(); adapters.register(adapter, 'mock');
    const invocation = new ModelInvocationService(store, adapter, undefined, [descriptor], Date.now, 0, 60_000, new ModelRoutingCatalog(store), adapters, undefined, undefined, runtimeWrites);
    await invocation.invoke(runId);
    const toolId = String(store.read((db) => db.prepare('SELECT id FROM tool_calls WHERE run_id=?').get(runId)?.id));
    const invocationId = String(store.read((db) => db.prepare('SELECT invocation_id FROM tool_calls WHERE id=?').get(toolId)?.invocation_id));
    const checkpoint = (phase: string) => JSON.stringify({
      version: 1, runId, invocationId, step: 1, phase, pendingToolCallId: toolId, updatedAt: Date.now(),
    });
    store.transaction((db) => {
      db.prepare("UPDATE tool_calls SET status='executing',idempotency_class='read_only' WHERE id=?").run(toolId);
      db.prepare('UPDATE runs SET checkpoint=? WHERE id=?').run(checkpoint('execute_tool'), runId);
    });
    const gate = new RecoveryGate(store);
    expect(await gate.reconcile(runId)).toEqual({ kind: 'resume', runId });

    store.transaction((db) => db.prepare("UPDATE runs SET checkpoint=json_set(checkpoint,'$.invocationId','missing-invocation') WHERE id=?").run(runId));
    expect(await gate.reconcile(runId)).toEqual({ kind: 'safe_failure', runId, reason: 'invalid_checkpoint' });
    store.transaction((db) => db.prepare('UPDATE runs SET checkpoint=? WHERE id=?').run(checkpoint('execute_tool'), runId));
    store.transaction((db) => db.prepare("UPDATE tool_calls SET tool_name='mock.forged' WHERE id=?").run(toolId));
    expect(await gate.reconcile(runId)).toEqual({ kind: 'safe_failure', runId, reason: 'invalid_checkpoint' });

    store.transaction((db) => {
      const current = Date.now();
      const requestId = 'request-engine-uncertain';
      const workerIdentity = 'worker-engine-uncertain';
      const resourceGroupKey = 'resource-engine-uncertain';
      const requestDigest = String(db.prepare('SELECT request_digest FROM tool_calls WHERE id=?').get(toolId)?.request_digest);
      const launchAuthorization = {
        version: 1, executionId: 'engine-uncertain', requestId, workerIdentity,
        requestDigest, permissionDigest: 'b'.repeat(64), sandboxProfileDigest: 'c'.repeat(64),
        latestStartAt: current + 30_000, executionDeadlineAt: current + 60_000, status: 'consumed',
        issuedAt: current - 2, consumedAt: current - 1,
      };
      db.prepare(`INSERT INTO execution_instances(id,bot_id,tool_call_id,request_id,purpose,attempt_ordinal,permission_profile_id,
        effective_profile,effective_profile_digest,anchor_identity,anchor_key,launch_status,launch_authorization,lifecycle_status,
        start_status,process_status,outcome,effect_status,content_trust,provenance,registered_at)
        SELECT 'engine-uncertain',t.bot_id,t.id,?,'tool_attempt',1,r.permission_profile_id,'{}',? ,? ,?,'consumed',?,'unknown',
          'unknown','unknown','unknown','unknown','unknown','[]',? FROM tool_calls t JOIN runs r ON r.id=t.run_id WHERE t.id=?`)
        .run(requestId, 'd'.repeat(64), JSON.stringify({ deploymentId: 'fixture', executionId: 'engine-uncertain', backend: 'fixture',
          hostBootId: 'boot', resourceGroupKey, workerIdentity }), resourceGroupKey, JSON.stringify(launchAuthorization), current, toolId);
      db.prepare("UPDATE tool_calls SET tool_name='mock.echo',current_execution_id='engine-uncertain' WHERE id=?").run(toolId);
    });
    expect(await service(adapter).recoverOwnedRuns()).toEqual([{ runId, status: 'manual_review' }]);
    expect(store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status)).toBe('manual_review');
    expect(store.read((db) => db.prepare('SELECT active_run_id FROM bots WHERE id=?').get('bot-loop')?.active_run_id)).toBe(runId);
    expect(runtime.getAvailability('bot-loop')).toBe('blocked');
    expect(store.read((db) => db.prepare('SELECT status,reason_code,execution_id FROM recovery_reviews WHERE run_id=?').get(runId)))
      .toEqual({ status: 'open', reason_code: 'execution_outcome_unresolved', execution_id: 'engine-uncertain' });
  });

  it('fails closed when a response has no final text or tool call', async () => {
    const adapter = scriptedAdapter('empty-fixture', async function* () { yield { type: 'complete' }; });
    expect(await service(adapter).run(runId)).toMatchObject({ runId, status: 'failed' });
    expect(store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status)).toBe('failed');
  });

  it('caps Heartbeat model calls at eight and denies proposed tools even when the Bot normally allows them', async () => {
    runtime.settleRun({ runId, target: 'failed' });
    runtime.updateHeartbeat('admin', 'bot-loop', 0, { enabled: true, intervalMs: 1_000 });
    const now = Date.now();
    store.transaction((db) => db.prepare("UPDATE jobs SET next_run_at=? WHERE bot_id='bot-loop' AND job_type='heartbeat'").run(now));
    const job = store.read((db) => db.prepare("SELECT id,revision,next_run_at FROM jobs WHERE bot_id='bot-loop' AND job_type='heartbeat'").get()) as {
      id: string; revision: number; next_run_at: number;
    };
    const admitted = runtime.admitScheduledOccurrence({
      jobId: job.id, jobRevision: job.revision, expectedNextRunAt: job.next_run_at,
      scheduledOccurrence: now, nextRunAt: now + 1_000, heartbeatInstruction: 'Check status.', now,
    });
    expect(admitted.admitted).toBe(true);
    runId = runtime.claimNext('bot-loop')!.runId;

    let ordinal = 0;
    const adapter = scriptedAdapter('heartbeat-call-limit', async function* () {
      yield { type: 'tool', id: `heartbeat-tool-${ordinal++}`, name: 'mock.echo', arguments: { input: 'must be denied' } };
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    const loop = service(adapter, { models: 32, tools: 64, denied: 100 });
    expect(await loop.run(runId)).toMatchObject({ runId, status: 'failed' });
    expect(ordinal).toBe(8);
    expect(store.read((db) => db.prepare('SELECT model_call_count,tool_call_count FROM runs WHERE id=?').get(runId)))
      .toEqual({ model_call_count: 8, tool_call_count: 8 });
    expect(store.read((db) => db.prepare("SELECT COUNT(*) AS count FROM tool_calls WHERE run_id=? AND status='denied'").get(runId)?.count)).toBe(8);
    expect(store.read((db) => db.prepare("SELECT COUNT(*) AS count FROM tool_calls WHERE run_id=? AND status='succeeded'").get(runId)?.count)).toBe(0);
  });

  it('processes no more than sixteen Heartbeat tool calls and marks excess proposals unstarted', async () => {
    runtime.settleRun({ runId, target: 'failed' });
    runtime.updateHeartbeat('admin', 'bot-loop', 0, { enabled: true, intervalMs: 1_000 });
    const now = Date.now();
    store.transaction((db) => db.prepare("UPDATE jobs SET next_run_at=? WHERE bot_id='bot-loop' AND job_type='heartbeat'").run(now));
    const job = store.read((db) => db.prepare("SELECT id,revision,next_run_at FROM jobs WHERE bot_id='bot-loop' AND job_type='heartbeat'").get()) as {
      id: string; revision: number; next_run_at: number;
    };
    const admitted = runtime.admitScheduledOccurrence({
      jobId: job.id, jobRevision: job.revision, expectedNextRunAt: job.next_run_at,
      scheduledOccurrence: now, nextRunAt: now + 1_000, heartbeatInstruction: 'Check status.', now,
    });
    expect(admitted.admitted).toBe(true);
    runId = runtime.claimNext('bot-loop')!.runId;

    const adapter = scriptedAdapter('heartbeat-tool-limit', async function* () {
      for (let index = 0; index < 17; index++) {
        yield { type: 'tool', id: `heartbeat-tool-${index}`, name: 'mock.echo', arguments: { input: 'must be denied' } };
      }
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    const loop = service(adapter, { models: 32, tools: 64, denied: 100 });
    expect(await loop.run(runId)).toMatchObject({ runId, status: 'failed' });
    expect(store.read((db) => db.prepare('SELECT model_call_count,tool_call_count FROM runs WHERE id=?').get(runId)))
      .toEqual({ model_call_count: 1, tool_call_count: 17 });
    expect(store.read((db) => db.prepare("SELECT status,COUNT(*) AS count FROM tool_calls WHERE run_id=? GROUP BY status ORDER BY status").all(runId)))
      .toEqual([{ status: 'denied', count: 16 }, { status: 'not_started', count: 1 }]);
    expect(store.read((db) => db.prepare("SELECT COUNT(*) AS count FROM tool_calls WHERE run_id=? AND status='succeeded'").get(runId)?.count)).toBe(0);
  });

  it('persists cancellation intent and waits for in-flight work during shutdown', async () => {
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => { started = resolve; });
    const adapter = scriptedAdapter('blocking-fixture', async function* (_request, signal) {
      started();
      await new Promise<void>((_resolve, reject) => {
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const loop = service(adapter);
    const running = loop.run(runId);
    await requestStarted;
    await loop.shutdown('test_shutdown');
    expect(await running).toMatchObject({ runId, status: 'aborted' });
    expect(store.read((db) => db.prepare('SELECT status,cancellation_intent FROM runs WHERE id=?').get(runId)))
      .toMatchObject({ status: 'aborted' });
    expect(store.read((db) => db.prepare('SELECT status,transport_status FROM model_invocations WHERE run_id=?').get(runId)))
      .toEqual({ status: 'unknown', transport_status: 'unknown' });
  });

  it('leaves Ask decisions durably waiting and can cancel the wait without a live loop', async () => {
    store.transaction((db) => {
      const raw = String(db.prepare('SELECT input_snapshot FROM runs WHERE id=?').get(runId)?.input_snapshot);
      const snapshot = JSON.parse(raw);
      snapshot.permissionProfile = { askTools: ['mock.echo'] };
      db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serializeRunInputSnapshot(snapshot), runId);
    });
    const loop = service(twoTurnToolProvider());
    expect(await loop.run(runId)).toMatchObject({ runId, status: 'awaiting_approval' });
    expect(store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status)).toBe('awaiting_approval');
    expect(store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE run_id=?').get(runId)?.status)).toBe('awaiting_approval');
    await loop.cancel(runId, 'cancel_approval_wait');
    expect(store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status)).toBe('aborted');
    expect(store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE run_id=?').get(runId)?.status)).toBe('cancelled');
  });

  it('recovers a pending Ask decision after Agent Loop restart without redispatching the model', async () => {
    store.transaction((db) => {
      const raw = String(db.prepare('SELECT input_snapshot FROM runs WHERE id=?').get(runId)?.input_snapshot);
      const snapshot = JSON.parse(raw);
      snapshot.permissionProfile = { askTools: ['mock.echo'] };
      db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serializeRunInputSnapshot(snapshot), runId);
    });
    let providerCalls = 0;
    const adapter = scriptedAdapter('approval-recovery', async function* () {
      providerCalls += 1;
      yield { type: 'tool', id: 'approval-recovery-call', name: 'mock.echo', arguments: { input: 'wait for approval' } };
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    const beforeRestart = service(adapter);
    expect(await beforeRestart.run(runId)).toMatchObject({ runId, status: 'awaiting_approval' });
    expect(providerCalls).toBe(1);
    await beforeRestart.shutdown('simulated_agent_loop_restart');

    const afterRestart = service(adapter);
    expect(await afterRestart.recoverOwnedRuns()).toEqual([{ runId, status: 'awaiting_approval' }]);
    expect(providerCalls).toBe(1);
    expect(store.read((db) => db.prepare('SELECT status,active_run_id FROM runs JOIN bots ON bots.id=runs.bot_id WHERE runs.id=?').get(runId)))
      .toEqual({ status: 'awaiting_approval', active_run_id: runId });
    expect(store.read((db) => db.prepare('SELECT status FROM approvals WHERE run_id=?').get(runId)?.status)).toBe('pending');
    expect(store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE run_id=?').get(runId)?.status)).toBe('awaiting_approval');
    await afterRestart.shutdown('test_cleanup');
  });

  it('resumes a persisted recovering Run after Recovery Gate confirms its Checkpoint', async () => {
    store.transaction((db) => db.prepare("UPDATE runs SET status='recovering' WHERE id=? AND status='running'").run(runId));
    let providerCalls = 0;
    const adapter = scriptedAdapter('recovering-run-restart', async function* () {
      providerCalls += 1;
      yield { type: 'text', text: 'recovered from the persisted state' };
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    const loop = service(adapter);
    expect(await loop.recoverOwnedRuns()).toMatchObject([
      { runId, status: 'completed', finalContent: 'recovered from the persisted state' },
    ]);
    expect(providerCalls).toBe(1);
    expect(store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status)).toBe('completed');
    expect(store.read((db) => db.prepare("SELECT COUNT(*) AS count FROM events WHERE run_id=? AND type='run.recovery_resumed'").get(runId)?.count)).toBe(1);
  });

  it('allows cancellation while the owned Run is durably recovering', async () => {
    const gate = new RecoveryGate(store);
    expect(await gate.beginRecovery(runId)).toBe(true);
    expect(store.read((db) => db.prepare('SELECT status,active_run_id FROM runs JOIN bots ON bots.id=runs.bot_id WHERE runs.id=?').get(runId)))
      .toEqual({ status: 'recovering', active_run_id: runId });
    runtime.requestCancellation(runId, 'cancel_during_recovery');
    expect(store.read((db) => db.prepare("SELECT status,json_extract(cancellation_intent,'$.reason') AS reason FROM runs WHERE id=?").get(runId)))
      .toEqual({ status: 'cancelling', reason: 'cancel_during_recovery' });
  });

  it('retries a capacity-blocked owned Run after its reservation becomes available', async () => {
    const adapter = scriptedAdapter('capacity-retry', async function* () {
      yield { type: 'text', text: 'resumed after capacity returned' };
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    const loop = service(adapter);
    storageAvailable = false;
    expect(await loop.run(runId)).toMatchObject({ runId, status: 'capacity_blocked' });
    expect(loop.capacityBlockedRunCount).toBe(1);
    expect(await loop.retryCapacityBlockedRuns()).toEqual([]);
    expect(loop.capacityBlockedRunCount).toBe(1);
    expect(store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status)).toBe('running');
    storageAvailable = true;
    expect(await loop.retryCapacityBlockedRuns()).toMatchObject([
      { runId, status: 'completed', finalContent: 'resumed after capacity returned' },
    ]);
    expect(loop.capacityBlockedRunCount).toBe(0);
  });

  it('recovers a prepared invocation as not dispatched, then resumes the same Run', async () => {
    const now = Date.now();
    store.transaction((db) => {
      db.prepare("INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,created_at) VALUES ('prepared-crash',?,1,'fixture','fixture/model','prepared','not_dispatched','not_reported','digest','{}',?)").run(runId, now);
      db.prepare("INSERT INTO budget_reservations(id,invocation_id,reserved_micros,currency,status,created_at) VALUES ('prepared-reservation','prepared-crash',0,'USD','reserved',?)").run(now);
    });
    const adapter = scriptedAdapter('recovery-fixture', async function* () {
      yield { type: 'text', text: 'resumed safely' };
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    const loop = service(adapter);
    expect(await loop.recoverOwnedRuns()).toMatchObject([{ runId, status: 'completed', finalContent: 'resumed safely' }]);
    expect(store.read((db) => db.prepare('SELECT status,transport_status FROM model_invocations WHERE id=?').get('prepared-crash')))
      .toEqual({ status: 'failed', transport_status: 'not_dispatched' });
    expect(store.read((db) => db.prepare('SELECT status FROM budget_reservations WHERE invocation_id=?').get('prepared-crash')?.status)).toBe('settled');
  });

  it('does not redispatch a provider call whose outcome became unknown across a restart', async () => {
    const now = Date.now();
    store.transaction((db) => {
      db.prepare("INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,created_at,dispatched_at) VALUES ('dispatched-crash',?,1,'fixture','fixture/model','invoking','dispatched','not_reported','digest','{}',?,?)").run(runId, now, now);
      db.prepare("INSERT INTO budget_reservations(id,invocation_id,reserved_micros,currency,status,created_at) VALUES ('dispatched-reservation','dispatched-crash',0,'USD','reserved',?)").run(now);
    });
    let dispatches = 0;
    const adapter = scriptedAdapter('unknown-recovery-fixture', async function* () {
      dispatches += 1;
      yield { type: 'complete' };
    });
    const loop = service(adapter);
    expect(await loop.recoverOwnedRuns()).toMatchObject([{ runId, status: 'failed' }]);
    expect(dispatches).toBe(0);
    expect(store.read((db) => db.prepare('SELECT status,transport_status FROM model_invocations WHERE id=?').get('dispatched-crash')))
      .toEqual({ status: 'unknown', transport_status: 'unknown' });
    expect(store.read((db) => db.prepare('SELECT status FROM budget_reservations WHERE invocation_id=?').get('dispatched-crash')?.status)).toBe('unknown');
  });

  it('lets a persisted Cancellation Intent override retry and safely aborts an unknown Provider outcome', async () => {
    const now = Date.now();
    store.transaction((db) => {
      db.prepare("INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,created_at,dispatched_at) VALUES ('cancelled-dispatch',?,1,'fixture','fixture/model','invoking','dispatched','not_reported','digest','{}',?,?)")
        .run(runId, now, now);
      db.prepare("INSERT INTO budget_reservations(id,invocation_id,reserved_micros,currency,status,created_at) VALUES ('cancelled-reservation','cancelled-dispatch',0,'USD','reserved',?)")
        .run(now);
    });
    runtime.requestCancellation(runId, 'restart_cancel');
    let dispatches = 0;
    const adapter = scriptedAdapter('cancelled-recovery', async function* () {
      dispatches += 1;
      yield { type: 'complete' };
    });

    expect(await service(adapter).recoverOwnedRuns()).toMatchObject([{ runId, status: 'aborted' }]);
    expect(dispatches).toBe(0);
    expect(store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status)).toBe('aborted');
    expect(store.read((db) => db.prepare('SELECT status FROM model_invocations WHERE id=?').get('cancelled-dispatch')?.status)).toBe('unknown');
    expect(store.read((db) => db.prepare('SELECT status FROM budget_reservations WHERE invocation_id=?').get('cancelled-dispatch')?.status)).toBe('unknown');
  });


  it('replays the full function-call and function-output protocol to OpenAI on the next model turn', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let turn = 0;
    const adapter = new OpenAIResponsesAdapter(
      'fixture-key',
      new FetchHttpSseTransport(async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        const events = turn++ === 0
          ? [
              { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'openai-echo', name: 'mock.echo', arguments: '{"input":"from openai"}' } },
              { type: 'response.completed', response: { usage: { input_tokens: 4, output_tokens: 2 } } },
            ]
          : [
              { type: 'response.output_text.delta', delta: 'OpenAI final' },
              { type: 'response.completed', response: { usage: { input_tokens: 6, output_tokens: 2 } } },
            ];
        const body = events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('');
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }),
    );
    const adapters = new ModelAdapterRegistry(); adapters.register(adapter, 'mock');
    const invocation = new ModelInvocationService(store, adapter, undefined, [descriptor], Date.now, 100_000, 60_000, new ModelRoutingCatalog(store), adapters, undefined, undefined, runtimeWrites);
    const loop = new AgentLoop(store, runtime, invocation, createMockTools(), runtimeWrites);
    const loopResult = await loop.run(runId);
    expect(loopResult).toMatchObject({ runId, status: 'completed', finalContent: 'OpenAI final' });
    const secondInput = bodies[1]?.input as Array<Record<string, unknown>>;
    expect(secondInput.some((item) => item.type === 'function_call' && item.call_id === 'openai-echo')).toBe(true);
    expect(secondInput.some((item) => item.type === 'function_call_output' && item.call_id === 'openai-echo')).toBe(true);
  });


  it('denies an approval request when its persisted approval deadline expires', async () => {
    store.transaction((db) => {
      const raw = String(db.prepare('SELECT input_snapshot FROM runs WHERE id=?').get(runId)?.input_snapshot);
      const snapshot = JSON.parse(raw);
      snapshot.permissionProfile = { askTools: ['mock.echo'] };
      db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serializeRunInputSnapshot(snapshot), runId);
    });
    const adapter = twoTurnToolProvider();
    const adapters = new ModelAdapterRegistry(); adapters.register(adapter, 'mock');
    const invocation = new ModelInvocationService(store, adapter, undefined, [descriptor], Date.now, 0, 60_000, new ModelRoutingCatalog(store), adapters, undefined, undefined, runtimeWrites);
    const loop = new AgentLoop(store, runtime, invocation, createMockTools(), runtimeWrites, Date.now, 32, 64, 3, 20);
    expect(await loop.run(runId)).toMatchObject({ runId, status: 'awaiting_approval' });
    const deadline = Date.now() + 2_000;
    let status = 'awaiting_approval';
    while (Date.now() < deadline && status !== 'completed') {
      status = String(store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status));
      if (status !== 'completed') await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(status).toBe('completed');
    expect(store.read((db) => db.prepare('SELECT status FROM approvals WHERE run_id=?').get(runId)?.status)).toBe('expired');
    expect(store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE run_id=?').get(runId)?.status)).toBe('denied');
    expect(store.read((db) => db.prepare("SELECT type FROM events WHERE run_id=? AND type='approval.expired'").get(runId)?.type)).toBe('approval.expired');
  });

});

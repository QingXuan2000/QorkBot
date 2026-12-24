import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync, readFileSync } from 'node:fs';
import { homedir, cpus, release, totalmem } from 'node:os';
import { mkdtemp, mkdir, writeFile, rm, stat, copyFile, chmod } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'node:net';
import path from 'node:path';
import pino from 'pino';
import { startGateway } from '../../../src/kernel/gateway.ts';
import { NativeReadExecutor } from '../../../src/modules/execution/native-read-executor.ts';
import { NativeMutationExecutor } from '../../../src/modules/execution/native-mutation-executor.ts';
import { StorageWriteCommandQueue } from '../../../src/modules/store/storage-write-command-queue.ts';
import { WorkerPool } from '../../../src/worker/pool.ts';
import { WorkerProcessClient } from '../../../src/worker/client.ts';
import { GatewayStore } from '../../../src/modules/store/sqlite-store.ts';
import { BotRuntime } from '../../../src/modules/runtime/bot-runtime.ts';
import { AgentLoop } from '../../../src/modules/runtime/agent-loop.ts';
import { ModelRoutingCatalog } from '../../../src/modules/model/routing-catalog.ts';
import { ModelPricingCatalog } from '../../../src/modules/model/pricing-catalog.ts';
import { scriptedAdapter, fixtureUsage } from '../../../tests/helpers/model-adapter.ts';

const dir = path.dirname(fileURLToPath(import.meta.url));
const concurrency = Number(process.env.QORKBOT_S7_CONCURRENCY ?? 4);
const warmup = Number(process.env.QORKBOT_S7_WARMUP ?? 20);
const measured = Number(process.env.QORKBOT_S7_SAMPLES ?? 200);
const statusPollMs = Number(process.env.QORKBOT_S7_STATUS_POLL_MS ?? 50);
const contextResetEvery = Number(process.env.QORKBOT_S7_CONTEXT_RESET_EVERY ?? 0);
const unknownUsageAlertCount = Number(process.env.QORKBOT_S7_UNKNOWN_USAGE_ALERTS ?? 0);
const supportedTools = ['read', 'glob', 'grep', 'write', 'edit', 'bash'];
const TOOLS = (process.env.QORKBOT_S7_TOOLS ?? 'read,glob,grep').split(',').map((name) => name.trim()).filter(Boolean);
if (TOOLS.length === 0 || new Set(TOOLS).size !== TOOLS.length || TOOLS.some((name) => !supportedTools.includes(name))) {
  throw new Error('QORKBOT_S7_TOOLS must contain unique supported tools: ' + supportedTools.join(', '));
}
const mutationTools = TOOLS.some((name) => name === 'write' || name === 'edit');
const toolMode = process.env.QORKBOT_S7_TOOL_MODE ?? (mutationTools ? 'sandboxed_mutation' : 'sandboxed_read');
if (!['sandboxed_read', 'sandboxed_mutation'].includes(toolMode)) throw new Error('QORKBOT_S7_TOOL_MODE is invalid.');
if (mutationTools && toolMode !== 'sandboxed_mutation') throw new Error('Write/Edit soak requires QORKBOT_S7_TOOL_MODE=sandboxed_mutation.');
if (toolMode === 'sandboxed_mutation' && !process.env.QORKBOT_S7_DATA_DIR?.startsWith('/')) {
  throw new Error('Mutation soak requires an absolute ext4 project-quota QORKBOT_S7_DATA_DIR.');
}
const minimumAvailableBytes = Number(process.env.QORKBOT_S7_MIN_AVAILABLE_BYTES ?? 5_368_709_120);
const minimumFreeDiskBytes = Number(process.env.QORKBOT_S7_MIN_FREE_DISK_BYTES ?? minimumAvailableBytes);
if (!Number.isSafeInteger(minimumAvailableBytes) || minimumAvailableBytes < 1
  || !Number.isSafeInteger(minimumFreeDiskBytes) || minimumFreeDiskBytes < 1) throw new Error('Invalid disk reserve.');
if (!Number.isSafeInteger(contextResetEvery) || contextResetEvery < 0) throw new Error('Invalid context reset interval.');
if (!Number.isSafeInteger(unknownUsageAlertCount) || unknownUsageAlertCount < 0 || unknownUsageAlertCount > 100_000) {
  throw new Error('Invalid synthetic unknown-usage alert count.');
}
const externalDataDir = process.env.QORKBOT_S7_DATA_DIR?.startsWith('/') ? path.resolve(process.env.QORKBOT_S7_DATA_DIR) : undefined;
const dataDir = externalDataDir ?? await mkdtemp(path.join(homedir(), '.qorkbot-s7-http-native-'));
const workspaceRoot = path.join(dataDir, 'workspaces');
const outputPath = path.resolve(process.argv[2] ?? path.join(dir,
  'results-wsl-http-full-toolchain-concurrent-' + concurrency + '-' + new Date().toISOString().slice(0, 10) + '.json'));
let gateway;
const originalEngineBinaryPath = process.env.QORKBOT_ENGINE_BINARY_PATH;
let activeTool = "setup";
const phaseDiagnostics = process.env.QORKBOT_S7_PHASE_DIAGNOSTICS === "1";
let collectingDiagnostics = false;
const writerCommandSamples = new Map();
const activeWriterCommands = new Map();
let lastWriterQueueDiagnostics;
const workerRequestSamples = new Map();
const adapterObservations = [];
const workerAcquireSamples = new Map();
function recordTiming(map, key, started) {
  if (!phaseDiagnostics || !collectingDiagnostics) return;
  const values = map.get(key) ?? [];
  values.push(Number(process.hrtime.bigint() - started) / 1e6);
  map.set(key, values);
}
const toolCallStorage = new AsyncLocalStorage();
const commandWallPath = process.env.QORKBOT_S7_CMD_WALL_PATH;
const soakAbort = new AbortController();
const abortSoak = (signal) => {
  if (!soakAbort.signal.aborted) {
    const error = new Error('Soak interrupted by ' + signal + '.');
    error.name = 'AbortError';
    soakAbort.abort(error);
  }
};
const onSigint = () => abortSoak('SIGINT');
const onSigterm = () => abortSoak('SIGTERM');
if (process.env.QORKBOT_S7_SOAK_SECONDS !== undefined) {
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
}
const originalSubmitCommand = StorageWriteCommandQueue.prototype.submitCommand;
StorageWriteCommandQueue.prototype.submitCommand = async function(operation, payload, options) {
  const toolCallId = toolCallStorage.getStore();
  if (!phaseDiagnostics && !(commandWallPath?.startsWith('/') && toolCallId)) {
    return originalSubmitCommand.call(this, operation, payload, options);
  }
  const started = process.hrtime.bigint();
  const key = activeTool + ":" + operation;
  const commandTool = activeTool;
  const commandId = randomUUID();
  activeWriterCommands.set(commandId, { key, startedAt: Date.now() });
  try {
    const pending = originalSubmitCommand.call(this, operation, payload, options);
    lastWriterQueueDiagnostics = this.diagnostics;
    const result = await pending;
    if (commandWallPath?.startsWith('/') && result && typeof result.operationId === 'string') {
      appendFileSync(commandWallPath, JSON.stringify({
        ...(typeof toolCallId === 'string' ? { toolCallId } : {}), tool: commandTool,
        operationId: result.operationId, operation,
        wallMs: Number(process.hrtime.bigint() - started) / 1e6,
      }) + '\n');
    }
    return result;
  }
  finally {
    lastWriterQueueDiagnostics = this.diagnostics;
    activeWriterCommands.delete(commandId);
    recordTiming(writerCommandSamples, key, started);
  }
};
const originalWorkerAcquire = WorkerPool.prototype.acquire;
WorkerPool.prototype.acquire = async function(signal) {
  if (!phaseDiagnostics) return originalWorkerAcquire.call(this, signal);
  const started = process.hrtime.bigint();
  const lease = await originalWorkerAcquire.call(this, signal);
  recordTiming(workerAcquireSamples, activeTool, started);
  return lease;
};
const originalWorkerRequest = WorkerProcessClient.prototype.request;
WorkerProcessClient.prototype.request = async function(message) {
  if (!phaseDiagnostics) return originalWorkerRequest.call(this, message);
  const started = process.hrtime.bigint();
  try { return await originalWorkerRequest.call(this, message); }
  finally { recordTiming(workerRequestSamples, activeTool + ":" + message.type, started); }
};
const agentRunResults = new Map();
const queueDrainGenerations = new Map();
const queueDrainPromises = new Map();
const queueDrainWaiters = new Map();
const originalEnqueueBot = AgentLoop.prototype.enqueueBot;
AgentLoop.prototype.enqueueBot = function(botId) {
  const promise = originalEnqueueBot.call(this, botId);
  if (queueDrainPromises.get(botId) !== promise) {
    const generation = (queueDrainGenerations.get(botId) ?? 0) + 1;
    queueDrainGenerations.set(botId, generation);
    queueDrainPromises.set(botId, promise);
    promise.then(() => {
      const waiters = queueDrainWaiters.get(botId) ?? [];
      queueDrainWaiters.delete(botId);
      for (const waiter of waiters) waiter(generation);
    });
  }
  return promise;
};
const nativeExecutorSamples = new Map();
const nativeExecutorExecute = NativeReadExecutor.prototype.execute;
NativeReadExecutor.prototype.execute = async function(input) {
  return toolCallStorage.run(input.toolCallId, async () => {
    const started = process.hrtime.bigint();
    const result = await nativeExecutorExecute.call(this, input);
    nativeExecutorSamples.set(input.toolCallId, Number(process.hrtime.bigint() - started) / 1e6);
    return result;
  });
};
const nativeMutationExecute = NativeMutationExecutor.prototype.execute;
NativeMutationExecutor.prototype.execute = async function(input) {
  return toolCallStorage.run(input.toolCallId, async () => {
    const started = process.hrtime.bigint();
    const result = await nativeMutationExecute.call(this, input);
    nativeExecutorSamples.set(input.toolCallId, Number(process.hrtime.bigint() - started) / 1e6);
    return result;
  });
};
function waitForQueueDrain(botId, afterGeneration, timeoutMs) {
  const currentGeneration = queueDrainGenerations.get(botId) ?? 0;
  if (currentGeneration > afterGeneration && queueDrainPromises.get(botId)) {
    const promise = queueDrainPromises.get(botId);
    return Promise.race([promise.then(() => currentGeneration), new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for Bot queue drain: ' + botId)), timeoutMs);
      timer.unref();
      promise.finally(() => clearTimeout(timer));
    })]);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const waiters = queueDrainWaiters.get(botId) ?? [];
      queueDrainWaiters.set(botId, waiters.filter((waiter) => waiter !== onDrain));
      reject(new Error('Timed out waiting for Bot queue drain: ' + botId));
    }, timeoutMs);
    timer.unref();
    const onDrain = (generation) => {
      clearTimeout(timer);
      resolve(generation);
    };
    const waiters = queueDrainWaiters.get(botId) ?? [];
    waiters.push(onDrain);
    queueDrainWaiters.set(botId, waiters);
  });
}
function queueExcludedByTool(samples) {
  const timingPath = process.env.QORKBOT_S7_TX_TIMING_PATH;
  if (!commandWallPath?.startsWith('/') || typeof timingPath !== 'string' || !timingPath.startsWith('/')) return undefined;
  const bodies = new Map();
  for (const line of readFileSync(timingPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (typeof row.operationId === 'string' && Number.isFinite(row.ms)) bodies.set(row.operationId, row.ms);
  }
  const queueByCall = new Map();
  for (const line of readFileSync(commandWallPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    const body = bodies.get(row.operationId);
    if (typeof row.toolCallId !== 'string' || !Number.isFinite(body) || !Number.isFinite(row.wallMs)) continue;
    queueByCall.set(row.toolCallId, (queueByCall.get(row.toolCallId) ?? 0) + Math.max(0, row.wallMs - body));
  }
  return Object.fromEntries(TOOLS.map((tool) => {
    const values = samples.filter((sample) => sample.tool === tool).map((sample) =>
      Math.max(0, sample.nativeToolExecutionMs - (queueByCall.get(sample.toolCallId) ?? 0)));
    return [tool, summarize(values)];
  }));
}
function summarizeWriterCommandStages() {
  const timingPath = process.env.QORKBOT_S7_TX_TIMING_PATH;
  if (!commandWallPath?.startsWith('/') || typeof timingPath !== 'string' || !timingPath.startsWith('/')) return undefined;
  const transactionMs = new Map();
  for (const line of readFileSync(timingPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (typeof row.operationId === 'string' && Number.isFinite(row.ms)) transactionMs.set(row.operationId, row.ms);
  }
  const byOperation = new Map();
  const byToolOperation = new Map();
  for (const line of readFileSync(commandWallPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    const txMs = transactionMs.get(row.operationId);
    if (!Number.isFinite(txMs) || !Number.isFinite(row.wallMs) || typeof row.operation !== 'string') continue;
    const timing = { wallMs: row.wallMs, transactionMs: txMs, queuedAndTransportMs: Math.max(0, row.wallMs - txMs) };
    const add = (map, key) => {
      const values = map.get(key) ?? [];
      values.push(timing);
      map.set(key, values);
    };
    add(byOperation, row.operation);
    if (typeof row.tool === 'string') add(byToolOperation, row.tool + ':' + row.operation);
  }
  const summarizeStages = (map) => Object.fromEntries([...map].sort(([left], [right]) => left.localeCompare(right)).map(([key, rows]) => [key, {
    count: rows.length,
    wallMs: summarize(rows.map((row) => row.wallMs)),
    transactionMs: summarize(rows.map((row) => row.transactionMs)),
    queuedAndTransportMs: summarize(rows.map((row) => row.queuedAndTransportMs)),
  }]));
  return { byOperation: summarizeStages(byOperation), byToolOperation: summarizeStages(byToolOperation) };
}
function summarizeCriticalTransactions() {
  const timingPath = process.env.QORKBOT_S7_TX_TIMING_PATH;
  if (typeof timingPath !== 'string' || !timingPath.startsWith('/')) return undefined;
  const byOperation = new Map();
  for (const line of readFileSync(timingPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row.priority !== 'critical' || typeof row.operation !== 'string' || !Number.isFinite(row.ms)) continue;
    const values = byOperation.get(row.operation) ?? [];
    values.push(row.ms);
    byOperation.set(row.operation, values);
  }
  const operations = Object.fromEntries([...byOperation].sort(([left], [right]) => left.localeCompare(right))
    .map(([operation, values]) => [operation, summarize(values)]));
  const values = [...byOperation.values()].flat();
  return values.length ? { overall: summarize(values), byOperation: operations } : undefined;
}
function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}
function summarize(values) {
  return { count: values.length, p50Ms: percentile(values, .5), p95Ms: percentile(values, .95),
    p99Ms: percentile(values, .99), maxMs: Math.max(...values),
    meanMs: values.reduce((sum, value) => sum + value, 0) / values.length };
}
function drainTimingSummary(map) {
  const result = Object.fromEntries([...map].map(([key, values]) => [key, summarize(values)]));
  map.clear();
  return result;
}
function soakPhaseSnapshot() {
  if (!phaseDiagnostics) return undefined;
  return {
    writerCommandMs: drainTimingSummary(writerCommandSamples),
    workerAcquireWaitMs: drainTimingSummary(workerAcquireSamples),
    workerRequestMs: drainTimingSummary(workerRequestSamples),
  };
}
async function fetchWithTransientRetry(url, options, attempts = 5) {
  for (let attempt = 0; ; attempt++) {
    try { return await fetch(url, options); }
    catch (error) {
      const code = error && typeof error === 'object' && 'cause' in error
        ? error.cause && typeof error.cause === 'object' && 'code' in error.cause ? error.cause.code : undefined
        : undefined;
      if (attempt + 1 >= attempts || !['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(String(code))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
    }
  }
}
async function resetBotContext(botId) {
  const request = { method: 'POST', path: '/api/bots/' + encodeURIComponent(botId) + '/reset' };
  const response = await new Promise((resolve, reject) => {
    const socket = createConnection(gateway.adminSocketPath);
    let output = '';
    socket.setTimeout(10_000, () => socket.destroy(new Error('Admin Socket timed out while rotating soak context.')));
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.end(JSON.stringify(request) + '\n'));
    socket.on('data', (chunk) => { output += chunk; });
    socket.once('error', reject);
    socket.once('end', () => {
      try { resolve(JSON.parse(output.trim())); }
      catch { reject(new Error('Admin Socket returned invalid context-reset response.')); }
    });
  });
  if (!response?.ok || response.result?.botId !== botId) {
    throw new Error('Context rotation failed: ' + JSON.stringify(response));
  }
}
async function seed() {
  const keys = new Map();
  await mkdir(workspaceRoot, { recursive: true });
  for (let lane = 0; lane < concurrency; lane++) {
    const ws = path.join(workspaceRoot, 'lane-' + lane);
    await mkdir(ws, { recursive: true });
    for (let i = 0; i < 1000; i++) {
      const bytes = i === 999 ? 65536 : i < 21 ? 32768 : 16384;
      const content = Buffer.alloc(bytes, 0x61);
      for (let offset = 4095; offset < bytes; offset += 4096) content[offset] = 10;
      if (i === 399) Buffer.from('UNIQUE_CRASH_MARKER').copy(content, 0);
      await writeFile(path.join(ws, 'fixture-' + String(i).padStart(4, '0') + '.txt'), content, { mode: 0o400 });
    }
    for (const tool of ['write', 'edit']) {
      if (TOOLS.includes(tool)) await writeFile(path.join(ws, 'mutation-' + tool + '.txt'), 'before\n', { mode: 0o600 });
    }
    await writeFile(path.join(ws, '.ignore'), 'fixture-04*.txt\nfixture-05*.txt\nfixture-06*.txt\nfixture-07*.txt\nfixture-08*.txt\nfixture-09*.txt\n', { mode: 0o400 });
  }
  const store = await GatewayStore.open(dataDir);
  const catalog = new ModelRoutingCatalog(store); store.transaction((db) => catalog.syncConfiguredProviderInTransaction(db, { id: "mock", name: "Mock", protocol: "mock", baseUrl: "mock://local", credentialRef: null, priority: 100, models: [{ upstreamModelId: "default", capabilities: ["text", "streaming", "tool_calling"] }], defaultModelId: "default", isDefault: true, modelsDiscovered: false }));
  // The mock adapter reports token usage. Give its synthetic model a known price so
  // this performance fixture measures tool traffic rather than creating an
  // unknown-cost alert for every invocation.
  const channelModelId = store.read((db) => String(db.prepare("SELECT id FROM channel_models WHERE channel_id='yaml-mock' ORDER BY id LIMIT 1").get()?.id ?? ''));
  if (!channelModelId) throw new Error('S7 mock channel model was not registered.');
  const pricing = new ModelPricingCatalog(store);
  store.transaction((db) => pricing.createRevisionInTransaction(db, {
    channelModelId, currency: 'USD', inputMicrosPerMillion: 1, outputMicrosPerMillion: 1,
  }));
  store.transaction((db) => db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('s7-http-admin','user','Admin','{}','active',?)").run(Date.now()));
  const runtime = new BotRuntime(store, { authorizeAdministrator: (id) => { if (id !== 's7-http-admin') throw new Error('not_admin'); } });
  for (let lane = 0; lane < concurrency; lane++) {
    const botId = 's7-http-bot-' + lane, principalId = 's7-http-client-' + lane;
    const key = 's7-http-' + randomUUID() + '-' + randomUUID();
    store.transaction((db) => {
      db.prepare('INSERT INTO principals(id,type,name,scope,status,created_at) VALUES (?,?,?,?,?,?)')
        .run(principalId, 'user', 'Client ' + lane, JSON.stringify({ roles: ['client'], botIds: [botId] }), 'active', Date.now());
      db.prepare("INSERT INTO api_keys(id,principal_id,key_hash,status) VALUES (?, ?, ?,'active')")
        .run(randomUUID(), principalId, createHash('sha256').update(key).digest('hex'));
    });
    store.transaction((db) => runtime.createBotInTransaction(db, "s7-http-admin", { id: botId, name: botId, workspacePath: path.join(workspaceRoot, "lane-" + lane), model: "default", permissionProfile: { tools: Object.fromEntries(TOOLS.map((tool) => [tool, true])) } }));
    keys.set(botId, key);
  }
  if (unknownUsageAlertCount > 0) {
    store.transaction((db) => {
      const bots = Array.from({ length: concurrency }, (_, lane) => {
        const botId = 's7-http-bot-' + lane;
        const bot = db.prepare('SELECT current_permission_profile_id AS profileId FROM bots WHERE id=?').get(botId);
        if (!bot?.profileId) throw new Error('Missing permission profile for synthetic usage alert Bot.');
        return { botId, profileId: String(bot.profileId) };
      });
      const insertRun = db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,created_at,updated_at)
        VALUES (?,?,?,? ,1,'completed','interactive','{}',?,?)`);
      const insertInvocation = db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,created_at)
        VALUES (?, ?, 1, 'mock', 'default', 'completed', 'succeeded', 'unknown', ?, '{}', ?)`);
      const insertUsage = db.prepare(`INSERT INTO usage(id,invocation_id,input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_write_tokens,reasoning_tokens,cost_micros,currency,usage_status,cost_status,pricing_revision,usage_source,usage_completeness)
        VALUES (?, ?, NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'unknown','unknown',NULL,NULL,'unknown')`);
      const insertAlert = db.prepare(`INSERT INTO alerts(id,dedup_key,kind,severity,status,title,details,first_seen_at,last_seen_at,occurrences,updated_at)
        VALUES (?,?,'unknown_usage','warning','open','Provider usage or cost requires reconciliation',?,?,?,1,?)`);
      const insertOpenedEvent = db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (NULL,NULL,'ops.alert_opened',?,?)");
      const now = Date.now();
      for (let index = 0; index < unknownUsageAlertCount; index++) {
        const { botId, profileId } = bots[index % bots.length];
        const runId = 's7-unknown-usage-run-' + index;
        const invocationId = 's7-unknown-usage-invocation-' + index;
        const alertId = randomUUID();
        insertRun.run(runId, botId, profileId, 10_000_000 + index, now, now);
        insertInvocation.run(invocationId, runId, 's7-unknown-usage-digest-' + index, now);
        insertUsage.run('s7-unknown-usage-record-' + index, invocationId);
        insertAlert.run(alertId, 'usage:unknown:' + invocationId,
          JSON.stringify({ invocationId, runId, botId }), now, now, now);
        insertOpenedEvent.run(JSON.stringify({ alertId, kind: 'unknown_usage', severity: 'warning' }), now);
      }
    });
  }
  store.close();
  return keys;
}
function makeAdapter() {
  return scriptedAdapter('s7-http-native', async function* (request) {
    const latestUser = request.messages.filter((m) => m.role === 'user').at(-1);
    const prompt = latestUser?.content.map((p) => p.type === 'text' ? p.text : '').join(' ') ?? '';
    const tool = /tool=(read|glob|grep|write|edit|bash)/.exec(prompt)?.[1];
    adapterObservations.push({ invocationId: request.invocationId, prompt: prompt.slice(0, 200),
      roles: request.messages.map((message) => ({ role: message.role, contentTypes: message.content.map((part) => part.type) })) });
    if (adapterObservations.length > 8) adapterObservations.shift();
    if (!tool) throw new Error('Missing benchmark tool selection.');
    const latestUserIndex = request.messages.findLastIndex((message) => message.role === 'user');
    const currentTurnHasToolResult = request.messages.slice(latestUserIndex + 1)
      .some((message) => message.content.some((part) => part.type === 'tool_result'));
    if (currentTurnHasToolResult) {
      yield { type: 'text', text: 'HTTP Native benchmark completed.' };
    } else {
      const args = tool === 'read' ? { path: 'fixture-0999.txt' }
        : tool === 'glob' ? { pattern: 'fixture-00[0-9][0-9].txt' }
        : tool === 'grep' ? { pattern: 'UNIQUE_CRASH_MARKER' }
        : tool === 'bash' ? { command: "printf 'qorkbot soak bash\\n'" }
        : { path: 'mutation-' + tool + '.txt', content: 'qorkbot soak ' + tool + ' ' + request.invocationId + '\n' };
      yield { type: 'tool', id: 'tool-' + request.invocationId, name: tool, arguments: args };
    }
    yield { type: 'usage', usage: fixtureUsage };
    yield { type: 'complete' };
  });
}
async function sample(base, keys, lane, tool, wave) {
  activeTool = tool;
  const botId = 's7-http-bot-' + lane;
  const previousDrainGeneration = queueDrainGenerations.get(botId) ?? 0;
  const started = process.hrtime.bigint();
  const response = await fetchWithTransientRetry(base + '/api/bots/' + botId + '/messages', {
    method: 'POST', headers: { authorization: 'Bearer ' + keys.get(botId), 'content-type': 'application/json',
      'idempotency-key': ['s7-http', botId, tool, wave].join('-') },
    body: JSON.stringify({ message: 's7 benchmark tool=' + tool + ' wave=' + wave, requestId: ['s7-http', botId, tool, wave].join('-') }),
  });
  const admissionMs = Number(process.hrtime.bigint() - started) / 1e6;
  const admission = await response.json();
  const acceptedStatus = admission.status === 'queued' || admission.replayed === true
    && ['running', 'completed', 'failed', 'aborted', 'abandoned'].includes(admission.status);
  if (![200, 202].includes(response.status) || !acceptedStatus
    || admission.replayed === true && response.status !== 200
    || admission.replayed === false && (response.status !== 202 || admission.status !== 'queued')) {
    throw new Error('Admission failed: HTTP ' + response.status + ' ' + JSON.stringify(admission));
  }
  await waitForQueueDrain(botId, previousDrainGeneration, 60_000);
  const runStatus = gateway.runtime.store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(admission.runId)?.status);
  if (runStatus !== 'completed') {
    const diagnostic = gateway.runtime.store.read((db) => ({
      run: db.prepare('SELECT status,checkpoint,model_call_count,tool_call_count FROM runs WHERE id=?').get(admission.runId),
      messages: db.prepare('SELECT role,source,content,tool_call_id AS toolCallId FROM messages WHERE run_id=? ORDER BY message_ordinal').all(admission.runId)
        .map((row) => ({ ...row, content: typeof row.content === 'string' ? row.content.slice(0, 200) : null })),
      invocations: db.prepare('SELECT id,status,transport_status,request_snapshot FROM model_invocations WHERE run_id=? ORDER BY ordinal').all(admission.runId)
        .map((row) => ({ id: row.id, status: row.status, transportStatus: row.transport_status,
          request: (() => { try { return JSON.parse(String(row.request_snapshot)).request?.messages?.map((message) => ({ role: message.role,
            content: message.content.map((part) => ({ type: part.type, text: part.text?.slice?.(0, 200) })) })); } catch { return null; } })() })),
      toolCalls: db.prepare('SELECT id,tool_name,status,logical_result FROM tool_calls WHERE run_id=?').all(admission.runId)
        .map((row) => ({ id: row.id, toolName: row.tool_name, status: row.status,
          logicalResultBytes: typeof row.logical_result === 'string' ? Buffer.byteLength(row.logical_result) : 0,
          logicalResultPreview: typeof row.logical_result === 'string' ? row.logical_result.slice(0, 160) : null })),
      executions: db.prepare('SELECT id,lifecycle_status,launch_status,outcome FROM execution_instances WHERE bot_id=? ORDER BY registered_at DESC LIMIT 4').all(botId),
    }));
    throw new Error('Run did not complete successfully: ' + JSON.stringify({ runId: admission.runId, runStatus, diagnostic, adapterObservations }));
  }
  {
    const toolCallId = String(gateway.runtime.store.read((db) => db.prepare("SELECT id FROM tool_calls WHERE run_id=? AND status='succeeded'").get(admission.runId)?.id ?? ""));
    const nativeToolExecutionMs = nativeExecutorSamples.get(toolCallId);
    const nativeLifecycleMs = Number(gateway.runtime.store.read((db) => db.prepare("SELECT MAX(e.stopped_at-e.registered_at) AS elapsed FROM execution_instances e JOIN tool_calls t ON t.id=e.tool_call_id WHERE t.id=? AND e.purpose=? AND e.outcome=?").get(toolCallId, "tool_attempt", "succeeded")?.elapsed));
    if (!Number.isFinite(nativeToolExecutionMs) || !Number.isFinite(nativeLifecycleMs)) {
      const diagnostic = gateway.runtime.store.read((db) => ({
        toolCalls: db.prepare('SELECT id,status,tool_name FROM tool_calls WHERE run_id=?').all(admission.runId),
        executions: db.prepare(`SELECT e.tool_call_id,e.lifecycle_status,e.launch_status,e.outcome,e.registered_at,e.stopped_at
          FROM execution_instances e JOIN tool_calls t ON t.id=e.tool_call_id WHERE t.run_id=?`).all(admission.runId),
      }));
      throw new Error('Missing Native tool timing: ' + JSON.stringify({ runId: admission.runId, toolCallId,
        nativeTimingPresent: nativeExecutorSamples.has(toolCallId), nativeTimingKeys: nativeExecutorSamples.size,
        nativeToolExecutionMs, nativeLifecycleMs, ...diagnostic }));
    }
    nativeExecutorSamples.delete(toolCallId);
    const endToEndMs = Number(process.hrtime.bigint() - started) / 1e6;
    const contextReset = contextResetEvery > 0 && (wave + 1) % contextResetEvery === 0;
    return { runId: admission.runId, toolCallId, admissionMs, nativeToolExecutionMs, nativeLifecycleMs,
      endToEndMs, contextReset };
  }
  const diagnostic = gateway.runtime.store.read((db) => ({
    run: db.prepare('SELECT id,status,updated_at,model_call_count,tool_call_count FROM runs WHERE id=?').get(admission.runId),
    toolCalls: db.prepare('SELECT id,tool_name,status,current_execution_id,updated_at FROM tool_calls WHERE run_id=?').all(admission.runId),
    executions: db.prepare(`SELECT e.id,e.tool_call_id,e.lifecycle_status,e.launch_status,e.start_status,e.process_status,e.outcome,e.registered_at,e.started_at,e.stopped_at
      FROM execution_instances e JOIN tool_calls t ON t.id=e.tool_call_id WHERE t.run_id=?`).all(admission.runId),
  }));
  throw new Error('Timed out waiting for run ' + admission.runId + '; lastStatus=' + JSON.stringify(lastRun)
    + '; db=' + JSON.stringify(diagnostic)
    + '; writerQueue=' + JSON.stringify(lastWriterQueueDiagnostics)
    + '; activeWriterCommands=' + JSON.stringify([...activeWriterCommands.values()].map((item) => ({ ...item, elapsedMs: Date.now() - item.startedAt })))
    + '; completedWriterCommandCounts=' + JSON.stringify(Object.fromEntries([...writerCommandSamples].map(([key, values]) => [key, values.length]))));
}
async function observeIdleSettlement(engineBinaryPath) {
  const observeIdleMs = Number(process.env.QORKBOT_S7_OBSERVE_IDLE_MS ?? 0);
  if (!Number.isSafeInteger(observeIdleMs) || observeIdleMs < 1) return undefined;
  const { execFileSync } = await import('node:child_process');
  const snapshot = () => {
    const rows = execFileSync('/usr/bin/ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' }).split('\n');
    const parsed = rows.flatMap((line) => {
      const match = /^(\d+)\s+(\d+)\s+(.*)$/.exec(line.trim());
      return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), args: match[3] }] : [];
    });
    const owned = new Set([process.pid]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const row of parsed) {
        if (owned.has(row.ppid) && !owned.has(row.pid)) {
          owned.add(row.pid);
          grew = true;
        }
      }
    }
    const descendants = parsed.filter((row) => owned.has(row.pid) && row.pid !== process.pid);
    return {
      workers: descendants.filter((row) => row.args.includes('/worker/index.')).length,
      supervisors: descendants.filter((row) => row.args.includes('/supervisor/index.')).length,
      engines: parsed.filter((row) => row.args.includes(engineBinaryPath)).length,
    };
  };
  const before = snapshot();
  await new Promise((resolve) => setTimeout(resolve, observeIdleMs));
  const after = snapshot();
  return { observeIdleMs, before, after, idleWorkersAfterTimeout: after.workers === 0 && after.supervisors === 0,
    settledEngines: after.engines === 0 };
}
async function main() {
  if (process.platform !== 'linux' || ![1, 2, 4].includes(concurrency) || !Number.isSafeInteger(warmup) || warmup < 0
    || !Number.isSafeInteger(measured) || measured < 1) {
    throw new Error('Requires Linux, concurrency 1/2/4 and valid wave counts.');
  }
  const fstype = (await import('node:child_process')).execFileSync('/usr/bin/findmnt', ['-T', dataDir, '-no', 'FSTYPE'], { encoding: 'utf8' }).trim();
  if (fstype !== 'ext4') throw new Error('Data Directory must use ext4.');
  const engine = fileURLToPath(new URL('../../../native/bin/qorkbot-engine', import.meta.url));
  const worker = fileURLToPath(new URL('../../../dist/worker/index.js', import.meta.url));
  if (!await stat(engine).then(() => true, () => false) || !await stat(worker).then(() => true, () => false)) throw new Error('Build Gateway Worker and Engine first.');
  const engineBinaryPath = path.join(dataDir, 'qorkbot-engine');
  await copyFile(engine, engineBinaryPath);
  await chmod(engineBinaryPath, 0o755);
  process.env.QORKBOT_ENGINE_BINARY_PATH = engineBinaryPath;
  const keys = await seed();
  gateway = await startGateway({
    config: { server: { host: '127.0.0.1', port: 0 }, dataDir, logLevel: 'silent', default_provider: 'mock',
      workspace: { global: { min_free_disk_bytes: minimumFreeDiskBytes } },
      providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: toolMode } },
    logger: pino({ level: 'silent' }), authorizeAdministrator: (id) => {
      if (!['s7-http-admin', 'local-admin'].includes(id)) throw new Error('not_admin');
    }, adapterOverride: makeAdapter(),
  });
  if (!gateway.address) throw new Error('Gateway did not bind.');
  const base = 'http://127.0.0.1:' + gateway.address.port;
  if (process.env.QORKBOT_S7_SOAK_SECONDS !== undefined) {
    if (!process.argv[2]) throw new Error('Specify a new JSONL output file for soak diagnostics.');
    const { runSoak } = await import('./http-soak.mjs');
    collectingDiagnostics = phaseDiagnostics;
    return runSoak({ dataDir, seconds: Number(process.env.QORKBOT_S7_SOAK_SECONDS), outputPath, concurrency, contextResetEvery,
      scenario: { unknownUsageAlertCount, tools: TOOLS },
      minimumAvailableBytes,
      signal: soakAbort.signal, phaseSnapshot: soakPhaseSnapshot, finalSnapshot: () => ({
        writerCommandStages: summarizeWriterCommandStages(),
        unknownUsageFixture: gateway.runtime.store.read((db) => ({
          unknownUsageRows: Number(db.prepare("SELECT COUNT(*) AS count FROM usage WHERE usage_status='unknown' OR cost_status='unknown'").get()?.count ?? 0),
          activeUnknownUsageAlerts: Number(db.prepare("SELECT COUNT(*) AS count FROM alerts WHERE kind='unknown_usage' AND status IN ('open','acknowledged')").get()?.count ?? 0),
          activeAlertsMatchingUnknownUsage: Number(db.prepare(`SELECT COUNT(*) AS count FROM alerts a JOIN usage u ON a.dedup_key='usage:unknown:'||u.invocation_id
            WHERE a.kind='unknown_usage' AND a.status IN ('open','acknowledged') AND (u.usage_status='unknown' OR u.cost_status='unknown')`).get()?.count ?? 0),
        })),
      }),
      store: gateway.runtime.store, summarize,
      resetContext: (lane) => resetBotContext('s7-http-bot-' + lane),
      sample: (lane, tool, wave) => sample(base, keys, lane, tool, wave) });
  }
  const delay = monitorEventLoopDelay({ resolution: 1 }), samples = [], waves = [];
  delay.enable();
  const eventLoopDelayByTool = {};
  try {
    for (const tool of TOOLS) {
      for (let wave = 0; wave < warmup + measured; wave++) {
      collectingDiagnostics = wave >= warmup;
      activeTool = tool;
      const started = process.hrtime.bigint();
      const results = await Promise.all(Array.from({ length: concurrency }, (_, lane) => sample(base, keys, lane, tool, wave)));
      const waveMs = Number(process.hrtime.bigint() - started) / 1e6;
      if (wave >= warmup) { samples.push(...results.map((result) => ({ tool, ...result }))); waves.push(waveMs); }
      if (contextResetEvery > 0 && (wave + 1) % contextResetEvery === 0) {
        await Promise.all(Array.from({ length: concurrency }, (_, lane) => resetBotContext('s7-http-bot-' + lane)));
      }
      if ((wave + 1) % 100 === 0) console.log(JSON.stringify({ progress: { tool, completedWaves: wave + 1, totalWaves: warmup + measured } }));
      }
      eventLoopDelayByTool[tool] = { p95: Number(delay.percentile(95)) / 1e6,
        p99: Number(delay.percentile(99)) / 1e6, max: Number(delay.max) / 1e6 };
      delay.reset();
    }
  } finally { delay.disable(); }
  const idleSettlement = await observeIdleSettlement(engineBinaryPath);
  const counts = gateway.runtime.store.read((db) => db.prepare(`SELECT COUNT(*) AS count, COUNT(DISTINCT anchor_key) AS groups,
    SUM(CASE WHEN lifecycle_status='stopped' AND launch_status='closed' AND outcome='succeeded' THEN 1 ELSE 0 END) AS closed,
    SUM(CASE WHEN e.outcome='succeeded' AND r.adopted_at IS NOT NULL AND r.spool_deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS receipts
    FROM execution_instances e LEFT JOIN execution_receipts r ON r.execution_id=e.id`).get());
  const queueExcludedNativeExecutorMs = queueExcludedByTool(samples);
  const criticalTransactionMs = summarizeCriticalTransactions();
  const writerCommandStages = summarizeWriterCommandStages();
  const byTool = Object.fromEntries(TOOLS.map((tool) => {
    const rows = samples.filter((sample) => sample.tool === tool);
    return [tool, { admissionLatencyMs: summarize(rows.map((sample) => sample.admissionMs)),
      nativeExecutorMs: summarize(rows.map((sample) => sample.nativeToolExecutionMs)),
      nativeLifecycleMs: summarize(rows.map((sample) => sample.nativeLifecycleMs)),
      httpEndToEndLatencyMs: summarize(rows.map((sample) => sample.endToEndMs)) }];
  }))
  const expected = concurrency * TOOLS.length * (warmup + measured)
  const invariants = { expectedExecutions: expected, actualExecutions: Number(counts.count),
    uniqueResourceGroups: Number(counts.groups), closedSucceeded: Number(counts.closed), adoptedAndCleaned: Number(counts.receipts) }
  const targets = { allNativeExecutorP95Below350ms: TOOLS.every((name) => byTool[name].nativeExecutorMs.p95Ms < 350),
    ...(criticalTransactionMs ? { criticalTransactionP95Below20ms: criticalTransactionMs.overall.p95Ms < 20,
      allCriticalOperationP95Below20ms: Object.values(criticalTransactionMs.byOperation).every((metric) => metric.p95Ms < 20) } : {}),
    everyExecutionClosedAndReceiptCleaned: invariants.actualExecutions === expected
      && invariants.uniqueResourceGroups === expected && invariants.closedSucceeded === expected && invariants.adoptedAndCleaned === expected }
  const output = { schemaVersion: 1, startedAt: new Date().toISOString(),
    host: { release: release(), node: process.version, cpuCount: cpus().length, memoryGiB: totalmem() / 1024 ** 3, filesystem: fstype },
    method: { path: 'Gateway HTTP -> Admission -> AgentLoop -> Native ' + (mutationTools ? 'Mutation/Read' : 'Read') + 'Executor -> Worker/Supervisor/Engine -> Receipt -> Settlement',
      tools: TOOLS, toolMode,
      concurrency, warmupWaves: warmup, measuredWaves: measured, workerPoolSize: 4, mockedProvider: true, phaseDiagnostics,
      completionObserver: 'in-process AgentLoop Promise; direct Store state assertion',
      engineBinaryFilesystem: (await import('node:child_process')).execFileSync('/usr/bin/findmnt', ['-T', engineBinaryPath, '-no', 'FSTYPE'], { encoding: 'utf8' }).trim() },
    metrics: { byTool, ...(queueExcludedNativeExecutorMs ? { queueExcludedNativeExecutorMs } : {}),
      ...(criticalTransactionMs ? { criticalTransactionMs } : {}),
      ...(writerCommandStages ? { writerCommandStages } : {}),
      writerCommandMs: Object.fromEntries([...writerCommandSamples].map(([key, values]) => [key, summarize(values)])),
      workerAcquireWaitMs: Object.fromEntries([...workerAcquireSamples].map(([key, values]) => [key, summarize(values)])),
      workerRequestMs: Object.fromEntries([...workerRequestSamples].map(([key, values]) => [key, summarize(values)])),
      waveLatencyMs: summarize(waves),
      gatewayEventLoopDelayMs: { byTool: eventLoopDelayByTool,
        p95: Math.max(...Object.values(eventLoopDelayByTool).map((value) => value.p95)),
        p99: Math.max(...Object.values(eventLoopDelayByTool).map((value) => value.p99)),
        max: Math.max(...Object.values(eventLoopDelayByTool).map((value) => value.max)) } },
    invariants, targets, ...(idleSettlement ? { idleSettlement } : {}),
    limitation: 'WSL2 ext4 deterministic in-process Mock Provider; excludes upstream network and 4-core/8-GiB/local-SSD reference host; not release acceptance.' };
  const { writeFile: save } = await import('node:fs/promises');
  await mkdir(path.dirname(outputPath), { recursive: true });
  await save(outputPath, JSON.stringify(output, null, 2) + '\n');
  console.log(JSON.stringify({ outputPath, metrics: output.metrics, invariants, targets }, null, 2));
  if (!targets.everyExecutionClosedAndReceiptCleaned) throw new Error('Native HTTP execution invariant failed.');
  if (idleSettlement && (idleSettlement.before.workers < 1 || !idleSettlement.idleWorkersAfterTimeout || !idleSettlement.settledEngines)) {
    throw new Error('Idle settlement did not observe Workers retire with no Engine left: ' + JSON.stringify(idleSettlement));
  }
}
try { await main(); }
finally {
  process.off('SIGINT', onSigint);
  process.off('SIGTERM', onSigterm);
  if (gateway) await gateway.stop().catch(() => undefined);
  if (originalEngineBinaryPath === undefined) delete process.env.QORKBOT_ENGINE_BINARY_PATH;
  else process.env.QORKBOT_ENGINE_BINARY_PATH = originalEngineBinaryPath;
  if (!externalDataDir) await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
}

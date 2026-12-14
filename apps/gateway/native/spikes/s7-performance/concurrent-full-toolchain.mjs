import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpus, homedir, release, totalmem } from 'node:os';
import { chmod, copyFile, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GatewayStore } from '../../../src/modules/store/sqlite-store.ts';
import { BotRuntime } from '../../../src/modules/runtime/bot-runtime.ts';
import { ModelRoutingCatalog } from '../../../src/modules/model/routing-catalog.ts';
import { NativeReadExecutor } from '../../../src/modules/execution/native-read-executor.ts';
import { createExecutionWriteQueue } from '../../../src/modules/execution/storage-commands.ts';
import { WorkerPool } from '../../../src/worker/pool.ts';

const gatewayRoot = fileURLToPath(new URL('../../../', import.meta.url));
const workerEntry = path.join(gatewayRoot, 'dist/worker/index.js');
const binary = path.join(gatewayRoot, 'native/bin/qorkbot-engine');
const scriptPath = fileURLToPath(import.meta.url);
const concurrency = Number(process.env.QORKBOT_S7_CONCURRENCY ?? 4);
const warmupWaves = Number(process.env.QORKBOT_S7_WARMUP ?? 20);
const measuredWaves = Number(process.env.QORKBOT_S7_SAMPLES ?? 200);
const p95TargetMs = 350;
const workerIdleTimeoutMs = Number(process.env.QORKBOT_S7_IDLE_TIMEOUT_MS ?? 10_000);
const files = 1000;
const totalBytes = 16 * 1024 * 1024;
const dataDirectory = await mkdtemp(path.join(homedir(), '.qorkbot-s7-concurrent-native-data-'));
const engineBinaryPath = path.join(dataDirectory, 'qorkbot-engine');
const workspace = await mkdtemp(path.join(homedir(), '.qorkbot-s7-concurrent-native-workspace-'));
const outputPath = path.resolve(process.argv[2] ?? path.join(path.dirname(scriptPath),
  'results-wsl-full-toolchain-concurrent-' + concurrency + '.json'));
let store;
let workerPool;

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

function summarize(values) {
  return {
    count: values.length,
    p50Ms: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    p99Ms: percentile(values, 0.99),
    maxMs: Math.max(...values),
    meanMs: values.reduce((sum, value) => sum + value, 0) / values.length,
  };
}

async function createDataset() {
  for (let lane = 0; lane < concurrency; lane++) {
    const laneWorkspace = path.join(workspace, 'lane-' + lane);
    await mkdir(laneWorkspace);
    let total = 0;
    for (let index = 0; index < files; index++) {
      const bytes = index === 999 ? 64 * 1024 : index < 21 ? 32 * 1024 : 16 * 1024;
      const content = Buffer.alloc(bytes, 0x61);
      for (let offset = 4 * 1024 - 1; offset < bytes; offset += 4 * 1024) content[offset] = 0x0a;
      if (index === 399) Buffer.from('UNIQUE_CRASH_MARKER').copy(content, 0);
      const filename = path.join(laneWorkspace, 'fixture-' + String(index).padStart(4, '0') + '.txt');
      await writeFile(filename, content, { mode: 0o400 });
      total += bytes;
    }
    if (total !== totalBytes) throw new Error('Concurrent native fixture size mismatch: ' + total);
    await writeFile(path.join(laneWorkspace, '.ignore'), [
      'fixture-04*.txt', 'fixture-05*.txt', 'fixture-06*.txt',
      'fixture-07*.txt', 'fixture-08*.txt', 'fixture-09*.txt', '',
    ].join('\n'), { mode: 0o400 });
  }
}

function seedRuns(laneCount) {
  const now = Date.now();
  const catalog = new ModelRoutingCatalog(store);
  store.transaction((db) => catalog.syncConfiguredProviderInTransaction(db, {
    id: 'mock', name: 'Mock', protocol: 'mock', baseUrl: 'mock://local', credentialRef: null, priority: 100,
    models: [{ upstreamModelId: 'default', capabilities: ['text', 'streaming'] }],
    defaultModelId: 'default', isDefault: true, modelsDiscovered: false,
  }));
  store.transaction((db) => {
    db.prepare('INSERT INTO principals(id,type,name,scope,status,created_at) VALUES (?,?,?,?,?,?)')
      .run('s7-concurrent-admin', 'user', 'S7 Concurrent Admin', '{}', 'active', now);
  });
  const runtime = new BotRuntime(store, { authorizeAdministrator: (id) => {
    if (id !== 's7-concurrent-admin') throw new Error('not_admin');
  } });
  const lanes = [];
  for (let lane = 0; lane < laneCount; lane++) {
    const botId = 's7-concurrent-bot-' + lane;
    const principalId = 's7-concurrent-client-' + lane;
    store.transaction((db) => {
      db.prepare('INSERT INTO principals(id,type,name,scope,status,created_at) VALUES (?,?,?,?,?,?)')
        .run(principalId, 'user', 'S7 Concurrent Client ' + lane,
          JSON.stringify({ roles: ['client'], botIds: [botId] }), 'active', Date.now());
    });
    store.transaction((db) => runtime.createBotInTransaction(db, 's7-concurrent-admin', {
      id: botId, name: 'S7 Concurrent Bot ' + lane, workspacePath: path.join(workspace, 'lane-' + lane), model: 'default',
      permissionProfile: { tools: { read: true, glob: true, grep: true } },
    }));
    const admitted = store.transaction((db) => runtime.admitMessageInTransaction(db, {
      principalId, botId, idempotencyKey: 's7-concurrent-admit-' + lane,
      expectedHistoryRevision: 1, content: 'benchmark concurrent native tools',
    }));
    const claim = store.transaction((db) => runtime.claimNextInTransaction(db, botId));
    if (!claim || claim.runId !== admitted.runId) throw new Error('Could not claim benchmark Run for lane ' + lane);
    lanes.push({ botId, runId: claim.runId, byTool: { read: [], glob: [], grep: [] } });
  }
  const specs = {
    read: { path: 'fixture-0999.txt' },
    glob: { pattern: 'fixture-00[0-9][0-9].txt' },
    grep: { pattern: 'UNIQUE_CRASH_MARKER' },
  };
  store.transaction((db) => {
    for (const [lane, ids] of lanes.entries()) {
      db.prepare('UPDATE runs SET deadline_at=? WHERE id=?').run(Date.now() + 3_600_000, ids.runId);
      let invocationOrdinal = 0;
      let messageOrdinal = 2;
      for (const toolName of ['read', 'glob', 'grep']) {
        for (let ordinal = 0; ordinal < warmupWaves + measuredWaves; ordinal++) {
          const invocationId = randomUUID();
          const toolCallId = randomUUID();
          const providerToolCallId = randomUUID();
          const args = specs[toolName];
          const requestDigest = createHash('sha256').update(JSON.stringify(args)).digest('hex');
          const createdAt = Date.now();
          invocationOrdinal++;
          db.prepare('INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,response,created_at,dispatched_at,settled_at) VALUES (?,?,?,\'s7-fixture\',\'s7-fixture\',\'completed\',\'succeeded\',\'reported\',?,\'{}\',?,?,?,?)')
            .run(invocationId, ids.runId, invocationOrdinal, requestDigest,
              JSON.stringify({ text: '', toolCalls: [{ providerToolCallId, name: toolName, arguments: args }] }),
              createdAt, createdAt, createdAt);
          db.prepare('INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,provider_tool_call_id,ordinal,tool_name,arguments,request_digest,status,idempotency_class,created_at,updated_at) VALUES (?,?,?,?,?,1,?,?,?,\'intent_committed\',\'read_only\',?,?)')
            .run(toolCallId, ids.botId, ids.runId, invocationId, providerToolCallId, toolName,
              JSON.stringify(args), requestDigest, createdAt, createdAt);
          db.prepare('INSERT INTO messages(id,bot_id,run_id,tool_call_id,model_invocation_id,message_ordinal,role,source,content,visibility,content_trust,instruction_authority,provenance,created_at) VALUES (?,?,?,?,?, ?,\'tool\',\'tool_reference\',NULL,\'staged\',\'unknown\',\'data\',\'[]\',?)')
            .run(randomUUID(), ids.botId, ids.runId, toolCallId, invocationId, messageOrdinal++, createdAt);
          ids.byTool[toolName].push({ invocationId, toolCallId });
        }
      }
    }
  });
  return lanes;
}

async function runTool(executor, ids, index, toolName) {
  const item = ids.byTool[toolName][index];
  if (!item) throw new Error('Missing ' + toolName + ' sample ' + index + ' for ' + ids.botId);
  store.transaction((db) => db.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=?').run(JSON.stringify({
    version: 1, runId: ids.runId, invocationId: item.invocationId, step: index, phase: 'execute_tool',
    pendingToolCallId: item.toolCallId, updatedAt: Date.now(),
  }), Date.now(), ids.runId));
  const started = process.hrtime.bigint();
  const result = await executor.execute({ toolCallId: item.toolCallId });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  if (toolName === 'read' && result.bytesRead !== 64 * 1024) throw new Error('Read returned wrong byte count.');
  if (toolName === 'glob' && result.matches.length !== 100) throw new Error('Glob returned wrong match count.');
  if (toolName === 'grep' && !result.matches.some((match) => match.path === 'fixture-0399.txt')) {
    throw new Error('Grep fixture marker was not found.');
  }
  return elapsedMs;
}

async function measure(executor, lanes, toolName) {
  const sampleValues = [];
  const waveValues = [];
  const queueWaitValues = [];
  const requestPhaseValues = {};
  const commandPhaseValues = {};
  let collecting = false;
  const modelWrites = createExecutionWriteQueue(store);
  const submitCommand = modelWrites.submitCommand.bind(modelWrites);
  modelWrites.submitCommand = async (operation, payload, options) => {
    const commandStarted = process.hrtime.bigint();
    try { return await submitCommand(operation, payload, options); }
    finally {
      if (collecting) {
        (commandPhaseValues[operation] ??= []).push(Number(process.hrtime.bigint() - commandStarted) / 1e6);
      }
    }
  };
  const originalAcquire = workerPool.acquire.bind(workerPool);
  const wrappedPool = {
    get size() { return workerPool.size; },
    async acquire(signal) {
      const acquireStarted = process.hrtime.bigint();
      const lease = await originalAcquire(signal);
      const waited = Number(process.hrtime.bigint() - acquireStarted) / 1e6;
      if (collecting) queueWaitValues.push(waited);
      return {
        workerIdentity: lease.workerIdentity,
        supervisorIdentity: lease.supervisorIdentity,
        async request(message) {
          const requestStarted = process.hrtime.bigint();
          try { return await lease.request(message); }
          finally {
            if (collecting) {
              const type = String(message.type);
              (requestPhaseValues[type] ??= []).push(Number(process.hrtime.bigint() - requestStarted) / 1e6);
            }
          }
        },
        release() { lease.release(); },
      };
    },
  };
  const concurrentExecutor = new NativeReadExecutor(store, dataDirectory, wrappedPool, modelWrites);
  for (let wave = 0; wave < warmupWaves; wave++) {
    await Promise.all(lanes.map((ids) => runTool(concurrentExecutor, ids, wave, toolName)));
  }
  collecting = true;
  for (let wave = 0; wave < measuredWaves; wave++) {
    const waveStarted = process.hrtime.bigint();
    const results = await Promise.all(lanes.map((ids) => runTool(concurrentExecutor, ids, warmupWaves + wave, toolName)));
    const duration = Number(process.hrtime.bigint() - waveStarted) / 1e6;
    sampleValues.push(...results);
    waveValues.push(duration);
  }
  collecting = false;
  return { operationLatencyMs: summarize(sampleValues), waveLatencyMs: summarize(waveValues),
    workerAcquireWaitMs: summarize(queueWaitValues),
    requestPhaseMs: Object.fromEntries(Object.entries(requestPhaseValues).map(([name, values]) => [name, summarize(values)])),
    commandPhaseMs: Object.fromEntries(Object.entries(commandPhaseValues).map(([name, values]) => [name, summarize(values)])),
    operationSamples: sampleValues, waveSamples: waveValues };
}

async function main() {
  if (process.platform !== 'linux') throw new Error('Concurrent native benchmark requires Linux.');
  if (![1, 2, 4].includes(concurrency) || !Number.isSafeInteger(warmupWaves) || warmupWaves < 0
    || !Number.isSafeInteger(measuredWaves) || measuredWaves < 1
    || !Number.isSafeInteger(workerIdleTimeoutMs) || workerIdleTimeoutMs < 1) {
    throw new Error('Concurrency must be 1, 2, or 4; warmup and sample counts must be valid integers.');
  }
  if (execFileSync('/usr/bin/findmnt', ['-T', workspace, '-no', 'FSTYPE'], { encoding: 'utf8' }).trim() !== 'ext4') {
    throw new Error('Benchmark workspace must be on Linux ext4.');
  }
  if (!await stat(workerEntry).then(() => true, () => false) || !await stat(binary).then(() => true, () => false)) {
    throw new Error('Build the Gateway Worker and Engine before running this benchmark.');
  }
  await copyFile(binary, engineBinaryPath);
  await chmod(engineBinaryPath, 0o755);
  await createDataset();
  store = await GatewayStore.open(dataDirectory);
  const lanes = seedRuns(concurrency);
  workerPool = new WorkerPool({
    entryPath: workerEntry, maxWorkers: concurrency, idleTimeoutMs: workerIdleTimeoutMs,
    receiptSpoolDirectory: path.join(dataDirectory, 'execution/receipts'),
    engineBinaryPath,
  });
  const executor = new NativeReadExecutor(store, dataDirectory, workerPool);
  const delay = monitorEventLoopDelay({ resolution: 1 });
  delay.enable();
  await new Promise((resolve) => setImmediate(resolve));
  const metrics = {};
  try {
    for (const toolName of ['read', 'glob', 'grep']) metrics[toolName] = await measure(executor, lanes, toolName);
    await new Promise((resolve) => setTimeout(resolve, workerIdleTimeoutMs + 150));
  } finally { delay.disable(); }
  const idleWorkersAfterTimeout = workerPool.size;
  await workerPool.close();
  workerPool = undefined;
  const counts = store.read((db) => db.prepare('SELECT COUNT(*) AS count, COUNT(DISTINCT anchor_key) AS uniqueGroups, SUM(CASE WHEN lifecycle_status=\'stopped\' AND launch_status=\'closed\' AND outcome=\'succeeded\' THEN 1 ELSE 0 END) AS closedSucceeded, SUM(CASE WHEN e.outcome=\'succeeded\' AND r.adopted_at IS NOT NULL AND r.spool_deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS adoptedAndCleaned FROM execution_instances e LEFT JOIN execution_receipts r ON r.execution_id=e.id').get());
  store.close();
  store = undefined;
  const expectedExecutions = concurrency * 3 * (warmupWaves + measuredWaves);
  const totalExecutions = Number(counts.count);
  const targets = {
    noCrossExecutionReuse: totalExecutions === Number(counts.uniqueGroups),
    everyExecutionClosedAndReceiptCleaned: totalExecutions === Number(counts.closedSucceeded)
      && totalExecutions === Number(counts.adoptedAndCleaned),
    noIdleWorkersAfterTimeout: idleWorkersAfterTimeout === 0,
    allReadToolP95Below350ms: ['read', 'glob', 'grep'].every((name) => metrics[name].operationLatencyMs.p95Ms < p95TargetMs),
    expectedExecutionCount: totalExecutions === expectedExecutions,
  };
  const output = {
    schemaVersion: 1, startedAt: new Date().toISOString(),
    host: { release: release(), node: process.version, cpuCount: cpus().length, memoryGiB: totalmem() / 1024 ** 3,
    engineBinarySource: binary, engineBinaryRuntimePath: engineBinaryPath },
    dataset: { files, totalBytes, grepSearchableFiles: 400, readSampleBytes: 64 * 1024, globMatchesExpected: 100 },
    method: { concurrency, warmupWaves, measuredWaves, workerPoolSize: concurrency, workerIdleTimeoutMs,
      p95TargetMs, sharedReadOnlyWorkspace: true },
    metrics: Object.fromEntries(Object.entries(metrics).map(([name, value]) => [name, {
      operationLatencyMs: value.operationLatencyMs, waveLatencyMs: value.waveLatencyMs, workerAcquireWaitMs: value.workerAcquireWaitMs, requestPhaseMs: value.requestPhaseMs,
      commandPhaseMs: value.commandPhaseMs,
    }])),
    gatewayHarnessEventLoopDelayMs: { p95: Number(delay.percentile(95)) / 1e6, p99: Number(delay.percentile(99)) / 1e6, max: Number(delay.max) / 1e6 },
    invariants: { expectedExecutions, totalExecutions, uniqueResourceGroups: Number(counts.uniqueGroups),
      closedSucceeded: Number(counts.closedSucceeded), adoptedAndCleaned: Number(counts.adoptedAndCleaned), idleWorkersAfterTimeout },
    targets,
    limitation: 'Direct NativeReadExecutor fixture on WSL ext4; excludes HTTP parsing, AgentLoop and Provider. Gateway harness ELD is not the production HTTP Event Loop measurement. This is not reference-host or release acceptance.',
  };
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, JSON.stringify(output, null, 2) + '\n');
  console.log(JSON.stringify({ outputPath, metrics: output.metrics, eventLoopDelayMs: output.gatewayHarnessEventLoopDelayMs,
    invariants: output.invariants, targets }, null, 2));
  if (Object.values(targets).some((value) => value !== true)) throw new Error('Concurrent Native tool benchmark missed a target.');
}

try {
  await main();
} finally {
  if (workerPool) await workerPool.close().catch(() => undefined);
  store?.close();
  await Promise.all([rm(dataDirectory, { recursive: true, force: true }), rm(workspace, { recursive: true, force: true })]);
}

import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpus, homedir, release, totalmem } from 'node:os';
import { chmod, copyFile, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GatewayStore } from '../../../src/modules/store/sqlite-store.ts';
import { BotRuntime } from '../../../src/modules/runtime/bot-runtime.ts';
import { ModelRoutingCatalog } from '../../../src/modules/model/routing-catalog.ts';
import { NativeReadExecutor } from '../../../src/modules/execution/native-read-executor.ts';
import { NativeMutationExecutor } from '../../../src/modules/execution/native-mutation-executor.ts';
import { createExecutionWriteQueue } from '../../../src/modules/execution/storage-commands.ts';
import { WorkerPool } from '../../../src/worker/pool.ts';

const gatewayRoot = fileURLToPath(new URL('../../../', import.meta.url));
const workerEntry = path.join(gatewayRoot, 'dist/worker/index.js');
const dataDirectory = await mkdtemp(path.join(homedir(), '.qorkbot-s7-full-toolchain-data-'));
const workspace = await mkdtemp(path.join(homedir(), '.qorkbot-s7-full-toolchain-workspace-'));
const outputPath = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'results-wsl-full-toolchain.json'));
const WARMUP = Number(process.env.QORKBOT_S7_WARMUP ?? 20);
const SAMPLES = Number(process.env.QORKBOT_S7_SAMPLES ?? 200);
const TOOL_NAMES = (process.env.QORKBOT_S7_TOOLS ?? 'read,glob,grep,bash').split(',').map((name) => name.trim()).filter(Boolean);
const SUPPORTED_TOOLS = ['read', 'glob', 'grep', 'bash', 'write', 'edit'];
const FILES = 1000;
const TOTAL_BYTES = 16 * 1024 * 1024;
const BINARY = path.join(gatewayRoot, 'native/bin/qorkbot-engine');
const ENGINE_BINARY = path.join(dataDirectory, 'qorkbot-engine');

let store;
let workerPool;
let mutationWriteQueue;
let mutationExecutor;
let timingCapture;

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

function summarize(values) {
  return {
    count: values.length,
    minMs: Math.min(...values),
    medianMs: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    p99Ms: percentile(values, 0.99),
    maxMs: Math.max(...values),
    meanMs: values.reduce((sum, value) => sum + value, 0) / values.length,
  };
}

async function createDataset() {
  let total = 0;
  for (let index = 0; index < FILES; index++) {
    const bytes = index === 999 ? 64 * 1024 : index < 21 ? 32 * 1024 : 16 * 1024;
    const content = Buffer.alloc(bytes, 0x61);
    for (let offset = 4 * 1024 - 1; offset < bytes; offset += 4 * 1024) content[offset] = 0x0a;
    if (index === 399) Buffer.from('UNIQUE_CRASH_MARKER').copy(content, 0);
    await writeFile(path.join(workspace, `fixture-${String(index).padStart(4, '0')}.txt`), content, { mode: 0o400 });
    total += bytes;
  }
  for (const toolName of ['write', 'edit']) {
    await writeFile(path.join(workspace, `mutation-${toolName}.txt`), 'before\n', { mode: 0o600 });
  }
  if (total !== TOTAL_BYTES) throw new Error(`Dataset size mismatch: ${total}`);
}

async function limitGrepSearchSet() {
  await writeFile(path.join(workspace, '.ignore'), ['fixture-04*.txt', 'fixture-05*.txt', 'fixture-06*.txt',
    'fixture-07*.txt', 'fixture-08*.txt', 'fixture-09*.txt', ''].join('\n'), { mode: 0o400 });
}

function seedRuns() {
  const now = Date.now();
  const catalog = new ModelRoutingCatalog(store);
  store.transaction((db) => catalog.syncConfiguredProviderInTransaction(db, {
    id: 'mock', name: 'Mock', protocol: 'mock', baseUrl: 'mock://local', credentialRef: null, priority: 100,
    models: [{ upstreamModelId: 'default', capabilities: ['text', 'streaming'] }],
    defaultModelId: 'default', isDefault: true, modelsDiscovered: false,
  }));
  store.transaction((db) => {
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('s7-admin','user','S7 Admin','{}','active',?)").run(now);
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('s7-client','user','S7 Client','{}','active',?)").run(now);
  });
  const runtime = new BotRuntime(store, { authorizeAdministrator: (id) => { if (id !== 's7-admin') throw new Error('not_admin'); } });
  const toolPermissions = { read: true, glob: true, grep: true, bash: true,
    ...(TOOL_NAMES.includes('write') ? { write: true } : {}), ...(TOOL_NAMES.includes('edit') ? { edit: true } : {}) };
  store.transaction((db) => runtime.createBotInTransaction(db, 's7-admin', {
    id: 's7-benchmark-bot', name: 'S7 Benchmark Bot', workspacePath: workspace, model: 'default',
    permissionProfile: { tools: toolPermissions },
  }));
  const admitted = store.transaction((db) => runtime.admitMessageInTransaction(db, {
    principalId: 's7-client', botId: 's7-benchmark-bot', idempotencyKey: 's7-benchmark-run',
    expectedHistoryRevision: 1, content: 'benchmark native tools',
  }));
  const claim = store.transaction((db) => runtime.claimNextInTransaction(db, 's7-benchmark-bot'));
  if (!claim || claim.runId !== admitted.runId) throw new Error('Benchmark Run could not be claimed.');
  const specifications = {
    read: { path: 'fixture-0999.txt' },
    glob: { pattern: 'fixture-00[0-9][0-9].txt' },
    grep: { pattern: 'UNIQUE_CRASH_MARKER' },
    bash: { command: "value='qorkbot-2026'; pattern='^qorkbot-[0-9]+$'; if [[ \"$value\" =~ $pattern ]]; then printf 'qorkbot bash benchmark\\n'; else exit 1; fi" },
  };
  const seedTools = [...new Set(['read', ...TOOL_NAMES])];
  const counts = Object.fromEntries(seedTools.map((toolName) => [toolName, WARMUP + SAMPLES + (toolName === 'read' ? 1 : 0)]));
  const ids = { runId: claim.runId, byTool: Object.fromEntries(seedTools.map((toolName) => [toolName, []])) };
  store.transaction((db) => {
    db.prepare('UPDATE runs SET deadline_at=? WHERE id=?').run(Date.now() + 3_600_000, claim.runId);
    let messageOrdinal = 2;
    let invocationOrdinal = 1;
    for (const [toolName, count] of Object.entries(counts)) {
      for (let ordinal = 1; ordinal <= count; ordinal++) {
        const invocationId = randomUUID();
        const toolCallId = randomUUID();
        const providerToolCallId = randomUUID();
        const args = toolName === 'write' || toolName === 'edit'
          ? { path: `mutation-${toolName}.txt`, content: `qorkbot mutation benchmark ${toolName} ${ordinal}\n` }
          : specifications[toolName];
        const requestDigest = createHash('sha256').update(JSON.stringify(args)).digest('hex');
        const createdAt = Date.now();
        db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,
          request_digest,request_snapshot,response,created_at,dispatched_at,settled_at)
          VALUES (?,?,?,'s7-fixture','s7-fixture','completed','succeeded','reported',?,'{}',?,?,?,?)`)
          .run(invocationId, claim.runId, invocationOrdinal++,
            requestDigest, JSON.stringify({ text: '', toolCalls: [{ providerToolCallId, name: toolName, arguments: args }] }), createdAt, createdAt, createdAt);
        db.prepare(`INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,provider_tool_call_id,ordinal,tool_name,arguments,
          request_digest,status,idempotency_class,created_at,updated_at)
          VALUES (?,'s7-benchmark-bot',?,?,?,1,?,?,?,'intent_committed',?,?,?)`)
          .run(toolCallId, claim.runId, invocationId, providerToolCallId, toolName, JSON.stringify(args), requestDigest,
            toolName === 'write' || toolName === 'edit' ? 'conditional_idempotent' : 'read_only', createdAt, createdAt);
        db.prepare(`INSERT INTO messages(id,bot_id,run_id,tool_call_id,model_invocation_id,message_ordinal,role,source,content,
          visibility,content_trust,instruction_authority,provenance,created_at)
          VALUES (?, 's7-benchmark-bot', ?, ?, ?, ?, 'tool', 'tool_reference', NULL, 'staged', 'unknown', 'data', '[]', ?)`)
          .run(randomUUID(), claim.runId, toolCallId, invocationId, messageOrdinal++, createdAt);
        ids.byTool[toolName].push({ invocationId, toolCallId, arguments: args });
      }
    }
  });
  return ids;
}

async function runTool(executor, ids, index, toolName) {
  const item = ids.byTool[toolName][index];
  if (!item) throw new Error(`Missing seeded ${toolName} sample ${index}`);
  store.transaction((db) => db.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=?').run(JSON.stringify({
    version: 1, runId: ids.runId, invocationId: item.invocationId, step: index, phase: 'execute_tool',
    pendingToolCallId: item.toolCallId, updatedAt: Date.now(),
  }), Date.now(), ids.runId));
  const phases = { workerAcquireMs: 0, requestsMs: {} };
  timingCapture = phases;
  const start = process.hrtime.bigint();
  let result;
  let elapsedMs;
  try {
    result = toolName === 'write' || toolName === 'edit'
      ? await mutationExecutor.execute({ toolCallId: item.toolCallId })
      : await executor.execute({ toolCallId: item.toolCallId });
    elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  } finally { timingCapture = undefined; }
  if (toolName === 'bash' && result.stdout !== 'qorkbot bash benchmark\n') throw new Error('Bash benchmark returned unexpected output.');
  if (toolName === 'read' && result.bytesRead !== 64 * 1024) throw new Error('Read fixture returned the wrong byte count.');
  if (toolName === 'glob' && result.matches.length !== 100) throw new Error('Glob fixture did not return the expected matches.');
  if (toolName === 'grep' && !result.matches.some((match) => match.path === 'fixture-0399.txt')) throw new Error('Grep fixture marker was not found.');
  if (toolName === 'write' || toolName === 'edit') {
    const content = item.arguments.content;
    const expectedDigest = createHash('sha256').update(content).digest('hex');
    if (result.toolName !== toolName || result.path !== item.arguments.path || result.noOp
      || result.contentDigest !== expectedDigest || await readFile(path.join(workspace, item.arguments.path), 'utf8') !== content) {
      throw new Error(`${toolName} benchmark did not apply the expected mutation.`);
    }
  }
  const measuredRequestsMs = Object.values(phases.requestsMs).reduce((sum, value) => sum + value, 0);
  return { elapsedMs, phases: { ...phases, localOtherMs: Math.max(0, elapsedMs - phases.workerAcquireMs - measuredRequestsMs) } };
}

async function measure(executor, ids, toolName) {
  const samples = [];
  const phases = {};
  for (let i = 0; i < WARMUP; i++) await runTool(executor, ids, i + (toolName === 'read' ? 1 : 0), toolName);
  for (let i = 0; i < SAMPLES; i++) {
    const sample = await runTool(executor, ids, i + WARMUP + (toolName === 'read' ? 1 : 0), toolName);
    samples.push(sample.elapsedMs);
    for (const [phase, elapsedMs] of Object.entries(sample.phases.requestsMs)) (phases[phase] ??= []).push(elapsedMs);
    phases.workerAcquireMs ??= [];
    phases.workerAcquireMs.push(sample.phases.workerAcquireMs);
    phases.localOtherMs ??= [];
    phases.localOtherMs.push(sample.phases.localOtherMs);
  }
  return { summary: summarize(samples), samplesMs: samples,
    phaseSummary: Object.fromEntries(Object.entries(phases).map(([name, values]) => [name, summarize(values)])),
    phaseSamplesMs: phases };
}

async function main() {
  if (process.platform !== 'linux') throw new Error('Full tool-chain benchmark requires Linux.');
  if (!Number.isSafeInteger(WARMUP) || WARMUP < 0 || !Number.isSafeInteger(SAMPLES) || SAMPLES < 1) {
    throw new Error('QORKBOT_S7_WARMUP must be non-negative and QORKBOT_S7_SAMPLES must be positive integers.');
  }
  if (!TOOL_NAMES.length || TOOL_NAMES.some((tool) => !SUPPORTED_TOOLS.includes(tool))
    || new Set(TOOL_NAMES).size !== TOOL_NAMES.length) {
    throw new Error(`QORKBOT_S7_TOOLS must contain unique supported tools: ${SUPPORTED_TOOLS.join(', ')}`);
  }
  const filesystem = execFileSync('/usr/bin/findmnt', ['-T', workspace, '-no', 'FSTYPE'], { encoding: 'utf8' }).trim();
  if (filesystem !== 'ext4') throw new Error(`Benchmark workspace must be on Linux ext4, found ${filesystem}.`);
  if (!await stat(workerEntry).then(() => true, () => false)
    || !await stat(BINARY).then(() => true, () => false)) {
    throw new Error('Build the Gateway Worker and Engine before running this benchmark.');
  }
  await copyFile(BINARY, ENGINE_BINARY);
  await chmod(ENGINE_BINARY, 0o755);
  await createDataset();
  store = await GatewayStore.open(dataDirectory);
  const ids = seedRuns();
  workerPool = new WorkerPool({
    entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 1_000,
    receiptSpoolDirectory: path.join(dataDirectory, 'execution/receipts'),
    engineBinaryPath: ENGINE_BINARY,
  });
  mutationWriteQueue = createExecutionWriteQueue(store);
  const measuredPool = {
    get size() { return workerPool.size; },
    async acquire(signal) {
      const started = process.hrtime.bigint();
      const lease = await workerPool.acquire(signal);
      if (timingCapture) timingCapture.workerAcquireMs += Number(process.hrtime.bigint() - started) / 1e6;
      return {
        workerIdentity: lease.workerIdentity,
        supervisorIdentity: lease.supervisorIdentity,
        async request(message) {
          const requestStarted = process.hrtime.bigint();
          try { return await lease.request(message); }
          finally {
            if (timingCapture) {
              const phase = String(message.type);
              timingCapture.requestsMs[phase] = (timingCapture.requestsMs[phase] ?? 0)
                + Number(process.hrtime.bigint() - requestStarted) / 1e6;
            }
          }
        },
        release() { lease.release(); },
      };
    },
  };
  mutationExecutor = new NativeMutationExecutor(store, dataDirectory, measuredPool, mutationWriteQueue,
    { ensureProtection: async () => ({ status: 'protected' }) },
    { ensureMutationHeadroom: async () => true },
    { verify: async () => true });
  const executor = new NativeReadExecutor(store, dataDirectory, measuredPool, mutationWriteQueue);
  const coldFirstExecution = await runTool(executor, ids, 0, 'read');
  const coldWorkerFirstExecutionMs = coldFirstExecution.elapsedMs;
  const fullToolLatency = {};
  for (const toolName of TOOL_NAMES) {
    if (toolName === 'grep') await limitGrepSearchSet();
    fullToolLatency[toolName] = await measure(executor, ids, toolName);
  }

  await new Promise((resolve) => setTimeout(resolve, 1_150));
  const idleWorkersAfterTimeout = workerPool.size;
  await workerPool.close();
  workerPool = undefined;
  const executionState = store.read((db) => db.prepare(`SELECT COUNT(*) AS count,
    COUNT(DISTINCT anchor_key) AS uniqueResourceGroups,
    SUM(CASE WHEN lifecycle_status='stopped' AND launch_status='closed' AND outcome='succeeded' THEN 1 ELSE 0 END) AS closedSucceeded,
    SUM(CASE WHEN e.outcome='succeeded' AND r.adopted_at IS NOT NULL AND r.spool_deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS adoptedAndCleaned
    FROM execution_instances e LEFT JOIN execution_receipts r ON r.execution_id=e.id`).get());
  const counts = executionState;
  await mutationWriteQueue.close({ rejectQueuedStreaming: false });
  mutationWriteQueue = undefined;
  mutationExecutor = undefined;
  store.close();
  store = undefined;
  const allP95Passed = Object.values(fullToolLatency).every((metric) => metric.summary.p95Ms < 350);
  const output = {
    schemaVersion: 1,
    date: new Date().toISOString(),
    host: {
      platform: process.platform, release: release(), distribution: (await readFile('/etc/os-release', 'utf8'))
        .match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] ?? null,
      architecture: process.arch, node: process.version, cpuCount: cpus().length, memoryGiB: totalmem() / 1024 ** 3,
      filesystem, workerEntry, engineBinary: BINARY, engineBinaryRuntimePath: ENGINE_BINARY,
    },
    dataset: { files: FILES, totalBytes: TOTAL_BYTES, readSampleBytes: 64 * 1024, globMatchesExpected: 100,
      grepSearchableFiles: 400, grepMarker: 'fixture-0399.txt' },
    method: { tools: TOOL_NAMES, warmupSamplesPerMetric: WARMUP, measuredSamplesPerMetric: SAMPLES, workerPoolSize: 1, workerIdleTimeoutMs: 1_000 },
    coldWorkerFirstExecutionMs,
    coldWorkerFirstExecutionPhases: coldFirstExecution.phases,
    fullToolLatency,
    invariants: {
      executionCount: counts.count,
      uniqueResourceGroupCount: counts.uniqueResourceGroups,
      closedSucceeded: counts.closedSucceeded,
      adoptedAndSpoolCleaned: counts.adoptedAndCleaned,
      idleWorkersAfterTimeout,
      engineCrossExecutionReuse: Number(counts.count) - Number(counts.uniqueResourceGroups),
    },
    targets: {
      perToolP95LimitMs: 350,
      allSelectedLatencyTargetsPassed: allP95Passed,
      workerRetiredAfterIdleTimeout: idleWorkersAfterTimeout === 0,
      everyExecutionClosedAndAdopted: Number(counts.closedSucceeded) === Number(counts.count)
        && Number(counts.adoptedAndCleaned) === Number(counts.count),
      engineCrossExecutionReuse: 0,
    },
    notMeasured: [
      'Gateway process idle RSS/CPU and event-loop delay',
      'queue wait, concurrent Gateway admission, Read-only production capability release',
      'concurrency 2/4, 1,000-sample release measurement, and 72-hour soak',
      ...((TOOL_NAMES.includes('write') || TOOL_NAMES.includes('edit'))
        ? ['live hard workspace-quota, mutation-headroom and control-plane capacity gates'] : []),
      ...(!TOOL_NAMES.includes('write') ? ['Write mutation execution'] : []),
      ...(!TOOL_NAMES.includes('edit') ? ['Edit mutation execution'] : []),
    ],
    interpretation: 'Measures selected native tools through Worker dispatch, Supervisor, Bubblewrap, Engine startup/operation, signed Receipt import/adoption, resource cleanup, and Worker lease release. Write/Edit use NativeMutationExecutor with deterministic successful quota/headroom/capacity fixtures; live hard quotas and capacity protection remain unmeasured. Uses direct authorized tool fixtures, so Provider latency and Gateway HTTP admission/queue time are excluded. This is a WSL spike, not release acceptance.',
  };
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, JSON.stringify(output, null, 2) + '\n');
  console.log(JSON.stringify({ outputPath, coldWorkerFirstExecutionMs, metrics: Object.fromEntries(
    Object.entries(fullToolLatency).map(([name, value]) => [name, { ...value.summary, phases: value.phaseSummary }])),
  invariants: output.invariants, targets: output.targets }, null, 2));
  if (!allP95Passed || idleWorkersAfterTimeout !== 0 || Number(counts.closedSucceeded) !== Number(counts.count)
    || Number(counts.adoptedAndCleaned) !== Number(counts.count) || Number(counts.count) !== Number(counts.uniqueResourceGroups)) {
    throw new Error('Full tool-chain benchmark did not meet one or more measured targets.');
  }
}

try {
  await main();
} finally {
  if (workerPool) await workerPool.close().catch(() => undefined);
  if (mutationWriteQueue) await mutationWriteQueue.close({ rejectQueuedStreaming: false }).catch(() => undefined);
  store?.close();
  await Promise.all([
    rm(dataDirectory, { recursive: true, force: true }),
    rm(workspace, { recursive: true, force: true }),
  ]);
}

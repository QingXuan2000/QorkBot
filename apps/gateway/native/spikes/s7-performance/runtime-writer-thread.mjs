import { cpus, homedir, release } from 'node:os';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const gatewayRoot = path.resolve(path.dirname(scriptPath), '../../../');
const WARMUP = 20;
const SAMPLES = 200;
const CONCURRENCY = [1, 2, 4];

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

function summary(values) {
  return {
    count: values.length,
    p50Ms: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    p99Ms: percentile(values, 0.99),
    maxMs: Math.max(...values),
  };
}

function settleAdmission(runtime, botId, runId) {
  const claimed = runtime.claimNext(botId);
  if (!claimed || claimed.runId !== runId) throw new Error(`Admission ${runId} was not the next Run claimed for ${botId}.`);
  runtime.settleRun({ runId, target: 'failed' });
}

async function createRuntime(dataDirectory, concurrency) {
  const [{ GatewayStore }, { BotRuntime }, { ModelRoutingCatalog }] = await Promise.all([
    import(pathToFileURL(path.join(gatewayRoot, 'dist/modules/store/sqlite-store.js')).href),
    import(pathToFileURL(path.join(gatewayRoot, 'dist/modules/runtime/bot-runtime.js')).href),
    import(pathToFileURL(path.join(gatewayRoot, 'dist/modules/model/routing-catalog.js')).href),
  ]);
  const store = await GatewayStore.open(dataDirectory);
  new ModelRoutingCatalog(store).ensureBootstrap('mock', 'default');
  const runtime = new BotRuntime(store, {
    authorizeAdministrator(principalId) {
      if (principalId !== 's7-runtime-admin') throw new Error('Administrator authorization failed.');
    },
  });
  const workspaceRoot = path.join(dataDirectory, 'workspaces');
  await mkdir(workspaceRoot, { recursive: true });
  for (let lane = 0; lane < concurrency; lane++) {
    const botId = `s7-runtime-${concurrency}-${lane}`;
    const principalId = `${botId}-client`;
    const workspacePath = path.join(workspaceRoot, botId);
    await mkdir(workspacePath, { recursive: true });
    store.transaction((db) => {
      db.prepare('INSERT INTO principals(id,type,name,scope,status,created_at) VALUES (?,?,?,?,?,?)')
        .run(principalId, 'user', `S7 Runtime Client ${lane}`, JSON.stringify({ roles: ['client'], botIds: [botId] }), 'active', Date.now());
    });
    runtime.createBot('s7-runtime-admin', {
      id: botId, name: `S7 Runtime ${concurrency}/${lane}`, workspacePath, model: 'default', permissionProfile: {},
    });
  }
  return { runtime, store };
}

if (!isMainThread) {
  if (workerData?.role !== 'runtime-writer' || typeof workerData.dataDirectory !== 'string'
    || !Number.isSafeInteger(workerData.concurrency) || workerData.concurrency < 1 || workerData.concurrency > 4) {
    throw new Error('Invalid Runtime writer worker configuration.');
  }
  const { runtime, store } = await createRuntime(workerData.dataDirectory, workerData.concurrency);
  const closeWorkerStore = () => {
    store.close();
    parentPort.postMessage({ type: 'stopped' });
  };
  parentPort.postMessage({ type: 'ready' });
  parentPort.on('message', (message) => {
    if (message?.type === 'stop') {
      closeWorkerStore();
      return;
    }
    if (message?.type === 'settle') {
      try {
        for (const item of message.runs) settleAdmission(runtime, item.botId, item.runId);
        parentPort.postMessage({ type: 'settled', id: message.id });
      } catch (error) {
        parentPort.postMessage({ type: 'failure', id: message.id,
          error: error instanceof Error ? { name: error.name, message: error.message } : { name: 'Error', message: String(error) } });
      }
      return;
    }
    if (message?.type !== 'admit') return;
    const started = process.hrtime.bigint();
    const queueWaitMs = Math.max(0, Date.now() - message.sentAtMs);
    try {
      const result = runtime.admitMessage(message.input);
      parentPort.postMessage({ type: 'result', id: message.id, result,
        queueWaitMs, operationMs: Number(process.hrtime.bigint() - started) / 1e6 });
    } catch (error) {
      parentPort.postMessage({ type: 'failure', id: message.id,
        error: error instanceof Error ? { name: error.name, message: error.message } : { name: 'Error', message: String(error) } });
    }
  });
} else {
  async function runCase(root, mode, concurrency) {
    const dataDirectory = await mkdtemp(path.join(root, `${mode}-${concurrency}-`));
    let runtime;
    let store;
    let worker;
    if (mode === 'main') {
      ({ runtime, store } = await createRuntime(dataDirectory, concurrency));
    } else {
      worker = new Worker(scriptPath, { workerData: { role: 'runtime-writer', dataDirectory, concurrency } });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Runtime writer worker did not become ready.')), 10_000);
        worker.once('message', (message) => {
          clearTimeout(timer);
          if (message?.type === 'ready') resolve();
          else reject(new Error('Runtime writer worker failed to initialize.'));
        });
        worker.once('error', (error) => { clearTimeout(timer); reject(error); });
      });
    }
    let requestId = 0;
    const pending = new Map();
    if (worker) worker.on('message', (message) => {
      if (message?.type === 'stopped') return;
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.type === 'failure') request.reject(Object.assign(new Error(message.error.message), { name: message.error.name }));
      else request.resolve(message);
    });
    const revisions = Array(concurrency).fill(1);
    const latency = [];
    const writerQueue = [];
    const operationTime = [];
    const delay = monitorEventLoopDelay({ resolution: 1 });
    delay.enable();
    await new Promise((resolve) => setImmediate(resolve));
    try {
      for (let wave = 0; wave < WARMUP + SAMPLES; wave++) {
        const operations = Array.from({ length: concurrency }, (_, lane) => {
          const botId = `s7-runtime-${concurrency}-${lane}`;
          const input = {
            principalId: `${botId}-client`, botId,
            idempotencyKey: `runtime-${mode}-${concurrency}-${lane}-${wave}`,
            expectedHistoryRevision: revisions[lane], content: `runtime admission ${mode} wave ${wave}`,
          };
          const sentNs = process.hrtime.bigint();
          if (!worker) {
            const startedNs = process.hrtime.bigint();
            const result = runtime.admitMessage(input);
            const completedNs = process.hrtime.bigint();
            return Promise.resolve({ lane, result, sentNs, completedNs, queueWaitMs: 0,
              operationMs: Number(completedNs - startedNs) / 1e6 });
          }
          const id = ++requestId;
          const response = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
          worker.postMessage({ type: 'admit', id, input, sentAtMs: Date.now() });
          return response.then((message) => ({ lane, result: message.result, sentNs,
            completedNs: process.hrtime.bigint(), queueWaitMs: message.queueWaitMs, operationMs: message.operationMs }));
        });
        const results = await Promise.all(operations);
        await new Promise((resolve) => setImmediate(resolve));
        for (const result of results) {
          revisions[result.lane] = result.result.admissionSequence + 1;
          if (wave < WARMUP) continue;
          latency.push(Number(result.completedNs - result.sentNs) / 1e6);
          writerQueue.push(result.queueWaitMs);
          operationTime.push(result.operationMs);
        }
        if (worker) {
          const id = ++requestId;
          const settled = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
          worker.postMessage({ type: 'settle', id, runs: results.map(({ lane, result }) => ({
            botId: `s7-runtime-${concurrency}-${lane}`, runId: result.runId,
          })) });
          await settled;
        } else {
          for (const { lane, result } of results) settleAdmission(runtime, `s7-runtime-${concurrency}-${lane}`, result.runId);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    } finally {
      delay.disable();
      if (worker) {
        const stopped = new Promise((resolve) => worker.once('message', (message) => { if (message?.type === 'stopped') resolve(); }));
        worker.postMessage({ type: 'stop' });
        await stopped;
        await worker.terminate();
        const { GatewayStore } = await import(pathToFileURL(path.join(gatewayRoot, 'dist/modules/store/sqlite-store.js')).href);
        store = await GatewayStore.open(dataDirectory);
      }
      const persistedRuns = Number(store.read((db) => db.prepare("SELECT count(*) AS count FROM runs WHERE status='failed'").get()?.count ?? 0));
      store.close();
      if (persistedRuns !== (WARMUP + SAMPLES) * concurrency) {
        throw new Error(`${mode}/${concurrency}: expected ${(WARMUP + SAMPLES) * concurrency} settled Runs, got ${persistedRuns}.`);
      }
    }
    await rm(dataDirectory, { recursive: true, force: true });
    return {
      mode, concurrency, requests: SAMPLES * concurrency,
      eventLoopDelayMs: { p95: Number(delay.percentile(95)) / 1e6, p99: Number(delay.percentile(99)) / 1e6, max: Number(delay.max) / 1e6 },
      requestLatencyMs: summary(latency), writerQueueWaitMs: summary(writerQueue),
      runtimeOperationMs: summary(operationTime), persistedRuns: (WARMUP + SAMPLES) * concurrency,
    };
  }

  async function main() {
    if (process.platform !== 'linux') throw new Error('Runtime writer spike requires Linux.');
    if (execFileSync('/usr/bin/findmnt', ['-T', homedir(), '-no', 'FSTYPE'], { encoding: 'utf8' }).trim() !== 'ext4') {
      throw new Error('Runtime writer spike requires an ext4 Linux home filesystem.');
    }
    const outputPath = path.resolve(process.argv[2] ?? path.join(path.dirname(scriptPath), 'results-wsl-runtime-writer-thread.json'));
    const root = await mkdtemp(path.join(homedir(), '.qorkbot-s7-runtime-writer-'));
    try {
      const results = [];
      for (const concurrency of CONCURRENCY) {
        results.push(await runCase(root, 'main', concurrency));
        results.push(await runCase(root, 'worker', concurrency));
      }
      const output = {
        schemaVersion: 1, startedAt: new Date().toISOString(),
        host: { release: release(), node: process.version, cpuCount: cpus().length },
        method: { warmupWaves: WARMUP, measuredWaves: SAMPLES, concurrency: CONCURRENCY,
          gatewaySchema: 'actual GatewayStore migrations and BotRuntime.admitMessage; distinct Bot and Principal per lane',
          transaction: 'GatewayStore transaction, WAL, synchronous=FULL, ownership invariant, Run and message snapshots, storage reservation, idempotency record, event commit; each wave then claims and settles its Run to preserve bounded queue behavior',
          worker: 'one GatewayStore and BotRuntime instance in one Worker Thread; message returns after Runtime transaction commit; no HTTP, AgentLoop, or Provider' },
        results,
      };
      await mkdir(path.dirname(outputPath), { recursive: true });
      await writeFile(outputPath, JSON.stringify(output, null, 2) + '\n');
      console.log(JSON.stringify({ outputPath, results }, null, 2));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  await main();
}

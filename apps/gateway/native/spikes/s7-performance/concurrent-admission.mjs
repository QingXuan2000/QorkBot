import { createHash, randomUUID } from 'node:crypto';
import { fork, execFileSync } from 'node:child_process';
import { cpus, homedir, release, totalmem } from 'node:os';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GatewayStore } from '../../../src/modules/store/sqlite-store.ts';
import { BotRuntime } from '../../../src/modules/runtime/bot-runtime.ts';
import { ModelRoutingCatalog } from '../../../src/modules/model/routing-catalog.ts';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const gatewayRoot = path.resolve(scriptDir, '../../../');
const childScript = path.join(scriptDir, 'admission-gateway-child.mjs');
const outputPath = path.resolve(process.argv[2] ?? path.join(scriptDir, `results-wsl-concurrent-admission-${new Date().toISOString().slice(0, 10)}.json`));
const WARMUP = Number(process.env.QORKBOT_S7_ADMISSION_WARMUP ?? 20);
const SAMPLES = Number(process.env.QORKBOT_S7_ADMISSION_SAMPLES ?? 200);
const CONCURRENCY = [1, 2, 4];
const dataDirectory = await mkdtemp(path.join(homedir(), '.qorkbot-s7-admission-data-'));
const workspaceRoot = path.join(dataDirectory, 'workspaces');
const clientKeys = new Map();
const claimWaitMs = new Map();
let observer;
let child;
let childRequestId = 0;
let childOutput = '';
const pendingRequests = new Map();

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: values.length,
    minMs: sorted[0],
    p50Ms: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    p99Ms: percentile(values, 0.99),
    maxMs: sorted.at(-1),
    meanMs: values.reduce((sum, value) => sum + value, 0) / values.length,
  };
}

async function findPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function seedGateway() {
  await mkdir(workspaceRoot, { recursive: true });
  const store = await GatewayStore.open(dataDirectory);
  const routing = new ModelRoutingCatalog(store);
  store.transaction((db) => routing.syncConfiguredProviderInTransaction(db, {
    id: 'mock', name: 'Mock', protocol: 'mock', baseUrl: 'mock://local', credentialRef: null, priority: 100,
    models: [{ upstreamModelId: 'default', capabilities: ['text', 'streaming'] }],
    defaultModelId: 'default', isDefault: true, modelsDiscovered: false,
  }));
  const runtime = new BotRuntime(store, { authorizeAdministrator: (id) => {
    if (id !== 's7-admission-admin') throw new Error('not_admin');
  } });
  const now = Date.now();
  store.transaction((db) => {
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('s7-admission-admin','user','S7 Admin','{}','active',?)").run(now);
  });
  for (const size of CONCURRENCY) {
    for (let lane = 0; lane < size; lane++) {
      const botId = `s7-concurrency-${size}-bot-${lane}`;
      const principalId = `s7-concurrency-${size}-client-${lane}`;
      const key = `s7-concurrency-${randomUUID()}-${randomUUID()}`;
      const workspacePath = path.join(workspaceRoot, botId);
      await mkdir(workspacePath, { recursive: true });
      store.transaction((db) => {
        db.prepare('INSERT INTO principals(id,type,name,scope,status,created_at) VALUES (?,?,?,?,?,?)')
          .run(principalId, 'user', `S7 Client ${lane}`, JSON.stringify({ roles: ['client'], botIds: [botId] }), 'active', Date.now());
        db.prepare("INSERT INTO api_keys(id,principal_id,key_hash,status) VALUES (?, ?, ?,'active')")
          .run(randomUUID(), principalId, createHash('sha256').update(key).digest('hex'));
      });
      store.transaction((db) => runtime.createBotInTransaction(db, 's7-admission-admin', {
        id: botId, name: `S7 Concurrency Bot ${size}/${lane}`, workspacePath, model: 'default', permissionProfile: {},
      }));
      clientKeys.set(botId, key);
    }
  }
  store.close();
}

function sendChildRequest(type) {
  if (!child || !child.connected) throw new Error(`Gateway child is not connected while sending ${type}.`);
  const requestId = ++childRequestId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      reject(new Error(`Gateway child ${type} request timed out. ${childOutput}`));
    }, 10_000);
    pendingRequests.set(requestId, { resolve, reject, timer });
    child.send({ type, requestId });
  });
}

async function startGatewayChild(port) {
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Gateway child did not become ready. ${childOutput}`)), 15_000);
    child = fork(childScript, [], {
      cwd: gatewayRoot,
      env: { ...process.env, QORKBOT_S7_ADMISSION_PORT: String(port), QORKBOT_S7_ADMISSION_DATA_DIR: dataDirectory },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { childOutput += chunk; });
    child.on('message', (message) => {
      if (message?.type === 'ready') {
        clearTimeout(timer);
        resolve(message.address);
      } else if (message?.type === 'claim') {
        claimWaitMs.set(message.runId, message.queueWaitMs);
      } else if (message?.type === 'command_error') {
        childOutput += `${JSON.stringify(message)}\n`;
      } else if (message?.type === 'response') {
        const request = pendingRequests.get(message.requestId);
        if (request) {
          clearTimeout(request.timer);
          pendingRequests.delete(message.requestId);
          request.resolve(message.payload);
        }
      } else if (message?.type === 'fatal') {
        clearTimeout(timer);
        reject(new Error(`Gateway child failed: ${message.error}`));
      }
    });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code, signal) => {
      if (code !== 0) reject(new Error(`Gateway child exited (code=${code}, signal=${signal}). ${childOutput}`));
    });
  });
  return ready;
}

async function processRssMiB(pid) {
  const status = await readFile(`/proc/${pid}/status`, 'utf8');
  const residentKiB = Number(status.match(/^VmRSS:\s+(\d+)\s+kB$/m)?.[1]);
  if (!Number.isFinite(residentKiB)) throw new Error(`Unable to read Gateway RSS from /proc/${pid}/status.`);
  return residentKiB / 1024;
}

async function waitForCompletion(runIds) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const placeholders = runIds.map(() => '?').join(',');
    const rows = observer.read((db) => db.prepare(`SELECT id,status FROM runs WHERE id IN (${placeholders})`).all(...runIds));
    if (rows.length === runIds.length && rows.every((row) => row.status === 'completed')) return;
    const failed = rows.filter((row) => row.status !== 'queued' && row.status !== 'running' && row.status !== 'completed');
    if (failed.length) throw new Error(`A measured Run did not complete successfully: ${JSON.stringify(failed)}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const placeholders = runIds.map(() => '?').join(',');
  const finalRows = observer.read((db) => db.prepare(`SELECT id,status FROM runs WHERE id IN (${placeholders})`).all(...runIds));
  throw new Error(`Timed out waiting for Runs to complete: ${JSON.stringify(finalRows)}; child=${childOutput}`);
}

async function runWave(port, bots, wave) {
  const requests = bots.map(async (botId) => {
    const started = process.hrtime.bigint();
    const historyRevision = observer.read((db) => Number(db.prepare('SELECT history_revision FROM bots WHERE id=?').get(botId)?.history_revision));
    const response = await fetch(`http://127.0.0.1:${port}/api/bots/${botId}/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${clientKeys.get(botId)}`,
        'content-type': 'application/json',
        'idempotency-key': `s7-${botId}-${wave}`,
      },
      body: JSON.stringify({ content: `s7 admission benchmark wave ${wave}`, expectedHistoryRevision: historyRevision }),
    });
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    const payload = await response.json();
    if (response.status !== 202 || payload.status !== 'queued' || payload.replayed !== false) {
      throw new Error(`Admission failed with HTTP ${response.status}: ${JSON.stringify(payload)}`);
    }
    return { runId: payload.runId, elapsedMs, started };
  });
  const submitted = await Promise.all(requests);
  const batchStarted = submitted.reduce((earliest, item) => item.started < earliest ? item.started : earliest, submitted[0].started);
  const batchAdmissionMs = Number(process.hrtime.bigint() - batchStarted) / 1e6;
  await waitForCompletion(submitted.map((item) => item.runId));
  const queueWaitMs = submitted.map(({ runId }) => {
    const elapsed = claimWaitMs.get(runId);
    if (elapsed === undefined) throw new Error(`Missing claim timing for Run ${runId}`);
    return elapsed;
  });
  const completionMs = Number(process.hrtime.bigint() - batchStarted) / 1e6;
  return { admissionLatencyMs: submitted.map((item) => item.elapsedMs), batchAdmissionMs, queueWaitMs, completionMs };
}

async function measureConcurrency(port, size, gatewayPid) {
  const bots = Array.from({ length: size }, (_, lane) => `s7-concurrency-${size}-bot-${lane}`);
  await sendChildRequest('measure_start');
  let maxRssMiB = await processRssMiB(gatewayPid);
  let rssPolling = true;
  const rssSampler = setInterval(() => {
    if (!rssPolling) return;
    void processRssMiB(gatewayPid).then((value) => { maxRssMiB = Math.max(maxRssMiB, value); }).catch(() => undefined);
  }, 100);

  const admissionLatencyMs = [];
  const queueWaitMs = [];
  const batchAdmissionMs = [];
  const completionMs = [];
  try {
    for (let wave = 0; wave < WARMUP + SAMPLES; wave++) {
      const result = await runWave(port, bots, wave);
      if (wave < WARMUP) continue;
      admissionLatencyMs.push(...result.admissionLatencyMs);
      queueWaitMs.push(...result.queueWaitMs);
      batchAdmissionMs.push(result.batchAdmissionMs);
      completionMs.push(result.completionMs);
    }
  } finally {
    rssPolling = false;
    clearInterval(rssSampler);
  }
  maxRssMiB = Math.max(maxRssMiB, await processRssMiB(gatewayPid));
  const gatewayMetrics = await sendChildRequest('measure_stop');
  const gatewayTimingSummary = Object.fromEntries(Object.entries(gatewayMetrics.timingSamples ?? {})
    .map(([name, values]) => [name, summarize(values)]));
  return {
    concurrency: size,
    warmupWaves: WARMUP,
    measuredWaves: SAMPLES,
    requests: SAMPLES * size,
    admissionLatencyMs: summarize(admissionLatencyMs),
    batchAdmissionMs: summarize(batchAdmissionMs),
    admissionToClaimQueueWaitMs: summarize(queueWaitMs),
    completionFromBatchStartMs: summarize(completionMs),
    gatewayProcessCpu: gatewayMetrics.cpu,
    gatewayProcessEventLoopDelayMs: gatewayMetrics.eventLoopDelayMs,
    gatewayProcessMaxRssMiB: maxRssMiB,
    gatewaySyncPhaseTimingsMs: gatewayTimingSummary,
    gatewaySyncPhaseSamplesMs: gatewayMetrics.timingSamples,
    rawSamplesMs: {
      admissionLatency: admissionLatencyMs,
      batchAdmission: batchAdmissionMs,
      admissionToClaimQueueWait: queueWaitMs,
      completionFromBatchStart: completionMs,
    },
    elapsedMs: gatewayMetrics.elapsedMs,
  };
}

async function main() {
  if (process.platform !== 'linux') throw new Error('Gateway Admission benchmark requires Linux.');
  if (!Number.isSafeInteger(WARMUP) || WARMUP < 0 || !Number.isSafeInteger(SAMPLES) || SAMPLES < 1) {
    throw new Error('Warmup and sample counts must be non-negative/positive integers.');
  }
  const dataFilesystem = execFileSync('/usr/bin/findmnt', ['-T', homedir(), '-no', 'FSTYPE'], { encoding: 'utf8' }).trim();
  if (dataFilesystem !== 'ext4') throw new Error(`Gateway Admission benchmark requires ext4 home; found ${dataFilesystem}.`);
  await seedGateway();
  const port = await findPort();
  const address = await startGatewayChild(port);
  if (!child.pid) throw new Error('Gateway child did not expose a process ID.');
  if (address.port !== port) throw new Error(`Gateway child bound unexpected port ${address.port}.`);
  observer = await GatewayStore.openReadOnly(dataDirectory);
  const readyResponse = await fetch(`http://127.0.0.1:${port}/health/ready`);
  if (!readyResponse.ok) throw new Error(`Gateway readiness returned HTTP ${readyResponse.status}.`);

  const results = [];
  for (const size of CONCURRENCY) results.push(await measureConcurrency(port, size, child.pid));
  const output = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    host: {
      platform: process.platform, release: release(),
      distribution: (await readFile('/etc/os-release', 'utf8')).match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] ?? null,
      architecture: process.arch, node: process.version, cpuCount: cpus().length, memoryGiB: totalmem() / 1024 ** 3,
      filesystem: dataFilesystem,
    },
    method: {
      warmupWaves: WARMUP, measuredWaves: SAMPLES, concurrency: CONCURRENCY,
      admissionTransport: 'real HTTP API; independent Bot/Principal per concurrent lane; external load-generator process',
      provider: 'in-process deterministic mock; no network or billing',
      queueWait: 'Gateway monotonic duration from admitMessage transaction return to claimNext transaction return',
      gatewayProcessMetrics: 'measured inside isolated Gateway child; RSS read from /proc by external parent',
      noBacklogBetweenWaves: true,
    },
    results,
    notMeasured: [
      'Provider network/model latency', 'Native Worker/Supervisor/Engine tool path',
      'multiple concurrent Requests to one Bot (same-History revision intentionally races)',
      'reference 4-core/8-GiB host', '72-hour soak',
    ],
  };
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, JSON.stringify(output, null, 2) + '\n');
  console.log(JSON.stringify({ outputPath, results: results.map(({ gatewaySyncPhaseSamplesMs, rawSamplesMs, ...summary }) => summary) }, null, 2));
}

try {
  await main();
} finally {
  if (child?.connected) {
    try { await sendChildRequest('stop'); } catch { child.kill('SIGTERM'); }
  }
  if (observer) observer.close();
  await rm(dataDirectory, { recursive: true, force: true });
}

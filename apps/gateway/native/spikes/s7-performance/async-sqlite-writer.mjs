import { DatabaseSync } from 'node:sqlite';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { cpus, homedir } from 'node:os';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WARMUP = 20;
const SAMPLES = 200;
const CONCURRENCY = [1, 2, 4];
const scriptPath = fileURLToPath(import.meta.url);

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

function executeWrite(database, value) {
  database.exec('BEGIN IMMEDIATE');
  try {
    database.prepare('UPDATE state SET value=value+1 WHERE id=1').run();
    database.prepare('INSERT INTO events(value) VALUES (?)').run(value);
    database.exec('COMMIT');
  } catch (error) {
    if (database.isTransaction) database.exec('ROLLBACK');
    throw error;
  }
}

if (!isMainThread) {
  if (workerData?.role !== 'writer' || typeof workerData.databasePath !== 'string') throw new Error('Invalid SQLite writer worker configuration.');
  const database = new DatabaseSync(workerData.databasePath, { timeout: 3_000 });
  database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;');
  if (String(Object.values(database.prepare('PRAGMA journal_mode=WAL').get())[0]).toLowerCase() !== 'wal') {
    throw new Error('SQLite writer worker could not enable WAL.');
  }
  parentPort.on('message', (message) => {
    if (message?.type === 'stop') {
      database.close();
      parentPort.postMessage({ type: 'stopped' });
      return;
    }
    const started = process.hrtime.bigint();
    try {
      executeWrite(database, message.value);
      parentPort.postMessage({ type: 'result', id: message.id, startedNs: started.toString(), completedNs: process.hrtime.bigint().toString() });
    } catch (error) {
      parentPort.postMessage({ type: 'failure', id: message.id, error: error instanceof Error ? error.message : String(error) });
    }
  });
} else {
  async function createDatabase(directory, name) {
    const databasePath = path.join(directory, `${name}.db`);
    const database = new DatabaseSync(databasePath, { timeout: 3_000 });
    database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;');
    if (String(Object.values(database.prepare('PRAGMA journal_mode=WAL').get())[0]).toLowerCase() !== 'wal') {
      throw new Error('SQLite benchmark could not enable WAL.');
    }
    database.exec('CREATE TABLE state(id INTEGER PRIMARY KEY, value INTEGER NOT NULL) STRICT; INSERT INTO state VALUES(1,0); CREATE TABLE events(id INTEGER PRIMARY KEY, value INTEGER NOT NULL) STRICT;');
    return { databasePath, database };
  }

  async function runCase(directory, mode, concurrency) {
    const { databasePath, database } = await createDatabase(directory, `${mode}-${concurrency}`);
    let worker;
    if (mode === 'worker') worker = new Worker(scriptPath, { workerData: { role: 'writer', databasePath } });
    let requestId = 0;
    const pending = new Map();
    if (worker) worker.on('message', (message) => {
      if (message?.type === 'stopped') return;
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.type === 'failure') request.reject(new Error(message.error));
      else request.resolve(message);
    });
    const latency = [];
    const queueWait = [];
    const transaction = [];
    let committedEvents = 0;
    const delay = monitorEventLoopDelay({ resolution: 1 });
    delay.enable();
    await new Promise((resolve) => setImmediate(resolve));
    try {
      for (let wave = 0; wave < WARMUP + SAMPLES; wave++) {
        const startedAt = process.hrtime.bigint();
        const operations = Array.from({ length: concurrency }, (_, lane) => {
          const value = wave * concurrency + lane;
          if (!worker) {
            const started = process.hrtime.bigint();
            executeWrite(database, value);
            const completed = process.hrtime.bigint();
            return Promise.resolve({ sentNs: started, startedNs: started, completedNs: completed });
          }
          const id = ++requestId;
          const sentNs = process.hrtime.bigint();
          const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
          worker.postMessage({ type: 'write', id, value });
          return result.then((message) => ({ sentNs, startedNs: BigInt(message.startedNs), completedNs: BigInt(message.completedNs) }));
        });
        const results = await Promise.all(operations);
        await new Promise((resolve) => setImmediate(resolve));
        if (wave < WARMUP) continue;
        for (const result of results) {
          latency.push(Number(result.completedNs - result.sentNs) / 1e6);
          queueWait.push(Number(result.startedNs - result.sentNs) / 1e6);
          transaction.push(Number(result.completedNs - result.startedNs) / 1e6);
        }
        if (!Number.isFinite(Number(process.hrtime.bigint() - startedAt))) throw new Error('Invalid monotonic benchmark clock.');
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    } finally {
      delay.disable();
      committedEvents = Number(database.prepare('SELECT count(*) AS count FROM events').get()?.count ?? 0);
      if (worker) {
        const stopped = new Promise((resolve) => worker.once('message', (message) => { if (message?.type === 'stopped') resolve(); }));
        worker.postMessage({ type: 'stop' });
        await stopped;
        await worker.terminate();
      }
      database.close();
      if (committedEvents !== (WARMUP + SAMPLES) * concurrency) throw new Error(`${mode}/${concurrency}: expected ${(WARMUP + SAMPLES) * concurrency} committed events, got ${committedEvents}.`);
    }
    return {
      concurrency, requests: SAMPLES * concurrency,
      eventLoopDelayMs: { p95: Number(delay.percentile(95)) / 1e6, p99: Number(delay.percentile(99)) / 1e6, max: Number(delay.max) / 1e6 },
      requestLatencyMs: summary(latency), writerQueueWaitMs: summary(queueWait),
      transactionDurationMs: summary(transaction),
      committedEvents,
    };
  }

  async function main() {
    if (process.platform !== 'linux') throw new Error('Async SQLite writer spike requires Linux.');
    if (execFileSync('/usr/bin/findmnt', ['-T', homedir(), '-no', 'FSTYPE'], { encoding: 'utf8' }).trim() !== 'ext4') {
      throw new Error('Async SQLite writer spike requires an ext4 Linux home for its fixture data.');
    }
    const directory = await mkdtemp(path.join(homedir(), '.qorkbot-s7-writer-'));
    const outputPath = path.resolve(process.argv[2] ?? path.join(path.dirname(scriptPath), 'results-wsl-async-sqlite-writer.json'));
    try {
      const results = [];
      for (const concurrency of CONCURRENCY) {
        results.push(await runCase(directory, 'main', concurrency));
        results.push(await runCase(directory, 'worker', concurrency));
      }
      const output = {
        schemaVersion: 1, startedAt: new Date().toISOString(),
        host: { release: (await import('node:os')).release(), node: process.version, cpuCount: cpus().length },
        method: { warmupWaves: WARMUP, measuredWaves: SAMPLES, concurrency: CONCURRENCY,
          journalMode: 'WAL', synchronous: 'FULL', workload: 'BEGIN IMMEDIATE; update state; insert event; COMMIT',
          mainVsDedicatedWorker: 'single logical SQLite writer; worker variant sends each durable commit by Worker Thread IPC; no production Gateway code or schema changes' },
        results,
      };
      await mkdir(path.dirname(outputPath), { recursive: true });
      await writeFile(outputPath, JSON.stringify(output, null, 2) + '\n');
      console.log(JSON.stringify({ outputPath, results }, null, 2));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  await main();
}

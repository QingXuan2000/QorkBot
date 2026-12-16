import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdir, readFile, rename, mkdir, open, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const WARMUP = 20;
const SAMPLES = 200;
const DATASET_FILES = 1000;
const SMALL_FILE_BYTES = 16 * 1024;
const LARGE_FILE_BYTES = 32 * 1024;
const DATASET_TOTAL_BYTES = 16 * 1024 * 1024;
const NEEDLE = Buffer.from('QORKBOT_S7_SYNTHETIC_NEEDLE');

function transactionWorker() {
  const db = new DatabaseSync(workerData.database);
  db.exec('PRAGMA busy_timeout = 10000; PRAGMA synchronous = FULL;');
  const update = db.prepare('UPDATE counter SET value = value + 1 WHERE id = 1');
  const insert = db.prepare('INSERT INTO events(marker) VALUES (?)');
  const run = (index) => {
    const start = process.hrtime.bigint();
    db.exec('BEGIN IMMEDIATE');
    try {
      update.run();
      insert.run(index);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    return Number(process.hrtime.bigint() - start) / 1e6;
  };
  for (let i = 0; i < WARMUP; i++) run(-i - 1);
  const barrier = new Int32Array(workerData.barrier);
  Atomics.add(barrier, 0, 1);
  Atomics.notify(barrier, 0);
  while (Atomics.load(barrier, 1) === 0) Atomics.wait(barrier, 1, 0);
  const samples = [];
  for (let i = 0; i < workerData.samples; i++) samples.push(run(i + workerData.offset));
  db.close();
  parentPort.postMessage(samples);
}

if (!isMainThread) {
  transactionWorker();
} else {
  const stateDir = path.resolve(process.argv[2]);
  const resultPath = path.resolve(process.argv[3]);
  const fixture = path.join(stateDir, 'dataset');
  const dbPath = path.join(stateDir, 'sqlite-benchmark.db');
  const mutationPath = path.join(stateDir, 'mutation.txt');
  const enginePath = '/tmp/qorkbot-native-toolchain/target/release/qorkbot-engine';

  const percentile = (values, p) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
  };
  const summary = (values) => ({
    count: values.length,
    minMs: Math.min(...values),
    medianMs: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    p99Ms: percentile(values, 0.99),
    maxMs: Math.max(...values),
    over20ms: values.filter((value) => value > 20).length,
    meanMs: values.reduce((sum, value) => sum + value, 0) / values.length,
  });
  const measure = async (operation, warmup = WARMUP) => {
    for (let i = 0; i < warmup; i++) await operation(i);
    const samples = [];
    for (let i = 0; i < SAMPLES; i++) {
      const start = process.hrtime.bigint();
      await operation(i);
      samples.push(Number(process.hrtime.bigint() - start) / 1e6);
    }
    return { summary: summary(samples), samplesMs: samples };
  };
  const fsyncDirectory = async (directory) => {
    const handle = await open(directory, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  };
  const atomicReplace = async (target, bytes) => {
    const directory = path.dirname(target);
    const temporary = path.join(directory, '.' + path.basename(target) + '.' + randomUUID() + '.tmp');
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
    await fsyncDirectory(directory);
  };
  const ensureDataset = async () => {
    await mkdir(fixture, { recursive: true, mode: 0o700 });
    const names = Array.from({ length: DATASET_FILES }, (_, index) => 'fixture-' + String(index).padStart(4, '0') + '.txt');
    for (let i = 0; i < names.length; i++) {
      const size = i < 24 ? LARGE_FILE_BYTES : SMALL_FILE_BYTES;
      const content = Buffer.alloc(size, 0x61);
      const bytes = Buffer.from(content);
      if (i === DATASET_FILES - 1) NEEDLE.copy(bytes, 4096);
      await writeFile(path.join(fixture, names[i]), bytes, { mode: 0o600 });
    }
    const datasetBytes = names.reduce((total, name, index) =>
      total + (index < 24 ? LARGE_FILE_BYTES : SMALL_FILE_BYTES), 0);
    if (datasetBytes !== DATASET_TOTAL_BYTES) throw new Error('Dataset size mismatch: ' + datasetBytes);
    await writeFile(mutationPath, Buffer.alloc(4096, 0x30));
    return names;
  };
  const runSqlite = async (concurrency) => {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    db.exec('CREATE TABLE IF NOT EXISTS counter(id INTEGER PRIMARY KEY, value INTEGER NOT NULL);');
    db.exec('CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, marker INTEGER NOT NULL);');
    db.exec('INSERT OR IGNORE INTO counter(id, value) VALUES (1, 0); DELETE FROM events; UPDATE counter SET value = 0 WHERE id = 1;');
    const mode = db.prepare('PRAGMA journal_mode').get().journal_mode;
    db.close();
    const quotient = Math.floor(SAMPLES / concurrency);
    const remainder = SAMPLES % concurrency;
    let offset = 0;
    const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
    const workers = [];
    for (let i = 0; i < concurrency; i++) {
      const samples = quotient + (i < remainder ? 1 : 0);
      const worker = new Worker(new URL(import.meta.url), { workerData: { database: dbPath, samples, offset, barrier } });
      offset += samples;
      workers.push(worker);
    }
    const barrierView = new Int32Array(barrier);
    while (Atomics.load(barrierView, 0) < concurrency) Atomics.wait(barrierView, 0, Atomics.load(barrierView, 0));
    const reset = new DatabaseSync(dbPath);
    reset.exec('DELETE FROM events; UPDATE counter SET value = 0 WHERE id = 1;');
    reset.close();
    Atomics.store(barrierView, 1, 1);
    Atomics.notify(barrierView, 1);
    const all = await Promise.all(workers.map(async (worker) => {
      const [samples] = await once(worker, 'message');
      await once(worker, 'exit');
      return samples;
    }));
    const flat = all.flat();
    const verify = new DatabaseSync(dbPath);
    const rows = verify.prepare('SELECT value FROM counter WHERE id = 1').get().value;
    const events = verify.prepare('SELECT count(*) AS count FROM events').get().count;
    verify.close();
    if (rows !== SAMPLES || events !== SAMPLES) throw new Error('SQLite row invariant failed: ' + rows + '/' + events);
    return { journalMode: mode, concurrency, summary: summary(flat), samplesMs: flat, rowsCommitted: rows };
  };

  const run = async () => {
    await rm(stateDir, { recursive: true, force: true });
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const names = await ensureDataset();
    const files = names.map((name) => path.join(fixture, name));
    const read = await measure(async () => {
      const chunks = await Promise.all(files.slice(24, 28).map((file) => readFile(file)));
      if (chunks.reduce((size, chunk) => size + chunk.length, 0) !== 64 * 1024) throw new Error('Read sample size mismatch');
    });
    const glob = await measure(async () => {
      const entries = await readdir(fixture);
      if (entries.filter((name) => /^fixture-\d{4}\.txt$/.test(name)).length !== DATASET_FILES) {
        throw new Error('Glob fixture count mismatch');
      }
    });
    const grep = await measure(async () => {
      const chunks = await Promise.all(files.map((file) => readFile(file)));
      if (!chunks.some((bytes) => bytes.includes(NEEDLE))) throw new Error('Synthetic grep needle missing');
    });
    const write = await measure(async (i) => atomicReplace(mutationPath, Buffer.alloc(4096, 0x40 + (i % 16))));
    const edit = await measure(async (i) => {
      const current = await readFile(mutationPath);
      current.writeUInt32LE(i, 0);
      await atomicReplace(mutationPath, current);
    });
    const sqlite = [];
    for (const concurrency of [1, 2, 4]) sqlite.push(await runSqlite(concurrency));

    let engineStartup = { available: false, reason: 'release_engine_binary_missing' };
    const engineExists = await (await import('node:fs/promises')).stat(enginePath).then(() => true, () => false);
    if (process.platform === 'linux' && engineExists) {
      engineStartup = await measure(() => {
        const result = spawnSync(enginePath, [], { input: '', encoding: 'utf8', timeout: 5000 });
        if (result.status !== 0 || !result.stdout.startsWith('{"protocolVersion":1,"type":"engine.ready"}')) {
          throw new Error('Engine startup failed: status=' + result.status + ' stderr=' + result.stderr);
        }
      });
    }

    const memory = (await readFile('/proc/meminfo', 'utf8').catch(() => '')).match(/^MemTotal:\s+(\d+) kB/m);
    const output = {
      schemaVersion: 1,
      date: new Date().toISOString(),
      host: {
        platform: process.platform,
        release: os.release(),
        distribution: (await readFile('/etc/os-release', 'utf8').catch(() => '')).match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] ?? null,
        architecture: os.arch(),
        node: process.version,
        cpuCount: os.cpus().length,
        memoryGiB: memory ? Number(memory[1]) / 1024 / 1024 : null,
        filesystem: 'WSL Linux ext4 home filesystem',
      },
      dataset: { files: DATASET_FILES, totalBytes: DATASET_TOTAL_BYTES, fileSizeDistribution: { files16KiB: 976, files32KiB: 24 }, readSampleBytes: 64 * 1024 },
      method: { warmupSamplesPerMetric: WARMUP, measuredSamplesPerMetric: SAMPLES, concurrency: [1, 2, 4] },
      rawMicrobenchmarks: {
        warmRead64KiB: read,
        warmGlob1000Files: glob,
        warmGrep16MiB: grep,
        atomicWrite4KiB: write,
        atomicEdit4KiB: edit,
        nodeSqliteWalFullSyncCriticalPair: sqlite,
        engineColdProtocolStartup: engineStartup,
      },
      notMeasured: [
        'production Worker cold start or warm reuse (Worker lifecycle not yet wired to Runtime)',
        'full Read/Glob/Grep Worker-Sandbox-Engine-Receipt-Result path',
        'production Write/Edit and Bash tool latency (native backend remains unavailable)',
        'Gateway idle RSS/CPU, event loop delay, queue wait, resource cleanup, 72-hour soak',
      ],
      interpretation: 'Filesystem and SQLite figures are local primitive/microbenchmark baselines. They are not production tool latency or release acceptance.',
    };
    await writeFile(resultPath, JSON.stringify(output, null, 2) + '\n');
    console.log(JSON.stringify({
      resultPath,
      filesystem: output.host.filesystem,
      metrics: Object.fromEntries(Object.entries(output.rawMicrobenchmarks).map(([key, value]) => [
        key,
        Array.isArray(value) ? value.map((entry) => ({ concurrency: entry.concurrency, ...entry.summary }))
          : value.summary ?? value,
      ])),
      notMeasured: output.notMeasured,
    }, null, 2));
  };

  run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

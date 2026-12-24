import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';

const supportedTools = ['read', 'glob', 'grep', 'write', 'edit', 'bash'];
const valid = n => Number.isFinite(n) && n >= 0;
const MIN_DATABASE_GROWTH_OBSERVATION_MS = 600_000;
const EXECUTOR_P95_LIMIT_MS = 350;
const HTTP_P95_LIMIT_MS = 850;
const EVENT_LOOP_P95_LIMIT_MS = 20;

export function verifySoak(text) {
  const records = text.trim().split('\n').map(line => JSON.parse(line));
  const start = records.shift();
  const end = records.pop();
  assert(start?.type === 'start' && Number.isSafeInteger(start.seconds) && start.seconds > 0, 'Invalid start');
  const tools = start.tools ?? ['read', 'glob', 'grep'];
  assert(Array.isArray(tools) && tools.length > 0 && new Set(tools).size === tools.length
    && tools.every((tool) => typeof tool === 'string' && supportedTools.includes(tool)), 'Invalid tool selection');
  assert([1, 2, 4].includes(start.concurrency) && start.mockProvider === true, 'Invalid workload');
  const minimumAvailableBytes = start.minimumAvailableBytes;
  if (minimumAvailableBytes !== undefined) {
    assert(Number.isSafeInteger(minimumAvailableBytes) && minimumAvailableBytes > 0, 'Invalid minimum available disk reserve');
  } else if (start.seconds >= 259200) {
    assert(false, '72h Soak is missing its minimum available disk reserve');
  }
  const initialStorage = start.initialStorage;
  if (initialStorage !== undefined) {
    for (const key of ['databaseBytes', 'walBytes', 'availableBytes', 'freeInodes']) {
      assert(Number.isSafeInteger(initialStorage[key]) && initialStorage[key] >= 0, 'Invalid initial storage metric: ' + key);
    }
  } else if (start.seconds >= 259200) {
    assert(false, '72h Soak is missing its initial storage snapshot');
  }
  const contextResetEvery = start.contextResetEvery ?? 0;
  assert(Number.isSafeInteger(contextResetEvery) && contextResetEvery >= 0, 'Invalid context reset interval');
  assert(end?.type === 'completed' && records.length, 'Missing successful completion or windows');
  let waves = 0, elapsed = start.elapsedMs, peakRss = 0;
  assert(Number.isSafeInteger(elapsed) && elapsed >= 0, 'Invalid start time');
  const storage = { peakDatabaseBytes: 0, peakWalBytes: 0, minAvailableBytes: Infinity, minFreeInodes: Infinity,
    minimumAvailableBytes: minimumAvailableBytes ?? null };
  const worstWindowP95Ms = { eventLoop: 0 };
  for (const tool of tools) {
    worstWindowP95Ms[tool] = 0;
    worstWindowP95Ms[`http${tool[0].toUpperCase()}${tool.slice(1)}`] = 0;
  }
  for (const w of records) {
    assert(w.type === 'window' && Number.isSafeInteger(w.elapsedMs) && w.elapsedMs > elapsed, 'Invalid window order');
    assert(w.elapsedMs - elapsed <= 240000, "Measurement gap exceeds one minute plus three Run deadlines");
    const delta = w.waves - waves;
    assert(Number.isSafeInteger(w.waves) && delta > 0 && delta % tools.length === 0, 'Incomplete tool rotation');
    assert(Number.isSafeInteger(w.checked) && w.checked === w.waves * start.concurrency, 'Execution count mismatch');
    if (contextResetEvery > 0) {
      assert(Number.isSafeInteger(w.contextResets)
        && w.contextResets === Math.floor(w.waves / contextResetEvery) * start.concurrency,
      'Context reset count mismatch');
    }
    assert(Number.isSafeInteger(w.rss) && w.rss > 0 && valid(w.eventLoopP95Ms)
      && valid(w.eventLoopMaxMs) && w.eventLoopMaxMs >= w.eventLoopP95Ms, 'Invalid process metrics');
    const disk = w.storage;
    for (const key of ['databaseBytes', 'walBytes', 'availableBytes', 'freeInodes']) {
      assert(Number.isSafeInteger(disk?.[key]) && disk[key] >= 0, 'Invalid storage metric: ' + key);
    }
    assert(disk.databaseBytes > 0, 'Missing database');
    storage.peakDatabaseBytes = Math.max(storage.peakDatabaseBytes, disk.databaseBytes);
    storage.peakWalBytes = Math.max(storage.peakWalBytes, disk.walBytes);
    storage.minAvailableBytes = Math.min(storage.minAvailableBytes, disk.availableBytes);
    storage.minFreeInodes = Math.min(storage.minFreeInodes, disk.freeInodes);
    if (minimumAvailableBytes !== undefined && disk.availableBytes < minimumAvailableBytes) {
      storage.diskReserveViolated = true;
    }
    peakRss = Math.max(peakRss, w.rss);
    worstWindowP95Ms.eventLoop = Math.max(worstWindowP95Ms.eventLoop, w.eventLoopP95Ms);
    for (const tool of tools) {
      const sample = w.byTool?.[tool];
      for (const metric of [sample?.executor, sample?.http]) {
        assert(metric?.count === delta / tools.length * start.concurrency, 'Missing samples for ' + tool);
        const times = [metric.p50Ms, metric.p95Ms, metric.p99Ms, metric.maxMs];
        assert(times.every((v,i) => valid(v) && (!i || v >= times[i-1]))
          && valid(metric.meanMs) && metric.meanMs <= metric.maxMs, 'Invalid latency for ' + tool);
      }
      worstWindowP95Ms[tool] = Math.max(worstWindowP95Ms[tool], sample.executor.p95Ms);
      const httpTool = `http${tool[0].toUpperCase()}${tool.slice(1)}`;
      worstWindowP95Ms[httpTool] = Math.max(worstWindowP95Ms[httpTool], sample.http.p95Ms);
    }
    elapsed = w.elapsedMs;
    waves = w.waves;
  }
  assert(end.waves === waves && end.checked === waves * start.concurrency, 'Final count mismatch');
  if (contextResetEvery > 0) {
    assert(Number.isSafeInteger(end.contextResets)
      && end.contextResets === Math.floor(end.waves / contextResetEvery) * start.concurrency,
    'Final context reset count mismatch');
  }
  const measuredMs = elapsed - start.elapsedMs;
  assert(Number.isSafeInteger(end.elapsedMs) && end.elapsedMs >= elapsed && measuredMs >= start.seconds * 1000,
    'Incomplete measurement interval');
  const duration72h = start.seconds >= 259200 && measuredMs >= 259200000;
  assert(end.duration72h === duration72h, 'Inconsistent duration claim');
  if (initialStorage && measuredMs > 0) {
    const databaseGrowthBytes = Math.max(0, storage.peakDatabaseBytes - initialStorage.databaseBytes);
    storage.databaseStartBytes = initialStorage.databaseBytes;
    storage.databaseGrowthObservationMs = measuredMs;
    storage.databaseGrowthBytes = databaseGrowthBytes;
    if (measuredMs >= MIN_DATABASE_GROWTH_OBSERVATION_MS) {
      const databaseGrowthBytesPerHour = databaseGrowthBytes * 3_600_000 / measuredMs;
      const projectedDatabaseGrowthBytes72h = databaseGrowthBytesPerHour * 72;
      storage.databaseGrowthBytesPerHour = databaseGrowthBytesPerHour;
      storage.projectedDatabaseBytes72h = initialStorage.databaseBytes + projectedDatabaseGrowthBytes72h;
      storage.projectedAvailableBytes72h = initialStorage.availableBytes - projectedDatabaseGrowthBytes72h;
      if (minimumAvailableBytes !== undefined
        && storage.projectedAvailableBytes72h < minimumAvailableBytes) storage.projectedDiskReserveViolated = true;
    } else {
      storage.databaseGrowthBytesPerHour = null;
      storage.projectedDatabaseBytes72h = null;
    }
  }
  const overLimit = Object.entries(worstWindowP95Ms)
    .filter(([key, ms]) => ms >= (key === 'eventLoop' ? EVENT_LOOP_P95_LIMIT_MS
      : key.startsWith('http') ? HTTP_P95_LIMIT_MS : EXECUTOR_P95_LIMIT_MS))
    .map(([key]) => key);
  if (!storage.minAvailableBytes) overLimit.push('diskExhausted');
  if (storage.diskReserveViolated) overLimit.push('diskReserve');
  if (storage.projectedDiskReserveViolated) overLimit.push('projectedDiskReserve');
  if (!storage.minFreeInodes) overLimit.push('inodesExhausted');
  return { windows: records.length, checked: end.checked, measuredMs, storage, peakRss,
    worstWindowP95Ms, overLimit, duration72h };
}

if (import.meta.main) {
  try {
    const result = verifySoak(readFileSync(process.argv[2], 'utf8'));
    console.log(JSON.stringify(result));
    if (!result.duration72h || result.overLimit.length) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

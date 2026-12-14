import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';

const tools = ['read', 'glob', 'grep'];
const valid = n => Number.isFinite(n) && n >= 0;

export function verifySoak(text) {
  const records = text.trim().split('\n').map(line => JSON.parse(line));
  const start = records.shift();
  const end = records.pop();
  assert(start?.type === 'start' && Number.isSafeInteger(start.seconds) && start.seconds > 0, 'Invalid start');
  assert([1, 2, 4].includes(start.concurrency) && start.mockProvider === true, 'Invalid workload');
  const contextResetEvery = start.contextResetEvery ?? 0;
  assert(Number.isSafeInteger(contextResetEvery) && contextResetEvery >= 0, 'Invalid context reset interval');
  assert(end?.type === 'completed' && records.length, 'Missing successful completion or windows');
  let waves = 0, elapsed = start.elapsedMs, peakRss = 0;
  assert(Number.isSafeInteger(elapsed) && elapsed >= 0, 'Invalid start time');
  const storage = { peakDatabaseBytes: 0, peakWalBytes: 0, minAvailableBytes: Infinity, minFreeInodes: Infinity };
  const worstWindowP95Ms = { read: 0, glob: 0, grep: 0, eventLoop: 0 };
  for (const w of records) {
    assert(w.type === 'window' && Number.isSafeInteger(w.elapsedMs) && w.elapsedMs > elapsed, 'Invalid window order');
    assert(w.elapsedMs - elapsed <= 240000, "Measurement gap exceeds one minute plus three Run deadlines");
    const delta = w.waves - waves;
    assert(Number.isSafeInteger(w.waves) && delta > 0 && delta % 3 === 0, 'Incomplete tool rotation');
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
    peakRss = Math.max(peakRss, w.rss);
    worstWindowP95Ms.eventLoop = Math.max(worstWindowP95Ms.eventLoop, w.eventLoopP95Ms);
    for (const tool of tools) {
      const sample = w.byTool?.[tool];
      for (const metric of [sample?.executor, sample?.http]) {
        assert(metric?.count === delta / 3 * start.concurrency, 'Missing samples for ' + tool);
        const times = [metric.p50Ms, metric.p95Ms, metric.p99Ms, metric.maxMs];
        assert(times.every((v,i) => valid(v) && (!i || v >= times[i-1]))
          && valid(metric.meanMs) && metric.meanMs <= metric.maxMs, 'Invalid latency for ' + tool);
      }
      worstWindowP95Ms[tool] = Math.max(worstWindowP95Ms[tool], sample.executor.p95Ms);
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
  const overLimit = Object.entries(worstWindowP95Ms)
    .filter(([key,ms]) => ms >= (key === 'eventLoop' ? 20 : 350)).map(([key]) => key);
  if (!storage.minAvailableBytes) overLimit.push('diskExhausted');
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

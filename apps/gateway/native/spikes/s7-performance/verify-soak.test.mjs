import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { verifySoak } from './verify-soak.mjs';

const report = readFileSync(new URL('./soak-storage-2026-12-13.jsonl', import.meta.url), 'utf8');
const [start, window, end] = report.trim().split('\n').map(line => JSON.parse(line));
const encode = rows => rows.map(row => JSON.stringify(row)).join('\n');

test('short exercise has no 72h credit and reports slow windows', () => {
  const result = verifySoak(report);
  assert.equal(result.duration72h, false);
  assert.equal(result.checked, 12);
});
test('rejects truncated, failed, duplicated and inconsistent evidence', () => {
  for (const rows of [
    [start, window], [start, window, { ...end, type: 'failed' }],
    [start, window, window, end], [start, { ...window, waves: 9, checked: 9 }, end],
    [start, window, { ...end, duration72h: true }],
    [start, { ...window, elapsedMs: 259200000 }, { ...end, elapsedMs: 259200000 }],
    [start, { ...window, byTool: {} }, end],
  ]) assert.throws(() => verifySoak(encode(rows)));
});
test('counts every rotation across a synthetic 72h sequence and detects missing windows', () => {
  const windows = Array.from({ length: 4320 }, (_, index) => ({
    ...window, elapsedMs: (index+1)*60000, waves: (index+1)*12, checked: (index+1)*12,
  }));
  const rows = [{ ...start, elapsedMs: 0, seconds: 259200, minimumAvailableBytes: 5_368_709_120,
    initialStorage: { databaseBytes: 100, walBytes: 0, availableBytes: 10_000_000_000, freeInodes: 1000 } }, ...windows,
    { ...end, elapsedMs: 259200001, waves: 51840, checked: 51840, duration72h: true }];
  assert.equal(verifySoak(encode(rows)).duration72h, true);
  rows.splice(20, 1);
  assert.throws(() => verifySoak(encode(rows)), /Missing samples/);
});

test('reports database growth and rejects 72h evidence without its start snapshot', () => {
  const initialStorage = { databaseBytes: 100, walBytes: 0, availableBytes: 10_000_000_000, freeInodes: 1000 };
  const growthWindows = [1, 2, 3].map(index => ({ ...window, elapsedMs: index * 240_000,
    waves: index * 12, checked: index * 12, storage: { ...window.storage, databaseBytes: 160 } }));
  const result = verifySoak(encode([
    { ...start, elapsedMs: 0, seconds: 720, minimumAvailableBytes: 5_368_709_120, initialStorage },
    ...growthWindows, { ...end, elapsedMs: 720_001, waves: 36, checked: 36 },
  ]));
  assert.equal(result.storage.databaseStartBytes, 100);
  assert.equal(result.storage.databaseGrowthBytes, 60);
  assert.equal(result.storage.databaseGrowthObservationMs, 720_000);
  assert.equal(result.storage.databaseGrowthBytesPerHour, 300);
  assert.equal(result.storage.projectedDatabaseBytes72h, 21_700);
  assert.equal(result.storage.projectedAvailableBytes72h, 9_999_978_400);
  const minimumAvailableBytes = 5_368_709_120;
  const tightDisk = verifySoak(encode([
    { ...start, elapsedMs: 0, seconds: 720, minimumAvailableBytes,
      initialStorage: { ...initialStorage, availableBytes: minimumAvailableBytes + 100 } },
    ...growthWindows, { ...end, elapsedMs: 720_001, waves: 36, checked: 36 },
  ]));
  assert(tightDisk.overLimit.includes('projectedDiskReserve'));
  const shortObservation = verifySoak(encode([
    { ...start, elapsedMs: 0, seconds: 59, minimumAvailableBytes: 5_368_709_120, initialStorage },
    { ...window, elapsedMs: 59_999 }, { ...end, elapsedMs: 60_000 },
  ]));
  assert.equal(shortObservation.storage.databaseGrowthBytesPerHour, null);
  assert.throws(() => verifySoak(encode([
    { ...start, seconds: 259200, minimumAvailableBytes: 5_368_709_120 }, window, end,
  ])), /missing its initial storage snapshot/);
});

test('verifies periodic Bot context resets in soak evidence', () => {
  const rotatingStart = { ...start, contextResetEvery: 3 };
  const rotatingWindow = { ...window, contextResets: 4 };
  const rotatingEnd = { ...end, contextResets: 4 };
  const valid = verifySoak(encode([rotatingStart, rotatingWindow, rotatingEnd]));
  assert.equal(valid.checked, 12);
  assert.throws(() => verifySoak(encode([rotatingStart, { ...rotatingWindow, contextResets: 3 }, rotatingEnd])),
    /Context reset count mismatch/);
});

test('rejects missing storage samples and flags exhausted capacity and exact latency limits', () => {
  const check = storage => verifySoak(encode([start, { ...window, storage }, end]));
  assert.throws(() => check(undefined), /storage metric/);
  assert.throws(() => check({ ...window.storage, walBytes: -1 }), /storage metric/);
  assert(check({ ...window.storage, availableBytes: 0 }).overLimit.includes('diskExhausted'));
  const minimumAvailableBytes = 5_368_709_120;
  const checkReserve = availableBytes => verifySoak(encode([
    { ...start, minimumAvailableBytes }, { ...window, storage: { ...window.storage, availableBytes } }, end,
  ]));
  assert(!checkReserve(minimumAvailableBytes).overLimit.includes('diskReserve'));
  assert(checkReserve(minimumAvailableBytes - 1).overLimit.includes('diskReserve'));
  assert.throws(() => verifySoak(encode([{ ...start, seconds: 259200 }, window, end])), /missing its minimum available disk reserve/);
  assert(check({ ...window.storage, freeInodes: 0 }).overLimit.includes('inodesExhausted'));
  const slow = { ...window, eventLoopP95Ms: 20, eventLoopMaxMs: 21 };
  assert(verifySoak(encode([start, slow, end])).overLimit.includes('eventLoop'));
  const executorWindow = p95Ms => ({ ...window, byTool: { ...window.byTool,
    read: { ...window.byTool.read, executor: { ...window.byTool.read.executor, p95Ms } } } });
  assert(!verifySoak(encode([start, executorWindow(349.999), end])).overLimit.includes('read'));
  assert(verifySoak(encode([start, executorWindow(350), end])).overLimit.includes('read'));
  const httpWindow = (tool, p95Ms) => ({ ...window, byTool: { ...window.byTool,
    [tool]: { ...window.byTool[tool], http: { ...window.byTool[tool].http, p95Ms,
      p99Ms: Math.max(p95Ms, window.byTool[tool].http.p99Ms),
      maxMs: Math.max(p95Ms, window.byTool[tool].http.maxMs) } } } });
  assert(!verifySoak(encode([start, httpWindow('read', 849.999), end])).overLimit.includes('httpRead'));
  assert(verifySoak(encode([start, httpWindow('read', 850), end])).overLimit.includes('httpRead'));
  assert.throws(() => verifySoak(encode([{ ...start, elapsedMs: 1000 }, window, end])), /Incomplete measurement/);
});

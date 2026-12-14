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
  const rows = [{ ...start, elapsedMs: 0, seconds: 259200 }, ...windows,
    { ...end, elapsedMs: 259200001, waves: 51840, checked: 51840, duration72h: true }];
  assert.equal(verifySoak(encode(rows)).duration72h, true);
  rows.splice(20, 1);
  assert.throws(() => verifySoak(encode(rows)), /Missing samples/);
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
  assert(check({ ...window.storage, freeInodes: 0 }).overLimit.includes('inodesExhausted'));
  const slow = { ...window, eventLoopP95Ms: 20, eventLoopMaxMs: 21 };
  assert(verifySoak(encode([start, slow, end])).overLimit.includes('eventLoop'));
  const executorWindow = p95Ms => ({ ...window, byTool: { ...window.byTool,
    read: { ...window.byTool.read, executor: { ...window.byTool.read.executor, p95Ms } } } });
  assert(!verifySoak(encode([start, executorWindow(349.999), end])).overLimit.includes('read'));
  assert(verifySoak(encode([start, executorWindow(350), end])).overLimit.includes('read'));
  assert.throws(() => verifySoak(encode([{ ...start, elapsedMs: 1000 }, window, end])), /Incomplete measurement/);
});

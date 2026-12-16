import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runSoak } from './http-soak.mjs';
import { assertOwnershipInvariant } from '../../../src/modules/store/sqlite-store.ts';

test('records an interrupted soak as failed instead of leaving an ambiguous start-only log', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'qorkbot-http-soak-test-'));
  const outputPath = path.join(directory, 'soak.jsonl');
  await writeFile(path.join(directory, 'gateway.db'), 'fixture');
  const controller = new AbortController();
  const interruption = new Error('Soak interrupted by SIGINT.');
  interruption.name = 'AbortError';
  controller.abort(interruption);
  try {
    await assert.rejects(runSoak({ seconds: 60, outputPath, concurrency: 1, dataDir: directory,
      store: { read() { throw new Error('must not read Store after pre-abort'); } },
      sample: async () => { throw new Error('must not admit work after pre-abort'); },
      summarize: () => { throw new Error('must not summarize after pre-abort'); }, signal: controller.signal }),
    /Soak interrupted by SIGINT/);
    const rows = (await readFile(outputPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(rows.map((row) => row.type), ['start', 'failed']);
    assert.equal(rows[1].error, 'AbortError');
    assert.equal(rows[1].contextResets, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rotates Bot context after a complete measured wave', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'qorkbot-http-soak-reset-test-'));
  const outputPath = path.join(directory, 'soak.jsonl');
  await writeFile(path.join(directory, 'gateway.db'), 'fixture');
  const validExecution = { id: 'execution', anchor_key: 'resource-group', lifecycle_status: 'stopped',
    launch_status: 'closed', outcome: 'succeeded', adopted_at: 1, spool_deleted_at: 1 };
  const fakeStore = { read(work) {
    if (work === assertOwnershipInvariant) return undefined;
    const db = { prepare(sql) {
      if (sql.includes('SELECT e.id, e.anchor_key')) return { all: () => [validExecution] };
      if (sql.includes('COUNT(DISTINCT anchor_key)')) return { get: () => ({ n: 3, groups: 3 }) };
      throw new Error('Unexpected test query: ' + sql);
    } };
    return work(db);
  } };
  let sampleActive = false;
  const resetLanes = [];
  try {
    await runSoak({ seconds: 1, outputPath, concurrency: 1, contextResetEvery: 3, dataDir: directory,
      store: fakeStore,
      sample: async (lane, tool, wave) => {
        assert.equal(sampleActive, false);
        sampleActive = true;
        await new Promise((resolve) => setTimeout(resolve, 360));
        sampleActive = false;
        return { toolCallId: 'tool-' + wave, nativeToolExecutionMs: 2, endToEndMs: 3,
          contextReset: (wave + 1) % 3 === 0 };
      },
      resetContext: async (lane) => {
        assert.equal(sampleActive, false, 'context reset overlapped a measured sample');
        resetLanes.push(lane);
      },
      summarize: (values) => ({ count: values.length, p50Ms: 1, p95Ms: 1, p99Ms: 1, maxMs: 1, meanMs: 1 }),
    });
    const rows = (await readFile(outputPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(rows[0].minimumAvailableBytes, 5_368_709_120);
    assert.ok(rows[0].initialStorage.databaseBytes > 0);
    assert.deepEqual(resetLanes, [0]);
    assert.equal(rows.at(-2).type, 'window');
    assert.equal(rows.at(-2).contextResets, 1);
    assert.equal(rows.at(-1).type, 'completed');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

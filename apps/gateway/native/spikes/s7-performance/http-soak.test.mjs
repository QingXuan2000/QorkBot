import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runSoak } from './http-soak.mjs';

test('records an interrupted soak as failed instead of leaving an ambiguous start-only log', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'qorkbot-http-soak-test-'));
  const outputPath = path.join(directory, 'soak.jsonl');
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
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

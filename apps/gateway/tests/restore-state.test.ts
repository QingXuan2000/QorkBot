import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { persistRestoreState, readRestoreState, validateRestoreState, type RestoreState } from '../src/modules/ops/restore-state.js';

let dataDir: string;
const state: RestoreState = {
  format: 'qorkbot-restore-state',
  version: 1,
  backupId: '4bf92f1a-47b2-4c0f-b4f4-4f4d0c56f6c1',
  stage: 'quarantined',
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-10T00:01:00.000Z',
  dataEpochBefore: 'old-epoch',
  dataEpochAfter: 'new-epoch',
  historicalRunsInManualReview: 0,
  queuedRunsAborted: 0,
  completedComponents: [],
  operations: [],
};

beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-restore-state-')); });
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); });

describe('Restore State', () => {
  it('is absent before an offline restore begins', async () => {
    await expect(readRestoreState(dataDir)).resolves.toBeUndefined();
  });

  it('persists quarantine state atomically outside the database payload', async () => {
    await persistRestoreState(dataDir, state, true);
    await expect(readRestoreState(dataDir)).resolves.toEqual(state);
  });

  it('rejects malformed or internally inconsistent state', () => {
    expect(() => validateRestoreState({ ...state, version: 2 })).toThrow('invalid or unsupported');
    expect(() => validateRestoreState({ ...state, stage: 'quarantined', dataEpochAfter: null })).toThrow('must record the installed Data Epoch');
  });

  it('rejects symlink state files', async () => {
    await mkdir(join(dataDir, 'admin'));
    const target = join(dataDir, 'state.json');
    await writeFile(target, JSON.stringify(state));
    await symlink(target, join(dataDir, 'admin', 'restore-state.json'));
    await expect(readRestoreState(dataDir)).rejects.toThrow('bounded regular file');
  });

  it('rejects a symlinked external-state directory', async () => {
    const target = join(dataDir, 'redirected-admin');
    await mkdir(target);
    await symlink(target, join(dataDir, 'admin'));
    await expect(readRestoreState(dataDir)).rejects.toThrow('directory must be a real directory');
  });

  it('does not replace an unresolved state with another restore', async () => {
    await persistRestoreState(dataDir, state, true);
    await expect(persistRestoreState(dataDir, { ...state, backupId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, true))
      .rejects.toThrow('already exists');
    await expect(readRestoreState(dataDir)).resolves.toEqual(state);
  });
});

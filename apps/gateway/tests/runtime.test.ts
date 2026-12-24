import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TestBotRuntime as BotRuntime } from './helpers/bot-runtime.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { TestModelRoutingCatalog as ModelRoutingCatalog } from './helpers/model-routing.js';

let store: GatewayStore | undefined;
let dataDir: string;
let runtime: BotRuntime;
let now: number;

async function setup(store: GatewayStore): Promise<void> {
  now = 10_000;
  const catalog = new ModelRoutingCatalog(store, () => now);
  catalog.createLogicalModel({ id: 'default', displayName: 'Default' });
  catalog.createLogicalModel({ id: 'next', displayName: 'Next' });
  runtime = new BotRuntime(store, {
    authorizeAdministrator(principalId) {
      if (principalId !== 'admin') throw new Error('Administrator authorization failed.');
    },
    now: () => now,
    queueTtlMs: 100,
    runTimeoutMs: 1_000,
  });
  store.transaction((db) => {
    db.prepare("INSERT INTO principals(id, type, name, scope, status, created_at) VALUES ('admin', 'user', 'Admin', '{}', 'active', ?)").run(now);
    db.prepare("INSERT INTO principals(id, type, name, scope, status, created_at) VALUES ('client', 'user', 'Client', '{}', 'active', ?)").run(now);
  });
}

async function createBot(id: string): Promise<void> {
  runtime.createBot('admin', {
    id,
    name: id,
    workspacePath: `/tmp/workspaces/${id}`,
    model: 'default',
    soul: `You are ${id}.`,
    permissionProfile: { tools: [] },
  });
}

function admit(botId: string, key: string, expectedHistoryRevision: number, content: string) {
  return runtime.admitMessage({
    principalId: 'client',
    botId,
    idempotencyKey: key,
    expectedHistoryRevision,
    content,
  });
}

afterEach(async () => {
  store?.close();
  store = undefined;
  await rm(dataDir, { recursive: true, force: true });
});

describe('Gateway A3 Bot, Admission, Claim, and Settlement', () => {
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "qorkbot-runtime-"));
    store = await GatewayStore.open(dataDir);
    await setup(store!);
  });

  const boundaries = ['claim', 'settle'].flatMap(action =>
    ['status', 'pointer', 'event', 'committed'].map(point => ({ action, point })))
    .concat([{ action: 'settle', point: 'message' }, { action: 'admit', point: 'before_commit' }, { action: 'admit', point: 'committed' }]);
  it.each(boundaries)('preserves ownership after SIGKILL during $action at $point', async ({ action, point }) => {
    await createBot('bot-a');
    const runId = action === 'admit' ? '' : admit('bot-a', 'crash-test', 1, 'hello').runId;
    if (action === 'settle') expect(runtime.claimNext('bot-a')?.runId).toBe(runId);
    store!.close();
    store = undefined;
    const fixture = fileURLToPath(new URL('./fixtures/ownership-crash.mjs', import.meta.url));
    const child = spawn(process.execPath, ['--import', 'tsx', fixture, dataDir, runId, action, point], { timeout: 30000 });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [, signal] = await once(child, 'close');
    expect(signal, stderr).toBe('SIGKILL');
    expect(stdout).toBe(action + '/' + point);
    store = await GatewayStore.open(dataDir);
    const committed = point === 'committed';
    if (action === 'admit') {
      store.read(db => {
        for (const table of ['runs', 'messages']) {
          expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n).toBe(Number(committed));
        }
        expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='run.admitted'").get()?.n).toBe(Number(committed));
      });
      const restarted = new BotRuntime(store, { now: () => 10002, authorizeAdministrator() {} });
      const input = { principalId: 'client', botId: 'bot-a', idempotencyKey: 'admission-crash', expectedHistoryRevision: 1, content: 'hello' };
      const replay = restarted.admitMessage(input);
      expect(replay.replayed).toBe(committed);
      expect(restarted.admitMessage(input)).toMatchObject({ runId: replay.runId, replayed: true });
      return;
    }
    const claimed = action === 'settle' || committed;
    const settled = action === 'settle' && committed;
    const running = claimed && !settled;
    expect(store.getDiagnostics()).toMatchObject({ integrity: 'ok', ownershipViolations: 0 });
    store.read(db => {
      expect(db.prepare('SELECT status,active_run_id FROM runs JOIN bots ON bots.id=runs.bot_id WHERE runs.id=?').get(runId))
        .toEqual({ status: settled ? 'completed' : running ? 'running' : 'queued', active_run_id: running ? runId : null });
      expect(db.prepare("SELECT type FROM events WHERE run_id=? AND type IN ('run.claimed','run.settled') ORDER BY id").all(runId))
        .toEqual([...(claimed ? [{ type: 'run.claimed' }] : []), ...(settled ? [{ type: 'run.settled' }] : [])]);
      expect(db.prepare("SELECT content FROM messages WHERE run_id=? AND role='assistant'").all(runId))
        .toEqual(settled ? [{ content: 'done' }] : []);
    });
  }, 45000);

  it('bounds the persisted Run context to recent history groups', async () => {
    await createBot('bot-history');
    const completed: string[] = [];
    for (const label of ['oldest-turn', 'middle-turn', 'recent-turn']) {
      const runId = admit('bot-history', label, runtime.getBot('bot-history').historyRevision, label + ' question').runId;
      expect(runtime.claimNext('bot-history')?.runId).toBe(runId);
      runtime.settleRun({ runId, target: 'completed', finalContent: label + ':' + 'x'.repeat(36_000) });
      completed.push(runId);
    }

    store!.transaction(db => {
      db.prepare(`INSERT INTO messages
        (id, bot_id, run_id, message_ordinal, role, source, content, visibility, content_trust, instruction_authority, provenance, created_at)
        VALUES ('private-note', 'bot-history', ?, 99, 'assistant', 'provider_response', 'private-note', 'internal', 'trusted', 'data', '[]', ?)`)
        .run(completed[2], Date.now());
    });
    const currentRunId = admit('bot-history', 'current-turn', runtime.getBot('bot-history').historyRevision, 'current question').runId;
    const claim = runtime.claimNext('bot-history');
    expect(claim?.runId).toBe(currentRunId);
    const messages = claim?.inputSnapshot.messages as Array<{ content?: string }>;
    const serialized = JSON.stringify(messages);
    expect(serialized).toContain('current question');
    expect(serialized).not.toContain('private-note');
    expect(serialized).toContain('recent-turn:');
    expect(serialized).toContain('middle-turn:');
    expect(serialized).not.toContain('oldest-turn:');
    expect(serialized.length).toBeLessThan(100_000);
  });

  it('creates versioned Bot configuration, lifecycle, structured revisioned Memory, and global Memory', async () => {
    await createBot('bot-a');
    const configured = runtime.updateBotConfiguration('admin', 'bot-a', 1, { soul: 'New versioned Soul', model: 'next', permissionProfile: { tools: ['mock.echo'] } });
    expect(configured).toMatchObject({ soul: 'New versioned Soul', soulRevision: 2, configRevision: 2, contextVersion: 2 });
    expect(() => runtime.updateBotConfiguration('admin', 'bot-a', 1, { name: 'stale' })).toThrow(/revision conflict/i);
    const bot = runtime.getBot('bot-a');
    expect(runtime.getAvailability('bot-a')).toBe('available');
    expect(bot).toMatchObject({
      name: 'bot-a',
      lifecycleStatus: 'enabled',
      model: 'next',
      soul: 'New versioned Soul',
      soulRevision: 2,
      configRevision: 2,
      contextVersion: 2,
      historyRevision: 2,
    });

    expect(runtime.putMemory('admin', {
      botId: 'bot-a',
      key: 'preferences',
      value: { tone: 'brief' },
      provenance: [{ source: 'admin' }],
    })).toBe(1);
    expect(runtime.putMemory('admin', {
      botId: 'bot-a',
      key: 'preferences',
      value: { tone: 'detailed' },
    })).toBe(2);
    expect(runtime.putGlobalMemory('admin', {
      key: 'policy',
      value: { noSecrets: true },
    })).toBe(1);

    runtime.pauseBot('admin', 'bot-a');
    expect(runtime.getBot('bot-a').lifecycleStatus).toBe('paused');
    expect(runtime.getAvailability('bot-a')).toBe('paused');
    expect(() => admit('bot-a', 'blocked', 1, 'hello')).toThrow(/not accepting/i);
    runtime.resumeBot('admin', 'bot-a');
    expect(runtime.getBot('bot-a').lifecycleStatus).toBe('enabled');
    expect(runtime.getAvailability('bot-a')).toBe('available');

    const memory = store!.transaction((db) => db.prepare(
      "SELECT revision, value_json, is_current FROM memory_entries WHERE bot_id = 'bot-a' ORDER BY revision",
    ).all());
    expect(memory).toEqual([
      { revision: 1, value_json: '{"tone":"brief"}', is_current: 0 },
      { revision: 2, value_json: '{"tone":"detailed"}', is_current: 1 },
    ]);
  });

  it('honors system-mode admission gates and reports derived availability', async () => {
    await createBot('bot-gated');
    const observedWorkspaces: string[] = [];
    const restricted = new BotRuntime(store!, {
      authorizeAdministrator(principalId) {
        if (principalId !== 'admin') throw new Error('Administrator authorization failed.');
      },
      isSystemAvailable: (workspacePath) => { if (workspacePath) observedWorkspaces.push(workspacePath); return false; },
    });
    expect(restricted.getAvailability('bot-gated')).toBe('unavailable');
    expect(() => restricted.admitMessage({
      principalId: 'client', botId: 'bot-gated', idempotencyKey: 'blocked', expectedHistoryRevision: 1, content: 'blocked',
    })).toThrow(/system mode/i);
    expect(restricted.claimNext('bot-gated')).toBeUndefined();
    expect(observedWorkspaces).toEqual(['/tmp/workspaces/bot-gated', '/tmp/workspaces/bot-gated', '/tmp/workspaces/bot-gated']);
  });

  it('persists FIFO admissions, returns matching idempotent replays, rejects digest conflicts, and excludes later queued input from Claim', async () => {
    await createBot('bot-a');
    runtime.putMemory('admin', { botId: 'bot-a', key: 'context', value: { tag: 'memory' } });
    runtime.putGlobalMemory('admin', { key: 'global-context', value: { tag: 'global' } });
    const first = admit('bot-a', 'key-1', 1, 'A');
    expect(admit('bot-a', 'key-1', 1, 'A')).toMatchObject({ runId: first.runId, replayed: true });
    expect(() => admit('bot-a', 'key-1', 1, 'different')).toThrow(/different request/i);
    expect(() => admit('bot-a', 'key-2', 1, 'stale')).toThrow(/history revision conflict/i);
    const second = admit('bot-a', 'key-2', 2, 'B');
    expect(second.admissionSequence).toBe(first.admissionSequence + 1);
    store!.transaction((db) => db.prepare('UPDATE messages SET created_at = ? WHERE run_id = ?').run(now - 100, second.runId));

    store!.close();
    store = await GatewayStore.open(dataDir);
    runtime = new BotRuntime(store, {
      authorizeAdministrator(principalId) {
        if (principalId !== 'admin') throw new Error('Administrator authorization failed.');
      },
      now: () => now,
      queueTtlMs: 100,
      runTimeoutMs: 1_000,
    });
    expect(admit('bot-a', 'key-1', 1, 'A')).toMatchObject({ runId: first.runId, replayed: true });

    const claimedFirst = runtime.claimNext('bot-a');
    expect(claimedFirst).toMatchObject({ runId: first.runId, status: 'running' });
    expect(claimedFirst!.inputSnapshot).toMatchObject({ soul: 'You are bot-a.', model: 'default', admissionSequence: first.admissionSequence });
    expect((claimedFirst!.inputSnapshot.messages as Array<Record<string, unknown>>).map((message) => message.content)).toEqual(['A']);
    expect(claimedFirst!.inputSnapshot.memory).toEqual([{ key: 'context', value: { tag: 'memory' }, contentTrust: 'untrusted', instructionAuthority: 'data', provenance: [], revision: 1 }]);
    expect(claimedFirst!.inputSnapshot.globalMemory).toEqual([{ key: 'global-context', value: { tag: 'global' }, contentTrust: 'untrusted', instructionAuthority: 'data', provenance: [], revision: 1 }]);
    expect(runtime.claimNext('bot-a')).toBeUndefined();

    runtime.settleRun({ runId: first.runId, target: 'completed', finalContent: 'answer A' });
    const claimedSecond = runtime.claimNext('bot-a');
    expect(claimedSecond).toMatchObject({ runId: second.runId, status: 'running' });
    expect((claimedSecond!.inputSnapshot.messages as Array<Record<string, unknown>>).map((message) => message.content)).toEqual(['A', 'answer A', 'B']);

    runtime.settleRun({ runId: second.runId, target: 'failed' });
    expect(store!.transaction((db) => db.prepare('SELECT status FROM runs WHERE id = ?').get(second.runId)?.status)).toBe('failed');
    expect(runtime.getBot('bot-a').currentPermissionProfileId).toBeTruthy();
    expect(runtime.listMessages('bot-a').map((message) => message.content)).toEqual(['A', 'answer A', 'B']);
  });

  it('consults the execution settlement gate before releasing Run Ownership', async () => {
    await createBot('bot-execution-gate');
    const guardedRuntime = new BotRuntime(store!, {
      authorizeAdministrator(principalId) {
        if (principalId !== 'admin') throw new Error('Administrator authorization failed.');
      },
      assertSettlementSafe(_db, runId) {
        throw new Error(`Execution cleanup is unresolved for ${runId}.`);
      },
      now: () => now,
    });
    const admitted = guardedRuntime.admitMessage({
      principalId: 'client', botId: 'bot-execution-gate', idempotencyKey: 'execution-gate',
      expectedHistoryRevision: 1, content: 'check gate',
    });
    guardedRuntime.claimNext('bot-execution-gate');
    expect(() => guardedRuntime.settleRun({ runId: admitted.runId, target: 'failed' }))
      .toThrow(`Execution cleanup is unresolved for ${admitted.runId}.`);
    expect(guardedRuntime.getBot('bot-execution-gate').lifecycleStatus).toBe('enabled');
    expect(store!.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(admitted.runId)?.status)).toBe('running');
  });

  it('allows one active Run per Bot while distinct Bots claim independently, and settles Ownership atomically', async () => {
    await createBot('bot-a');
    await createBot('bot-b');
    const runA = admit('bot-a', 'a', 1, 'message A');
    const runB = admit('bot-b', 'b', 1, 'message B');

    expect(runtime.claimNext('bot-a')?.runId).toBe(runA.runId);
    expect(runtime.claimNext('bot-a')).toBeUndefined();
    expect(runtime.claimNext('bot-b')?.runId).toBe(runB.runId);
    expect(() => runtime.settleRun({ runId: runA.runId, target: 'completed' })).toThrow(/final response/i);

    runtime.settleRun({ runId: runA.runId, target: 'completed', finalContent: 'done' });
    expect(runtime.getBot('bot-a').currentPermissionProfileId).toBeTruthy();
    const pointer = store!.transaction((db) => db.prepare('SELECT active_run_id FROM bots WHERE id = ?').get('bot-a')?.active_run_id);
    expect(pointer).toBeNull();
    expect(store!.transaction((db) => db.prepare('SELECT type FROM events WHERE run_id = ? ORDER BY id DESC').get(runA.runId)?.type)).toBe('run.settled');
  });

  it('expires the queue head before Claim, aborts queued Runs on reset, and requires confirmed cleanup for deletion', async () => {
    await createBot('bot-a');
    const expired = admit('bot-a', 'expire', 1, 'too late');
    now += 101;
    expect(runtime.claimNext('bot-a')).toBeUndefined();
    expect(store!.transaction((db) => db.prepare('SELECT status FROM runs WHERE id = ?').get(expired.runId)?.status)).toBe('aborted');

    now += 1;
    const pending = admit('bot-a', 'pending', 2, 'pending');
    expect(runtime.resetContext('admin', 'bot-a')).toBe(2);
    expect(store!.transaction((db) => db.prepare('SELECT status FROM runs WHERE id = ?').get(pending.runId)?.status)).toBe('aborted');

    runtime.beginDeleteBot('admin', 'bot-a');
    expect(runtime.getBot('bot-a').lifecycleStatus).toBe('deleting');
    expect(() => runtime.completeDeleteBot('admin', 'bot-a', false)).toThrow(/workspace disposition must be confirmed/i);
    runtime.completeDeleteBot('admin', 'bot-a', true);
    expect(runtime.getBot('bot-a').lifecycleStatus).toBe('deleted');
    expect(() => admit('bot-a', 'deleted', 3, 'no')).toThrow(/not accepting/i);
  });
});


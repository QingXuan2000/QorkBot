import { renderHeartbeatInstruction } from '../src/modules/runtime/heartbeat-instructions.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { TestModelRoutingCatalog as ModelRoutingCatalog } from './helpers/model-routing.js';
import { TestBotRuntime as BotRuntime } from './helpers/bot-runtime.js';
import { IntervalScheduler } from '../src/modules/runtime/scheduler.js';
import type { AgentLoop } from '../src/modules/runtime/agent-loop.js';
import { StorageWriteCommandProcessor } from '../src/modules/store/storage-write-processor.js';
import { StorageWriteCommandQueue } from '../src/modules/store/storage-write-command-queue.js';
import { registerRuntimeStorageCommands } from '../src/modules/runtime/storage-commands.js';

let dataDir: string;
let store: GatewayStore;
let runtime: BotRuntime;
let now: number;
const admittedToQueue: string[] = [];
const commandQueues: StorageWriteCommandQueue[] = [];

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-scheduler-'));
  store = await GatewayStore.open(dataDir);
  new ModelRoutingCatalog(store).ensureBootstrap('mock', 'default');
  now = 30_000;
  admittedToQueue.length = 0;
  store.transaction((db) => {
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('admin','user','Admin','{}','active',?)").run(now);
  });
  runtime = new BotRuntime(store, { authorizeAdministrator: (id) => { if (id !== 'admin') throw new Error('not admin'); }, now: () => now });
  runtime.createBot('admin', { id: 'scheduled-bot', name: 'Scheduled', workspacePath: join(dataDir, 'workspace'), model: 'default' });
});

afterEach(async () => {
  await Promise.all(commandQueues.splice(0).map((queue) => queue.close({ rejectQueuedStreaming: false })));
  store.close();
  await rm(dataDir, { recursive: true, force: true });
});

function addJob(input: { id?: string; nextRunAt?: number; intervalMs?: number; missed?: 'skip' | 'coalesce'; overlap?: 'skip' | 'coalesce'; maxPending?: number } = {}): void {
  const createdAt = now;
  store.transaction((db) => db.prepare(`INSERT INTO jobs(id,bot_id,name,job_type,status,revision,interval_ms,next_run_at,
    missed_trigger_policy,overlap_policy,max_pending_runs,trigger_policy,created_at,updated_at)
    VALUES (?,?,?,'interval','enabled',1,?,?,?,?,?,?,?,?)`).run(
      input.id ?? 'interval-job', 'scheduled-bot', 'Interval Job', input.intervalMs ?? 60_000, input.nextRunAt ?? 0,
      input.missed ?? 'skip', input.overlap ?? 'skip', input.maxPending ?? 1, JSON.stringify({ content: 'Scheduled request' }), createdAt, createdAt,
    ));
}

function scheduler(currentRuntime = runtime, loadHeartbeatInstructions?: (workspacePath: string) => Promise<string>): IntervalScheduler {
  const agentLoop = { enqueueBot: async (botId: string) => { admittedToQueue.push(botId); } } as unknown as AgentLoop;
  const processor = new StorageWriteCommandProcessor(store);
  registerRuntimeStorageCommands(processor, currentRuntime);
  const queue = new StorageWriteCommandQueue(processor);
  commandQueues.push(queue);
  return new IntervalScheduler(store, agentLoop, queue, pino({ level: 'silent' }), () => now, 1_000, 64, loadHeartbeatInstructions);
}

describe('C1 interval Scheduler', () => {
  it('pauses a heartbeat without changing the interval and reschedules it on resume', () => {
    const bot = 'scheduled-bot';
    runtime.updateHeartbeat('admin', bot, 0, { enabled: true, intervalMs: 3000 });
    now += 1000;
    expect(runtime.updateHeartbeat('admin', bot, 1, { enabled: false })).toMatchObject({ enabled: false, revision: 2 });
    now += 5000;
    expect(runtime.updateHeartbeat('admin', bot, 2, { enabled: true }))
      .toMatchObject({ enabled: true, revision: 3, nextRunAt: now + 3000 });
  });

  it('keeps Heartbeat disabled by default, snapshots the system instruction, and keeps its prompt out of history', async () => {
    expect(runtime.getHeartbeat('admin', 'scheduled-bot')).toMatchObject({ enabled: false, revision: 0, intervalMs: 1_800_000, defaultToolset: ['read', 'glob', 'grep', 'memory_read'], persistNoopToHistory: false });
    const workspace = join(dataDir, 'workspace');
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'HEARTBEAT.md'), 'Check the local status.');
    expect(runtime.updateHeartbeat('admin', 'scheduled-bot', 0, { enabled: true, intervalMs: 1_000 })).toMatchObject({ enabled: true, revision: 1, intervalMs: 1_000 });
    now += 1_000;
    await scheduler().tick();

    const row = store.read((db) => db.prepare(`SELECT r.id,r.status,r.trigger_type,r.input_snapshot,
      (SELECT COUNT(*) FROM messages m WHERE m.run_id=r.id AND m.role='user') AS userMessageCount,
      j.heartbeat_outcome FROM runs r JOIN job_runs j ON j.run_id=r.id WHERE r.trigger_type='heartbeat'`).get());
    expect(row).toMatchObject({ status: 'queued', trigger_type: 'heartbeat', userMessageCount: 0, heartbeat_outcome: null });
    const runId = String(row?.id);
    const claimed = runtime.claimNext('scheduled-bot');
    expect(claimed?.runId).toBe(runId);
    expect(claimed?.inputSnapshot.permissionProfile).toMatchObject({ mode: 'read_only', tools: ['read','glob','grep','memory_read'], askTools: [] });
    expect((claimed?.inputSnapshot as { messages: Array<Record<string, unknown>> }).messages.at(-1))
      .toMatchObject({
        source: 'heartbeat', content: renderHeartbeatInstruction('Check the local status.'), contentTrust: 'untrusted',
      });

    runtime.settleRun({ runId, target: 'completed', finalContent: 'Need operator attention.' });
    expect(runtime.getHeartbeat('admin', 'scheduled-bot').lastRun).toMatchObject({ outcome: 'action_required', reason: 'sentinel_not_matched' });
    expect(runtime.getBot('scheduled-bot').historyRevision).toBe(2);

    now += 1_000;
    await scheduler().tick();
    const secondRunId = String(store.read((db) => db.prepare("SELECT id FROM runs WHERE trigger_type='heartbeat' ORDER BY admission_sequence DESC LIMIT 1").get()?.id));
    expect(runtime.claimNext('scheduled-bot')?.runId).toBe(secondRunId);
    store.transaction((db) => db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,
      request_digest,request_snapshot,response,created_at,dispatched_at,settled_at)
      VALUES ('heartbeat-provider-result',?,1,'mock','default','completed','succeeded','not_reported','fixture',? ,?, ?, ?, ?)`)
      .run(secondRunId, JSON.stringify({}), JSON.stringify({ text: 'HEARTBEAT_OK', toolCalls: [] }), now, now, now));
    runtime.settleRun({ runId: secondRunId, target: 'completed', finalContent: 'HEARTBEAT_OK' });
    expect(runtime.getHeartbeat('admin', 'scheduled-bot').lastRun).toMatchObject({ outcome: 'noop', reason: null });
    expect(runtime.getBot('scheduled-bot').historyRevision).toBe(2);
    expect(store.read((db) => db.prepare("SELECT visibility FROM messages WHERE run_id=? AND role='assistant'").get(secondRunId)?.visibility)).toBe('internal');
  });

  it('lets a concurrent system pause win while Heartbeat instructions are loading', async () => {
    runtime.updateHeartbeat('admin', 'scheduled-bot', 0, { enabled: true, intervalMs: 1_000 });
    now += 1_000;
    let started!: () => void;
    let release!: () => void;
    const loading = new Promise<void>((resolve) => { started = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const currentScheduler = scheduler(runtime, async () => {
      started();
      await blocked;
      return 'Check status.';
    });
    const ticking = currentScheduler.tick();
    await loading;
    currentScheduler.pause();
    release();
    await ticking;
    expect(store.read((db) => db.prepare("SELECT COUNT(*) AS count FROM job_runs WHERE job_id=(SELECT id FROM jobs WHERE job_type='heartbeat' AND bot_id='scheduled-bot')").get()?.count)).toBe(0);
    expect(store.read((db) => db.prepare("SELECT next_run_at FROM jobs WHERE job_type='heartbeat' AND bot_id='scheduled-bot'").get()?.next_run_at)).toBe(now);
    await currentScheduler.stop();
  });

  it.each([
    { tools: [] as string[], askTools: [] as string[], expected: [] as string[] },
    { tools: ['read', 'todo'], askTools: [], expected: ['read'] },
    { tools: ['grep'], askTools: ['read'], expected: ['grep'] },
  ])('preserves heartbeat permissions across restart for $tools and $askTools', async ({ tools, askTools, expected }) => {
    store.transaction(db => db.prepare("UPDATE permission_profiles SET profile=? WHERE bot_id='scheduled-bot'")
      .run(JSON.stringify({ tools, askTools })));
    runtime.updateHeartbeat('admin', 'scheduled-bot', 0, { enabled: true, intervalMs: 1_000 });
    now += 1_000;
    await scheduler().tick();
    const profile = { mode: 'read_only', tools: expected, askTools: [], rules: [] };
    const row = store.read(db => db.prepare("SELECT trigger_snapshot FROM runs WHERE trigger_type='heartbeat'").get());
    expect(JSON.parse(String(row?.trigger_snapshot)).botConfiguration.permissionProfile).toEqual(profile);
    await Promise.all(commandQueues.splice(0).map(queue => queue.close({ rejectQueuedStreaming: false })));
    store.close();
    store = await GatewayStore.open(dataDir);
    const restarted = new BotRuntime(store, { authorizeAdministrator: id => { if (id !== 'admin') throw new Error('not admin'); }, now: () => now });
    expect(restarted.claimNext('scheduled-bot')?.inputSnapshot.permissionProfile).toEqual(profile);
  });

  it('defers a heartbeat while a different job has the Bot and leaves its occurrence due', async () => {
    addJob({ nextRunAt: now });
    await scheduler().tick();
    runtime.updateHeartbeat('admin', 'scheduled-bot', 0, { enabled: true, intervalMs: 1_000 });
    now += 1_000;
    await scheduler().tick();
    expect(store.read(db => db.prepare("SELECT next_run_at,coalesced_occurrence FROM jobs WHERE job_type='heartbeat'").get()))
      .toMatchObject({ next_run_at: now, coalesced_occurrence: null });
    expect(store.read(db => db.prepare("SELECT count(*) AS count FROM runs WHERE trigger_type='heartbeat'").get()?.count)).toBe(0);
  });

  it('coalesces overlapping Heartbeat intervals into one later Run', async () => {
    await mkdir(join(dataDir, 'workspace'), { recursive: true });
    await writeFile(join(dataDir, 'workspace', 'HEARTBEAT.md'), 'Check status.');
    runtime.updateHeartbeat('admin', 'scheduled-bot', 0, { enabled: true, intervalMs: 1_000 });
    now += 1_000;
    await scheduler().tick();
    const firstRunId = String(store.read((db) => db.prepare("SELECT id FROM runs WHERE trigger_type='heartbeat'").get()?.id));

    now += 1_000;
    await scheduler().tick();
    expect(store.read((db) => db.prepare("SELECT coalesced_occurrence FROM jobs WHERE job_type='heartbeat' AND bot_id='scheduled-bot'").get()?.coalesced_occurrence)).toBe(now);
    now += 2_000;
    await scheduler().tick();
    expect(store.read(db => db.prepare("SELECT coalesced_occurrence FROM jobs WHERE job_type='heartbeat'").get()?.coalesced_occurrence)).toBe(now);
    await Promise.all(commandQueues.splice(0).map(queue => queue.close({ rejectQueuedStreaming: false })));
    store.close();
    store = await GatewayStore.open(dataDir);
    runtime = new BotRuntime(store, { authorizeAdministrator: id => { if (id !== 'admin') throw new Error('not admin'); }, now: () => now });
    runtime.requestCancellation(firstRunId, 'heartbeat-overlap-fixture');

    now += 1_000;
    await scheduler().tick();
    expect(store.read((db) => db.prepare("SELECT scheduled_occurrence FROM job_runs WHERE job_id=(SELECT id FROM jobs WHERE job_type='heartbeat' AND bot_id='scheduled-bot') ORDER BY scheduled_occurrence").all()))
      .toEqual([{ scheduled_occurrence: now - 4_000 }, { scheduled_occurrence: now }]);
    expect(store.read((db) => db.prepare("SELECT COUNT(*) AS count FROM runs WHERE trigger_type='heartbeat'").get()?.count)).toBe(2);
    expect(store.read((db) => db.prepare("SELECT coalesced_occurrence FROM jobs WHERE job_type='heartbeat' AND bot_id='scheduled-bot'").get()?.coalesced_occurrence)).toBeNull();
  });

  it('keeps failed instruction reads due and creates no partial Heartbeat Run when the FIFO is full', async () => {
    await mkdir(join(dataDir, 'workspace'), { recursive: true });
    runtime.updateHeartbeat('admin', 'scheduled-bot', 0, { enabled: true, intervalMs: 1_000 });
    now += 1_000;
    await scheduler(runtime, async () => { throw new Error('instruction unavailable'); }).tick();
    expect(store.read((db) => db.prepare("SELECT next_run_at FROM jobs WHERE job_type='heartbeat' AND bot_id='scheduled-bot'").get()?.next_run_at)).toBe(now);
    expect(store.read((db) => db.prepare("SELECT COUNT(*) AS count FROM job_runs WHERE job_id=(SELECT id FROM jobs WHERE job_type='heartbeat' AND bot_id='scheduled-bot')").get()?.count)).toBe(0);

    await writeFile(join(dataDir, 'workspace', 'HEARTBEAT.md'), 'Check status.');
    const fullQueueRuntime = new BotRuntime(store, {
      authorizeAdministrator: (id) => { if (id !== 'admin') throw new Error('not admin'); },
      now: () => now,
      maxPendingPerBot: 0,
    });
    await scheduler(fullQueueRuntime).tick();
    expect(store.read((db) => db.prepare("SELECT COUNT(*) AS count FROM job_runs WHERE job_id=(SELECT id FROM jobs WHERE job_type='heartbeat' AND bot_id='scheduled-bot')").get()?.count)).toBe(0);
    expect(store.read((db) => db.prepare("SELECT COUNT(*) AS count FROM runs WHERE trigger_type='heartbeat'").get()?.count)).toBe(0);
    expect(store.read((db) => db.prepare("SELECT payload FROM events WHERE type='job.occurrence_skipped' ORDER BY id DESC LIMIT 1").get()?.payload)).toContain('queue_full');
  });

  it('classifies aborted and failed Heartbeats distinctly and keeps independent alerts open on no-op', async () => {
    await mkdir(join(dataDir, 'workspace'), { recursive: true });
    await writeFile(join(dataDir, 'workspace', 'HEARTBEAT.md'), 'Check status.');
    runtime.updateHeartbeat('admin', 'scheduled-bot', 0, { enabled: true, intervalMs: 1_000 });
    const admitNext = async () => {
      now += 1_000;
      await scheduler().tick();
      const runId = String(store.read((db) => db.prepare("SELECT id FROM runs WHERE trigger_type='heartbeat' ORDER BY admission_sequence DESC LIMIT 1").get()?.id));
      expect(runtime.claimNext('scheduled-bot')?.runId).toBe(runId);
      return runId;
    };

    const aborted = await admitNext();
    runtime.settleRun({ runId: aborted, target: 'aborted' });
    expect(runtime.getHeartbeat('admin', 'scheduled-bot').lastRun).toMatchObject({ outcome: 'unknown', reason: 'aborted' });

    const failed = await admitNext();
    runtime.settleRun({ runId: failed, target: 'failed' });
    expect(runtime.getHeartbeat('admin', 'scheduled-bot').lastRun).toMatchObject({ outcome: 'failed', reason: 'failed' });

    const blockedNoop = await admitNext();
    store.transaction((db) => {
      db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,
        request_digest,request_snapshot,response,created_at,dispatched_at,settled_at)
        VALUES ('heartbeat-alert-provider-result',?,1,'mock','default','completed','succeeded','reported','fixture',?,?,?, ?, ?)`)
        .run(blockedNoop, JSON.stringify({}), JSON.stringify({ text: 'HEARTBEAT_OK', toolCalls: [] }), now, now, now);
      db.prepare(`INSERT INTO alerts(id,dedup_key,kind,severity,status,title,details,first_seen_at,last_seen_at,updated_at)
        VALUES ('heartbeat-alert','heartbeat-alert:'||?,'manual_review_run','critical','open','Heartbeat review required',?,?,?,?)`)
        .run(blockedNoop, JSON.stringify({ botId: 'scheduled-bot', runId: blockedNoop }), now, now, now);
    });
    runtime.settleRun({ runId: blockedNoop, target: 'completed', finalContent: 'HEARTBEAT_OK' });
    expect(runtime.getHeartbeat('admin', 'scheduled-bot').lastRun).toMatchObject({ outcome: 'noop', reason: null });
    expect(store.read((db) => db.prepare("SELECT visibility FROM messages WHERE run_id=? AND role='assistant'").get(blockedNoop)?.visibility)).toBe('internal');
    expect(store.read(db => db.prepare("SELECT status FROM alerts WHERE id='heartbeat-alert'").get()?.status)).toBe('open');
  });

  it('atomically admits a due occurrence through the normal Run queue and does not duplicate it after a scan restart', async () => {
    addJob();
    const firstScheduler = scheduler();
    await firstScheduler.tick();

    const run = store.read((db) => db.prepare(`SELECT r.id,r.status,r.trigger_type,r.job_run_id,j.scheduled_occurrence,
      m.content,m.source FROM runs r JOIN job_runs j ON j.run_id=r.id JOIN messages m ON m.run_id=r.id AND m.role='user'`).get());
    expect(run).toMatchObject({ status: 'queued', trigger_type: 'job', scheduled_occurrence: 0, content: 'Scheduled request', source: 'job_trigger' });
    expect(run?.job_run_id).toBeTruthy();
    expect(admittedToQueue).toEqual(['scheduled-bot']);
    expect(store.read((db) => db.prepare("SELECT next_run_at FROM jobs WHERE id='interval-job'").get()?.next_run_at)).toBe(60_000);

    await scheduler().tick();
    expect(store.read((db) => db.prepare("SELECT count(*) AS count FROM job_runs WHERE job_id='interval-job'").get()?.count)).toBe(1);
    expect(admittedToQueue).toEqual(['scheduled-bot']);
  });

  it('skips stale occurrences under skip policy and coalesces missed intervals into one latest occurrence', async () => {
    addJob({ id: 'skip-job', nextRunAt: 0, missed: 'skip' });
    now = 150_000;
    await scheduler().tick();
    expect(store.read((db) => db.prepare("SELECT count(*) AS count FROM job_runs WHERE job_id='skip-job'").get()?.count)).toBe(0);
    expect(store.read((db) => db.prepare("SELECT next_run_at FROM jobs WHERE id='skip-job'").get()?.next_run_at)).toBe(180_000);

    addJob({ id: 'coalesce-job', nextRunAt: 0, missed: 'coalesce' });
    await scheduler().tick();
    expect(store.read((db) => db.prepare("SELECT scheduled_occurrence FROM job_runs WHERE job_id='coalesce-job'").get()?.scheduled_occurrence)).toBe(120_000);
    expect(store.read((db) => db.prepare("SELECT next_run_at FROM jobs WHERE id='coalesce-job'").get()?.next_run_at)).toBe(180_000);
  });

  it('does not create partial Job Runs when the FIFO is full and ignores stale revisions after a Job update', async () => {
    addJob({ id: 'full-queue-job' });
    const fullQueueRuntime = new BotRuntime(store, {
      authorizeAdministrator: (id) => { if (id !== 'admin') throw new Error('not admin'); },
      now: () => now,
      maxPendingPerBot: 0,
    });
    await scheduler(fullQueueRuntime).tick();
    expect(store.read((db) => db.prepare("SELECT count(*) AS count FROM job_runs WHERE job_id='full-queue-job'").get()?.count)).toBe(0);
    expect(store.read((db) => db.prepare("SELECT next_run_at FROM jobs WHERE id='full-queue-job'").get()?.next_run_at)).toBe(60_000);
    expect(store.read((db) => db.prepare("SELECT payload FROM events WHERE bot_id='scheduled-bot' AND type='job.occurrence_skipped' ORDER BY id DESC LIMIT 1").get()?.payload)).toContain('queue_full');

    addJob({ id: 'revised-job' });
    runtime.updateIntervalJob('admin', 'revised-job', 1, { intervalMs: 120_000 });
    const stale = runtime.admitScheduledOccurrence({
      jobId: 'revised-job', jobRevision: 1, expectedNextRunAt: 0, scheduledOccurrence: 0, nextRunAt: 60_000, now,
    });
    expect(stale).toMatchObject({ admitted: false, reason: 'job_revision_or_schedule_changed' });
    expect(store.read((db) => db.prepare("SELECT count(*) AS count FROM job_runs WHERE job_id='revised-job'").get()?.count)).toBe(0);
    expect(store.read((db) => db.prepare("SELECT revision FROM jobs WHERE id='revised-job'").get()?.revision)).toBe(2);
  });

  it('persists one coalesced overlap and admits it after the outstanding Run clears', async () => {
    addJob({ overlap: 'coalesce' });
    await scheduler().tick();
    now = 90_000;
    await scheduler().tick();
    expect(store.read((db) => db.prepare("SELECT coalesced_occurrence FROM jobs WHERE id='interval-job'").get()?.coalesced_occurrence)).toBe(60_000);
    expect(store.read((db) => db.prepare("SELECT count(*) AS count FROM job_runs WHERE job_id='interval-job'").get()?.count)).toBe(1);

    const originalRun = store.read((db) => String(db.prepare("SELECT run_id FROM job_runs WHERE job_id='interval-job'").get()?.run_id));
    runtime.requestCancellation(originalRun, 'scheduler-fixture-clear');
    now = 120_000;
    await scheduler().tick();
    expect(store.read((db) => db.prepare("SELECT scheduled_occurrence FROM job_runs WHERE job_id='interval-job' ORDER BY scheduled_occurrence DESC LIMIT 1").get()?.scheduled_occurrence)).toBe(120_000);
    expect(store.read((db) => db.prepare("SELECT coalesced_occurrence FROM jobs WHERE id='interval-job'").get()?.coalesced_occurrence)).toBeNull();
    expect(admittedToQueue).toHaveLength(2);
  });
});

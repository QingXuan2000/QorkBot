import type { Logger } from 'pino';
import type { GatewayStore } from '../store/sqlite-store.js';
import type { AgentLoop } from './agent-loop.js';
import { z } from 'zod';
import type { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import { readHeartbeatInstructions } from './heartbeat-instructions.js';

type JobRow = {
  id: string;
  revision: number;
  botId: string;
  jobType: 'interval' | 'heartbeat';
  interval_ms: number;
  next_run_at: number;
  missed_trigger_policy: 'skip' | 'coalesce';
};

export class IntervalScheduler {
  #timer: NodeJS.Timeout | undefined;
  #scan: Promise<void> | undefined;
  #stopping = false;
  #paused = false;
  #heartbeatErrorLoggedAt = new Map<string, number>();

  constructor(
    private readonly store: GatewayStore,
    private readonly agentLoop: AgentLoop,
    private readonly storageWrites: StorageWriteCommandQueue,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
    private readonly intervalMs = 1_000,
    private readonly batchSize = 64,
    private readonly loadHeartbeatInstructions = readHeartbeatInstructions,
  ) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 100 || !Number.isSafeInteger(batchSize) || batchSize < 1) {
      throw new RangeError('Scheduler scan interval and batch size must be positive bounded integers.');
    }
  }

  start(signal?: AbortSignal): void {
    if (this.#timer || this.#stopping || this.#paused) return;
    const stop = () => { void this.stop(); };
    signal?.addEventListener('abort', stop, { once: true });
    this.#timer = setInterval(() => { void this.tick(); }, this.intervalMs);
    this.#timer.unref();
    void this.tick();
  }

  pause(): void {
    if (this.#stopping) return;
    this.#paused = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  resume(): void {
    if (this.#stopping || !this.#paused) return;
    this.#paused = false;
    this.start();
  }

  async tick(): Promise<void> {
    if (this.#stopping || this.#paused) return;
    if (this.#scan) return this.#scan;
    this.#scan = this.#scanDue().finally(() => { this.#scan = undefined; });
    return this.#scan;
  }

  async stop(): Promise<void> {
    if (this.#stopping) return this.#scan;
    this.#stopping = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#scan;
  }

  async #scanDue(): Promise<void> {
    const now = this.now();
    const jobs = this.store.read((db) => db.prepare(`SELECT id,bot_id AS botId,job_type AS jobType,revision,interval_ms,next_run_at,missed_trigger_policy
      FROM jobs WHERE status='enabled' AND job_type IN ('interval','heartbeat') AND next_run_at<=?
      ORDER BY next_run_at,id LIMIT ?`).all(now, this.batchSize)) as JobRow[];
    for (const job of jobs) {
      if (this.#stopping || this.#paused) return;
      const interval = Number(job.interval_ms), first = Number(job.next_run_at);
      if (!Number.isSafeInteger(interval) || interval < 1 || !Number.isSafeInteger(first) || first < 0) {
        this.logger.error({ event: 'gateway.scheduler.invalid_job', jobId: job.id, revision: job.revision }, 'Scheduler skipped an invalid interval Job');
        continue;
      }
      const dueCount = Math.floor(Math.max(0, now - first) / interval) + 1;
      const nextRunAt = first + dueCount * interval;
      const occurrence = job.missed_trigger_policy === 'coalesce' ? first + (dueCount - 1) * interval : first;
      let heartbeatInstruction: string | undefined;
      if (job.jobType === 'heartbeat') {
        try {
          const workspacePath = this.store.read((db) => db.prepare('SELECT workspace_path FROM bots WHERE id=?').get(job.botId)?.workspace_path);
          if (typeof workspacePath !== 'string') throw new Error('Heartbeat Bot workspace is missing.');
          heartbeatInstruction = await this.loadHeartbeatInstructions(workspacePath);
          this.#heartbeatErrorLoggedAt.delete(job.id);
        } catch (error) {
          const lastLoggedAt = this.#heartbeatErrorLoggedAt.get(job.id) ?? 0;
          if (now - lastLoggedAt >= 60_000) {
            this.logger.error({ event: 'gateway.scheduler.heartbeat_instruction_failed', jobId: job.id, botId: job.botId, err: error }, 'Heartbeat instruction could not be loaded; its occurrence remains due');
            this.#heartbeatErrorLoggedAt.set(job.id, now);
          }
          continue;
        }
      }
      // HEARTBEAT instruction loading yields to the event loop. Recheck system
      // pause/stop before committing an occurrence so a concurrent pause wins.
      if (this.#stopping || this.#paused) return;
      if (job.missed_trigger_policy === 'skip' && dueCount > 1) {
        const skipped = await this.storageWrites.submitCommand('runtime.job.skip_missed_occurrence', {
          jobId: job.id, jobRevision: Number(job.revision), scheduledOccurrence: first, nextRunAt, now,
        }, { priority: 'critical' });
        z.strictObject({ skipped: z.boolean() }).parse(skipped.result);
        continue;
      }
      const admission = await this.storageWrites.submitCommand('runtime.job.admit_occurrence', {
        jobId: job.id,
        jobRevision: Number(job.revision),
        expectedNextRunAt: first,
        scheduledOccurrence: occurrence,
        nextRunAt,
        now,
        ...(heartbeatInstruction ? { heartbeatInstruction } : {}),
      }, { priority: 'critical' });
      const result = z.strictObject({
        admitted: z.boolean(), duplicate: z.boolean(), botId: z.string().min(1),
        runId: z.string().min(1).optional(), reason: z.string().min(1).optional(),
      }).parse(admission.result);
      if (result.admitted && result.runId) {
        this.logger.info({ event: 'gateway.scheduler.run_admitted', jobId: job.id, runId: result.runId, scheduledOccurrence: occurrence }, 'Scheduled Job occurrence admitted');
        await this.agentLoop.enqueueBot(result.botId);
      } else if (result.reason && !['occurrence_already_admitted','job_revision_or_schedule_changed'].includes(result.reason)) {
        this.logger.info({ event: 'gateway.scheduler.occurrence_not_admitted', jobId: job.id, reason: result.reason }, 'Scheduled Job occurrence was not admitted');
      }
    }
  }
}

import type { Logger } from 'pino';
import type { GatewayStore } from '../store/sqlite-store.js';
import type { AgentLoop } from './agent-loop.js';
import { z } from 'zod';
import type { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import { readHeartbeatInstructions } from './heartbeat-instructions.js';
import { nextCronTime, previousCronTime } from './cron-schedule.js';

type JobRow = {
  id: string;
  revision: number;
  botId: string;
  workspacePath: string;
  jobType: 'interval' | 'heartbeat';
  interval_ms: number;
  cron_expression: string | null;
  cron_timezone: string | null;
  next_run_at: number;
  missed_trigger_policy: 'skip' | 'coalesce';
};

export class IntervalScheduler {
  #timer: NodeJS.Timeout | undefined;
  #scan: Promise<void> | undefined;
  #stopping = false;
  #paused = false;
  #heartbeatErrorLoggedAt = new Map<string, number>();
  #scanCursor: { nextRunAt: number; id: string } | undefined;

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
    const scan = () => {
      void this.tick().catch((error: unknown) => {
        this.logger.error({ event: 'gateway.scheduler.scan_failed', err: error }, 'Scheduler scan failed');
      });
    };
    this.#timer = setInterval(scan, this.intervalMs);
    this.#timer.unref();
    scan();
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
    const cursor = this.#scanCursor;
    const jobs = this.store.read((db) => db.prepare(`SELECT j.id,j.bot_id AS botId,b.workspace_path AS workspacePath,j.job_type AS jobType,j.revision,j.interval_ms,j.cron_expression,j.cron_timezone,j.next_run_at,j.missed_trigger_policy
      FROM jobs j JOIN bots b ON b.id=j.bot_id
      WHERE j.status='enabled' AND b.lifecycle_status='enabled' AND j.job_type IN ('interval','heartbeat') AND j.next_run_at<=?
      ${cursor ? 'AND (j.next_run_at,j.id)>(?,?)' : ''}
      ORDER BY j.next_run_at,j.id LIMIT ?`).all(now, ...(cursor ? [cursor.nextRunAt, cursor.id] : []), this.batchSize)) as JobRow[];
    // Due jobs can remain due while a Bot is busy or a heartbeat cannot be read.
    // Rotate through the backlog so those rows cannot starve later jobs.
    const last = jobs[jobs.length - 1];
    this.#scanCursor = jobs.length === this.batchSize && last
      ? { nextRunAt: Number(last.next_run_at), id: last.id } : undefined;
    for (const job of jobs) {
      if (this.#stopping || this.#paused) return;
      try {
        const interval = Number(job.interval_ms), first = Number(job.next_run_at);
        if (!Number.isSafeInteger(interval) || interval < 1 || !Number.isSafeInteger(first) || first < 0) {
          this.logger.error({ event: 'gateway.scheduler.invalid_job', jobId: job.id, revision: job.revision }, 'Scheduler skipped an invalid interval Job');
          continue;
        }
        let latest: number, nextRunAt: number;
        try {
          if (job.jobType === 'interval' && job.cron_expression) {
            const timezone = job.cron_timezone ?? 'UTC';
            latest = Math.max(first, previousCronTime(job.cron_expression, timezone, now));
            nextRunAt = nextCronTime(job.cron_expression, timezone, now);
          } else {
            latest = first + Math.floor(Math.max(0, now - first) / interval) * interval;
            nextRunAt = latest + interval;
          }
        } catch (error) {
          this.logger.error({ event: 'gateway.scheduler.invalid_cron', jobId: job.id, err: error }, 'Invalid Cron Job');
          continue;
        }
        const occurrence = job.jobType === 'heartbeat' || job.missed_trigger_policy === 'coalesce' ? latest : first;
        let heartbeatInstruction: string | undefined;
        if (job.jobType === 'heartbeat') {
          try {
            if (typeof job.workspacePath !== 'string' || !job.workspacePath) throw new Error('Heartbeat Bot workspace is missing.');
            heartbeatInstruction = await this.loadHeartbeatInstructions(job.workspacePath);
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
        if (job.jobType !== 'heartbeat' && job.missed_trigger_policy === 'skip' && latest > first) {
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
          // A queue drain lasts until the Bot finishes its Run. Do not hold the
          // scheduler scan open while that Run waits on a model or an approval.
          void this.agentLoop.enqueueBot(result.botId).catch((error: unknown) => {
            this.logger.error({ event: 'gateway.scheduler.dispatch_failed', botId: result.botId, runId: result.runId, err: error }, 'Scheduled Run dispatch failed');
          });
        } else if (result.reason && !['occurrence_already_admitted','job_revision_or_schedule_changed','bot_busy'].includes(result.reason)) {
          this.logger.info({ event: 'gateway.scheduler.occurrence_not_admitted', jobId: job.id, reason: result.reason }, 'Scheduled Job occurrence was not admitted');
        }
      } catch (error) {
        this.logger.error({ event: 'gateway.scheduler.job_scan_failed', jobId: job.id, err: error }, 'Scheduled Job processing failed');
      }
    }
  }
}

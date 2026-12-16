import type { Logger } from 'pino';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { GatewayStore } from '../store/sqlite-store.js';
import { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';
import { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';

const FLOOR_KEY = 'event_retention_floor';
const BATCH_SIZE = 500;
const OPERATIONAL_BATCH_SIZE = 10_000;
const DAY_MS = 24 * 60 * 60 * 1_000;

export class EventRetentionService {
  #timer: NodeJS.Timeout | undefined;
  #operation: Promise<void> | undefined;
  #started = false;
  #stopped = false;
  #paused = false;
  #signal: AbortSignal | undefined;
  private readonly modelWrites: StorageWriteCommandQueue;

  constructor(
    private readonly store: GatewayStore,
    private readonly logger: Logger,
    private readonly retentionMs: number,
    private readonly intervalMs = 60_000,
    private readonly now: () => number = Date.now,
    private readonly enabled = true,
    private readonly settledJobRetentionMs = 30 * DAY_MS,
    private readonly unreferencedToolOutputRetentionMs = 30 * DAY_MS,
    modelWrites?: StorageWriteCommandQueue,
    storageProcessor?: StorageWriteCommandProcessor,
    registerStorageCommand = true,
    private readonly operationLedgerRetentionMs = 7 * DAY_MS,
  ) {
    if (!Number.isSafeInteger(retentionMs) || retentionMs < DAY_MS || retentionMs > 3650 * DAY_MS
      || !Number.isSafeInteger(settledJobRetentionMs) || settledJobRetentionMs < DAY_MS || settledJobRetentionMs > 3650 * DAY_MS
      || !Number.isSafeInteger(unreferencedToolOutputRetentionMs) || unreferencedToolOutputRetentionMs < DAY_MS || unreferencedToolOutputRetentionMs > 3650 * DAY_MS
      || !Number.isSafeInteger(operationLedgerRetentionMs) || operationLedgerRetentionMs < DAY_MS || operationLedgerRetentionMs > 3650 * DAY_MS
      || !Number.isSafeInteger(intervalMs) || intervalMs < 1_000) {
      throw new RangeError('Retention periods must be between 1 and 3650 days with a bounded tick interval.');
    }
    const processor = storageProcessor ?? new StorageWriteCommandProcessor(store);
    if (registerStorageCommand) {
      processor.register('ops.event_retention.reconcile', (value) => z.strictObject({
        cutoff: z.number().int().safe(), jobRunCutoff: z.number().int().safe(), toolOutputCutoff: z.number().int().safe(),
        operationLedgerCutoff: z.number().int().safe(), expiredCutoff: z.number().int().safe(),
      }).parse(value), (database, input) => this.reconcileInTransaction(database, input));
    }
    this.modelWrites = modelWrites ?? new StorageWriteCommandQueue(processor);
  }

  async start(signal?: AbortSignal, initiallyPaused = false): Promise<void> {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#signal = signal;
    this.#paused = initiallyPaused;
    signal?.addEventListener('abort', () => { void this.stop(); }, { once: true });
    if (this.#paused || !this.enabled) return;
    await this.reconcile();
    this.#schedule();
  }

  async pause(): Promise<void> {
    if (this.#stopped) return;
    this.#paused = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#operation;
  }

  resume(): void {
    if (this.#stopped || !this.#paused) return;
    this.#paused = false;
    if (!this.#started) this.#started = true;
    void this.reconcile();
    this.#schedule();
  }

  async stop(): Promise<void> {
    if (this.#stopped) return this.#operation;
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#operation;
  }

  async reconcile(): Promise<void> {
    if (!this.enabled || this.#stopped || this.#paused || this.#signal?.aborted || !this.store.isHealthy) return;
    if (this.#operation) return this.#operation;
    this.#operation = Promise.resolve().then(async () => {
      const observedAt = this.now();
      const cutoff = observedAt - this.retentionMs;
      const jobRunCutoff = observedAt - this.settledJobRetentionMs;
      const toolOutputCutoff = observedAt - this.unreferencedToolOutputRetentionMs;
      const operationLedgerCutoff = observedAt - this.operationLedgerRetentionMs;
      const result = (await this.modelWrites.submitCommand('ops.event_retention.reconcile', {
        cutoff, jobRunCutoff, toolOutputCutoff, operationLedgerCutoff, expiredCutoff: observedAt,
      }, { priority: 'background' })).result as {
        deleted: number; floor: number | null; deletedJobRuns: number; prunedToolOutputs: number;
        prunedIdempotencyKeys: number; prunedProviderStates: number; prunedOperationLedger: number;
      };
      if (result.deleted) this.logger.info({ event: 'gateway.retention.events_pruned', deleted: result.deleted, floor: result.floor, cutoff }, 'Pruned an event retention batch');
      if (result.deletedJobRuns) this.logger.info({ event: 'gateway.retention.job_runs_pruned', deleted: result.deletedJobRuns, cutoff: jobRunCutoff }, 'Pruned a settled Job Run batch');
      if (result.prunedToolOutputs) this.logger.info({ event: 'gateway.retention.tool_outputs_pruned', count: result.prunedToolOutputs, cutoff: toolOutputCutoff }, 'Pruned unreferenced Tool outputs');
      if (result.prunedIdempotencyKeys || result.prunedProviderStates || result.prunedOperationLedger) {
        this.logger.info({ event: 'gateway.retention.operational_pruned', prunedIdempotencyKeys: result.prunedIdempotencyKeys,
          prunedProviderStates: result.prunedProviderStates, prunedOperationLedger: result.prunedOperationLedger,
          operationLedgerCutoff, expiredCutoff: observedAt }, 'Pruned expired operational retention metadata');
      }
    }).catch((error: unknown) => {
      this.logger.error({ event: 'gateway.retention.tick_failed', err: error }, 'Retention tick failed');
    }).finally(() => { this.#operation = undefined; });
    return this.#operation;
  }


  reconcileInTransaction(db: DatabaseSync, input: {
    cutoff: number; jobRunCutoff: number; toolOutputCutoff: number; operationLedgerCutoff: number; expiredCutoff: number;
  }): {
    deleted: number; floor: number | null; deletedJobRuns: number; prunedToolOutputs: number;
    prunedIdempotencyKeys: number; prunedProviderStates: number; prunedOperationLedger: number;
  } {
    const { cutoff, jobRunCutoff, toolOutputCutoff, operationLedgerCutoff, expiredCutoff } = input;
        const modeRow = db.prepare("SELECT value FROM system_state WHERE state_key='system_mode'").get() as { value?: unknown } | undefined;
        const mode = JSON.parse(String(modeRow?.value)) as { mode?: unknown };
        if (mode.mode !== 'ready') return { deleted: 0, floor: null as number | null, deletedJobRuns: 0, prunedToolOutputs: 0,
          prunedIdempotencyKeys: 0, prunedProviderStates: 0, prunedOperationLedger: 0 };

        const hasExpiredEvents = db.prepare('SELECT 1 FROM events WHERE created_at < ? LIMIT 1').get(cutoff) !== undefined;
        const candidates = hasExpiredEvents ? db.prepare(`SELECT e.id FROM events e
          LEFT JOIN runs r ON r.id=e.run_id
          WHERE e.created_at < ? AND (
            e.run_id IS NULL OR (
              r.status IN ('completed','failed','aborted','abandoned')
              AND NOT EXISTS (SELECT 1 FROM recovery_reviews rr WHERE rr.run_id=e.run_id AND rr.status IN ('open','investigating'))
              AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.run_id=e.run_id AND a.status='pending')
              AND NOT EXISTS (SELECT 1 FROM budget_reservations b JOIN model_invocations m ON m.id=b.invocation_id
                WHERE m.run_id=e.run_id AND b.status IN ('reserved','unknown'))
              AND NOT EXISTS (SELECT 1 FROM idempotency_keys i WHERE i.response_reference=e.run_id AND i.expires_at>?)
              AND NOT EXISTS (SELECT 1 FROM job_runs j JOIN jobs q ON q.id=j.job_id AND q.revision=j.job_revision
                WHERE j.run_id=e.run_id AND q.coalesced_occurrence=j.scheduled_occurrence)
              AND NOT EXISTS (SELECT 1 FROM tool_calls t JOIN execution_instances x ON x.tool_call_id=t.id
                WHERE t.run_id=e.run_id AND (x.lifecycle_status NOT IN ('stopped','not_started') OR x.launch_status<>'closed'
                  OR x.process_status IN ('active','unknown') OR x.outcome IN ('pending','unknown') OR x.effect_status IN ('possible','unknown')))
              AND NOT EXISTS (SELECT 1 FROM tool_calls t JOIN execution_instances x ON x.tool_call_id=t.id
                JOIN execution_receipts q ON q.execution_id=x.id WHERE t.run_id=e.run_id
                  AND (q.adopted_at IS NULL OR q.spool_deleted_at IS NULL))
            )
          )
          ORDER BY e.id LIMIT ?`).all(cutoff, this.now(), BATCH_SIZE) as Array<{ id: number }> : [];
        let deleted = 0;
        let nextFloor: number | null = null;
        if (candidates.length) {
          const ids = candidates.map((candidate) => Number(candidate.id));
          if (ids.some((id) => !Number.isSafeInteger(id) || id < 1)) throw new Error('Event retention selected an invalid event ID.');
          const removed = db.prepare(`DELETE FROM events WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
          deleted = Number(removed.changes);
          if (!Number.isSafeInteger(deleted) || deleted < 0) throw new Error('Event retention returned an invalid delete count.');
          if (deleted) {
            const floor = Math.max(...ids);
            const currentRow = db.prepare('SELECT value FROM system_state WHERE state_key=?').get(FLOOR_KEY) as { value?: unknown } | undefined;
            let currentFloor = 0;
            if (currentRow) {
              currentFloor = JSON.parse(String(currentRow.value)) as number;
              if (!Number.isSafeInteger(currentFloor) || currentFloor < 0) throw new Error('Persisted event retention floor is invalid.');
            }
            nextFloor = Math.max(currentFloor, floor);
            db.prepare(`INSERT INTO system_state(state_key,value,updated_at) VALUES (?,?,?)
              ON CONFLICT(state_key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
              .run(FLOOR_KEY, JSON.stringify(nextFloor), this.now());
          }
        }
        const jobRunCandidates = db.prepare(`SELECT j.id,j.run_id AS runId FROM job_runs j
          JOIN runs r ON r.id=j.run_id
          WHERE j.created_at < ? AND j.manual_principal_id IS NULL
            AND r.status IN ('completed','failed','aborted','abandoned')
            AND NOT EXISTS (SELECT 1 FROM jobs q WHERE q.id=j.job_id AND q.revision=j.job_revision
              AND q.coalesced_occurrence=j.scheduled_occurrence)
            AND NOT EXISTS (SELECT 1 FROM idempotency_keys i WHERE i.response_reference=j.run_id AND i.expires_at>?)
            AND NOT EXISTS (SELECT 1 FROM recovery_reviews rr WHERE rr.run_id=j.run_id AND rr.status IN ('open','investigating'))
            AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.run_id=j.run_id AND a.status='pending')
            AND NOT EXISTS (SELECT 1 FROM budget_reservations b JOIN model_invocations m ON m.id=b.invocation_id
              WHERE m.run_id=j.run_id AND b.status IN ('reserved','unknown'))
            AND NOT EXISTS (SELECT 1 FROM tool_calls t JOIN execution_instances x ON x.tool_call_id=t.id
              WHERE t.run_id=j.run_id AND (x.lifecycle_status NOT IN ('stopped','not_started') OR x.launch_status<>'closed'
                OR x.process_status IN ('active','unknown') OR x.outcome IN ('pending','unknown') OR x.effect_status IN ('possible','unknown')))
            AND NOT EXISTS (SELECT 1 FROM tool_calls t JOIN execution_instances x ON x.tool_call_id=t.id
              JOIN execution_receipts q ON q.execution_id=x.id WHERE t.run_id=j.run_id
                AND (q.adopted_at IS NULL OR q.spool_deleted_at IS NULL))
          ORDER BY j.created_at,j.id LIMIT ?`).all(jobRunCutoff, this.now(), BATCH_SIZE) as Array<{ id: string; runId: string }>;
        let deletedJobRuns = 0;
        if (jobRunCandidates.length) {
          const jobRunIds = jobRunCandidates.map((candidate) => candidate.id);
          const runIds = jobRunCandidates.map((candidate) => candidate.runId);
          db.prepare(`UPDATE runs SET job_run_id=NULL WHERE id IN (${runIds.map(() => '?').join(',')}) AND status IN ('completed','failed','aborted','abandoned')`)
            .run(...runIds);
          deletedJobRuns = Number(db.prepare(`DELETE FROM job_runs WHERE id IN (${jobRunIds.map(() => '?').join(',')})`).run(...jobRunIds).changes);
          if (deletedJobRuns !== jobRunCandidates.length) throw new Error('Job Run retention did not remove the complete selected batch.');
        }
        const toolOutputCandidates = db.prepare(`SELECT t.id FROM tool_calls t
          JOIN runs r ON r.id=t.run_id
          WHERE t.updated_at < ? AND t.current_execution_id IS NULL AND t.selected_execution_id IS NULL
            AND t.status IN ('denied','succeeded','failed','cancelled','not_started','abandoned')
            AND (t.logical_result IS NOT NULL OR EXISTS (SELECT 1 FROM execution_instances x WHERE x.tool_call_id=t.id AND x.result IS NOT NULL))
            AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.tool_call_id=t.id)
            AND r.status IN ('completed','failed','aborted','abandoned')
            AND NOT EXISTS (SELECT 1 FROM recovery_reviews rr WHERE rr.run_id=t.run_id AND rr.status IN ('open','investigating'))
            AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.run_id=t.run_id AND a.status='pending')
            AND NOT EXISTS (SELECT 1 FROM budget_reservations b JOIN model_invocations m ON m.id=b.invocation_id
              WHERE m.run_id=t.run_id AND b.status IN ('reserved','unknown'))
            AND NOT EXISTS (SELECT 1 FROM idempotency_keys i WHERE i.response_reference=t.run_id AND i.expires_at>?)
            AND NOT EXISTS (SELECT 1 FROM model_invocations m WHERE m.run_id=t.run_id
              AND (m.status IN ('prepared','invoking','unknown') OR m.transport_status IN ('dispatched','unknown')))
            AND NOT EXISTS (SELECT 1 FROM tool_calls t2 JOIN execution_instances x ON x.tool_call_id=t2.id
              WHERE t2.run_id=t.run_id AND (x.lifecycle_status NOT IN ('stopped','not_started') OR x.launch_status<>'closed'
                OR x.process_status IN ('active','unknown') OR x.outcome IN ('pending','unknown') OR x.effect_status IN ('possible','unknown')))
            AND NOT EXISTS (SELECT 1 FROM tool_calls t2 JOIN execution_instances x ON x.tool_call_id=t2.id
              JOIN execution_receipts q ON q.execution_id=x.id WHERE t2.run_id=t.run_id
                AND (q.adopted_at IS NULL OR q.spool_deleted_at IS NULL))
            AND NOT EXISTS (SELECT 1 FROM job_runs j JOIN jobs q ON q.id=j.job_id AND q.revision=j.job_revision
              WHERE j.run_id=t.run_id AND q.coalesced_occurrence=j.scheduled_occurrence)
          ORDER BY t.updated_at,t.id LIMIT ?`).all(toolOutputCutoff, this.now(), BATCH_SIZE) as Array<{ id: string }>;
        let prunedToolOutputs = 0;
        if (toolOutputCandidates.length) {
          const toolCallIds = toolOutputCandidates.map((candidate) => candidate.id);
          db.prepare('UPDATE tool_calls SET logical_result=NULL WHERE id IN (' + toolCallIds.map(() => '?').join(',') + ')').run(...toolCallIds);
          db.prepare('UPDATE execution_instances SET result=NULL WHERE tool_call_id IN (' + toolCallIds.map(() => '?').join(',') + ')')
            .run(...toolCallIds);
          prunedToolOutputs = toolCallIds.length;
        }
        const prunedIdempotencyKeys = Number(db.prepare(`DELETE FROM idempotency_keys WHERE rowid IN (
          SELECT rowid FROM idempotency_keys WHERE expires_at <= ? LIMIT ?)`)
          .run(expiredCutoff, OPERATIONAL_BATCH_SIZE).changes);
        const prunedProviderStates = Number(db.prepare(`DELETE FROM provider_states WHERE rowid IN (
          SELECT rowid FROM provider_states WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT ?)`)
          .run(expiredCutoff, OPERATIONAL_BATCH_SIZE).changes);
        // Admission operation replay is required only for the fixed 24-hour Idempotency TTL;
        // the configured minimum of one day guarantees no unexpired key can reference a removed row.
        const prunedOperationLedger = Number(db.prepare(`DELETE FROM storage_commit_ledger WHERE rowid IN (
          SELECT rowid FROM storage_commit_ledger WHERE committed_at < ? LIMIT ?)`)
          .run(operationLedgerCutoff, OPERATIONAL_BATCH_SIZE).changes);
        return { deleted, floor: nextFloor, deletedJobRuns, prunedToolOutputs,
          prunedIdempotencyKeys, prunedProviderStates, prunedOperationLedger };
      
  }
  #schedule(): void {
    if (!this.enabled || this.#stopped || this.#paused || this.#timer || this.#signal?.aborted) return;
    this.#timer = setInterval(() => { void this.reconcile(); }, this.intervalMs);
    this.#timer.unref();
  }
}

export function readEventRetentionFloor(store: GatewayStore): number {
  const row = store.read((db) => db.prepare('SELECT value FROM system_state WHERE state_key=?').get(FLOOR_KEY)) as { value?: unknown } | undefined;
  if (!row) return 0;
  let value: unknown;
  try { value = JSON.parse(String(row.value)); } catch { throw new Error('Persisted event retention floor is invalid.'); }
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error('Persisted event retention floor is invalid.');
  return Number(value);
}

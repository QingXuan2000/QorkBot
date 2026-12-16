import { z } from 'zod';
import type { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';

type Row = Record<string, unknown>;
export class AdminStorageCommandError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

const abandonReviewSchema = z.strictObject({ reviewId: z.string().min(1), reason: z.string().min(10).max(2_000), now: z.number().int().nonnegative() });
const restoreRunSchema = z.strictObject({ runId: z.string().min(1).max(128), backupId: z.string().uuid(), now: z.number().int().nonnegative() });

export function registerAdminDispositionStorageCommands(processor: StorageWriteCommandProcessor): void {
  processor.register('admin.recovery_review.abandon', (value) => abandonReviewSchema.parse(value), (db, input) => {
    const review = db.prepare(`SELECT id,bot_id AS botId,run_id AS runId,status,execution_id AS executionId
      FROM recovery_reviews WHERE id=?`).get(input.reviewId) as Row | undefined;
    if (!review) throw new AdminStorageCommandError(404, 'recovery_review_not_found');
    if (review.status !== 'open' && review.status !== 'investigating') throw new AdminStorageCommandError(409, 'recovery_review_not_active');
    const run = db.prepare('SELECT status,trigger_type AS triggerType FROM runs WHERE id=? AND bot_id=?').get(String(review.runId), String(review.botId)) as Row | undefined;
    if (!run || run.status !== 'manual_review') throw new AdminStorageCommandError(409, 'run_not_in_manual_review');
    const bot = db.prepare('SELECT active_run_id AS activeRunId FROM bots WHERE id=?').get(String(review.botId)) as Row | undefined;
    if (!bot || bot.activeRunId !== review.runId) throw new AdminStorageCommandError(409, 'recovery_ownership_conflict');

    const executions = db.prepare(`SELECT e.id,e.launch_status AS launchStatus,e.lifecycle_status AS lifecycleStatus,
        e.start_status AS startStatus,e.process_status AS processStatus,e.outcome
      FROM execution_instances e JOIN tool_calls t ON t.id=e.tool_call_id AND t.bot_id=e.bot_id
      WHERE t.run_id=? ORDER BY e.registered_at,e.id`).all(String(review.runId)) as Row[];
    if (review.executionId !== null && review.executionId !== undefined && !executions.some((execution) => execution.id === review.executionId)) {
      throw new AdminStorageCommandError(409, 'execution_closure_unverified');
    }
    const allClosed = executions.every((execution) => execution.launchStatus === 'closed' && (
      execution.lifecycleStatus === 'not_started' && execution.startStatus === 'not_started'
        && ['not_applicable', 'stopped'].includes(String(execution.processStatus)) && execution.outcome === 'not_started'
      || execution.lifecycleStatus === 'stopped' && execution.startStatus === 'started'
        && execution.processStatus === 'stopped' && ['succeeded', 'failed', 'cancelled', 'unknown'].includes(String(execution.outcome))
    ));
    const unanchoredDispatch = Number(db.prepare(`SELECT COUNT(*) AS count FROM tool_calls t
      WHERE t.run_id=? AND (t.current_execution_id IS NOT NULL
        OR t.status IN ('authorized','intent_committed','executing','unknown','reconciling','manual_review','cancelling','abandoned'))
        AND NOT EXISTS (SELECT 1 FROM execution_instances e WHERE e.tool_call_id=t.id AND e.bot_id=t.bot_id)`)
      .get(String(review.runId))?.count ?? 0) > 0;
    if (!allClosed || unanchoredDispatch) throw new AdminStorageCommandError(409, 'execution_closure_unverified');

    const now = input.now;
    const unresolvedToolCalls = db.prepare(`SELECT id,status,current_execution_id AS currentExecutionId
      FROM tool_calls WHERE run_id=? AND status IN ('proposed','evaluating','awaiting_approval','authorized','intent_committed','executing',
        'cancelling','unknown','reconciling','manual_review') ORDER BY id`).all(String(review.runId)) as Row[];
    db.prepare(`UPDATE recovery_reviews SET status='abandoned',updated_at=?,resolved_at=? WHERE id=? AND status IN ('open','investigating')`)
      .run(now, now, input.reviewId);
    db.prepare(`UPDATE tool_calls SET status='abandoned',current_execution_id=NULL,updated_at=? WHERE run_id=?
      AND status IN ('proposed','evaluating','awaiting_approval','authorized','intent_committed','executing',
        'cancelling','unknown','reconciling','manual_review')`).run(now, String(review.runId));
    const settled = db.prepare("UPDATE runs SET status='abandoned',updated_at=? WHERE id=? AND status='manual_review'").run(now, String(review.runId));
    if (settled.changes !== 1) throw new AdminStorageCommandError(409, 'run_settlement_conflict');
    const released = db.prepare('UPDATE bots SET active_run_id=NULL,updated_at=? WHERE id=? AND active_run_id=?')
      .run(now, String(review.botId), String(review.runId));
    if (released.changes !== 1) throw new AdminStorageCommandError(409, 'recovery_ownership_conflict');
    if (run.triggerType === 'heartbeat') db.prepare("UPDATE job_runs SET heartbeat_outcome='unknown',heartbeat_reason='authorized_abandonment',heartbeat_completed_at=? WHERE run_id=?")
      .run(now, String(review.runId));
    db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,'run.settled',?,?)")
      .run(String(review.botId), String(review.runId), JSON.stringify({ runId: review.runId, status: 'abandoned', reason: 'authorized_abandonment', reviewId: input.reviewId }), now);
    audit(db, 'recovery.review_abandon', {
      reviewId: input.reviewId, runId: review.runId, executionIds: executions.map((execution) => execution.id), unresolvedToolCalls,
      acceptedUnknownBusinessImpact: true, reason: input.reason,
    }, String(review.botId), now);
    return { reviewId: input.reviewId, runId: review.runId, status: 'abandoned', executionIds: executions.map((execution) => execution.id),
      abandonedToolCallIds: unresolvedToolCalls.map((toolCall) => toolCall.id),
      acceptedUnknownBusinessImpact: true, unresolvedExternalEffectsRequireOperatorReview: true };
  });
  processor.register('admin.restore_run.abandon', (value) => restoreRunSchema.parse(value), (db, input) => {
    const run = db.prepare('SELECT bot_id AS botId,status,trigger_type AS triggerType FROM runs WHERE id=?').get(input.runId) as Row | undefined;
    if (!run) throw new AdminStorageCommandError(404, 'run_not_found');
    if (run.status !== 'manual_review') throw new AdminStorageCommandError(409, 'run_not_in_restore_review');
    const bot = db.prepare('SELECT active_run_id AS activeRunId FROM bots WHERE id=?').get(String(run.botId)) as Row | undefined;
    if (!bot || bot.activeRunId !== input.runId) throw new AdminStorageCommandError(409, 'restore_ownership_conflict');
    const now = input.now;
    const invocationStatuses = db.prepare('SELECT status,transport_status AS transportStatus,usage_status AS usageStatus FROM model_invocations WHERE run_id=? ORDER BY ordinal').all(input.runId) as Row[];
    const toolStatuses = db.prepare('SELECT tool_name AS toolName,status FROM tool_calls WHERE run_id=? ORDER BY created_at,id').all(input.runId) as Row[];
    const settled = db.prepare("UPDATE runs SET status='abandoned',updated_at=? WHERE id=? AND status='manual_review'").run(now, input.runId);
    if (settled.changes !== 1) throw new AdminStorageCommandError(409, 'run_not_in_restore_review');
    const released = db.prepare('UPDATE bots SET active_run_id=NULL,updated_at=? WHERE id=? AND active_run_id=?').run(now, String(run.botId), input.runId);
    if (released.changes !== 1) throw new AdminStorageCommandError(409, 'restore_ownership_conflict');
    if (run.triggerType === 'heartbeat') db.prepare("UPDATE job_runs SET heartbeat_outcome='unknown',heartbeat_reason='restore_disposition',heartbeat_completed_at=? WHERE run_id=?").run(now, input.runId);
    db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?, 'run.settled',?,?)")
      .run(String(run.botId), input.runId, JSON.stringify({ runId: input.runId, status: 'abandoned', reason: 'restore_quarantine_disposition' }), now);
    audit(db, 'restore.run_disposition', {
      backupId: input.backupId, runId: input.runId, action: 'abandon', invocationStatuses, toolStatuses,
      note: 'Historical execution will not be replayed; unresolved external effects remain operator-owned.',
    }, String(run.botId), now);
    return { runId: input.runId, status: 'abandoned', unresolvedExternalEffectsRequireOperatorReview: true };
  });
}

function audit(db: import('node:sqlite').DatabaseSync, action: string, payload: Record<string, unknown>, botId: string, now: number): void {
  db.prepare('INSERT INTO audit_log(principal_id,bot_id,action,decision,payload,created_at) VALUES (?,?,?,?,?,?)')
    .run('local-admin', botId, action, 'allow', JSON.stringify(payload), now);
}

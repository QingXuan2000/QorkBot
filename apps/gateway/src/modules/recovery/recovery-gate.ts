import { randomUUID } from 'node:crypto';
import type { GatewayStore } from '../store/sqlite-store.js';
import { adoptImportedExecutionReceipt } from '../execution/receipts.js';
import { z } from 'zod';
import { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';
import { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';

type Row = Record<string, unknown>;

export class RecoveryReviewCommandError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export type RecoveryGateDecision =
  | { kind: 'resume'; runId: string }
  | { kind: 'safe_abort'; runId: string }
  | { kind: 'safe_failure'; runId: string; reason: 'provider_outcome_unknown' | 'provider_rejected' | 'invalid_checkpoint' }
  | { kind: 'manual_review'; runId: string; reason: 'execution_outcome_unresolved' };

const supportedPhases = new Set([
  'build_context', 'invoke_model', 'consume_model_response', 'evaluate_tool', 'await_approval',
  'execute_tool', 'consume_result', 'finalize', 'invocation_prepared', 'provider_dispatched',
  'invocation_outcome_unknown', 'provider_rejected', 'tool_governance', 'model_response_committed',
]);

function parseCheckpoint(value: unknown): Row | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const checkpoint = parsed as Row;
    if (checkpoint.version !== 1 || typeof checkpoint.runId !== 'string'
      || !Number.isSafeInteger(checkpoint.step) || Number(checkpoint.step) < 0
      || typeof checkpoint.phase !== 'string' || !supportedPhases.has(checkpoint.phase)
      || !Number.isSafeInteger(checkpoint.updatedAt) || Number(checkpoint.updatedAt) < 0) return undefined;
    return checkpoint;
  } catch {
    return undefined;
  }
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return undefined;
  try { return JSON.parse(value) as unknown; } catch { return undefined; }
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Reconciles durable, non-native Run facts before AgentLoop may resume them. */
export class RecoveryGate {
  private readonly modelWrites: StorageWriteCommandQueue;
  constructor(store: GatewayStore, private readonly now: () => number = Date.now,
    modelWrites?: StorageWriteCommandQueue, storageProcessor?: StorageWriteCommandProcessor, registerStorageCommand = true) {
    const processor = storageProcessor ?? new StorageWriteCommandProcessor(store);
    if (registerStorageCommand) {
      processor.register('recovery.run.begin', (value) => z.strictObject({
        runId: z.string().min(1).max(256), now: z.number().int().nonnegative(),
      }).parse(value), (db, input) => this.beginRecoveryInTransaction(db, input.runId, input.now));
      processor.register('recovery.run.reconcile', (value) => z.strictObject({ runId: z.string().min(1).max(256) }).parse(value),
        (db, input) => this.reconcileInTransaction(db, input.runId));
      processor.register('admin.recovery_review.reconcile', (value) => z.strictObject({
        reviewId: z.string().min(1).max(256), reason: z.string().min(10).max(2_000), now: z.number().int().nonnegative(),
      }).parse(value), (db, input) => this.reconcileReviewInTransaction(db, input.reviewId, input.reason, input.now));
    }
    this.modelWrites = modelWrites ?? new StorageWriteCommandQueue(processor);
  }

  async beginRecovery(runId: string): Promise<boolean> {
    const result = await this.modelWrites.submitCommand('recovery.run.begin', { runId, now: this.now() });
    return result.result === true;
  }

  beginRecoveryInTransaction(db: import('node:sqlite').DatabaseSync, runId: string, now: number): boolean {
    const run = db.prepare(`SELECT r.status,b.active_run_id AS activeRunId FROM runs r JOIN bots b ON b.id=r.bot_id WHERE r.id=?`)
      .get(runId) as Row | undefined;
    if (!run) throw new Error('Recovery Gate cannot begin recovery for a missing Run.');
    if (run.status !== 'running' && run.status !== 'recovering') return false;
    if (run.activeRunId !== runId) throw new Error('Recovery requires current Bot Ownership.');
    if (run.status === 'recovering') return true;
    const changed = db.prepare("UPDATE runs SET status='recovering',updated_at=? WHERE id=? AND status='running'")
      .run(now, runId).changes;
    if (changed !== 1) return false;
    db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) SELECT bot_id,id,'run.recovery_started',?,? FROM runs WHERE id=?")
      .run(JSON.stringify({ from: 'running' }), now, runId);
    return true;
  }

  async reconcile(runId: string): Promise<RecoveryGateDecision> {
    const result = await this.modelWrites.submitCommand('recovery.run.reconcile', { runId });
    return result.result as RecoveryGateDecision;
  }

  async reconcileReview(reviewId: string, reason: string): Promise<RecoveryGateDecision> {
    const result = await this.modelWrites.submitCommand('admin.recovery_review.reconcile', {
      reviewId, reason, now: this.now(),
    });
    return result.result as RecoveryGateDecision;
  }

  reconcileReviewInTransaction(db: import('node:sqlite').DatabaseSync, reviewId: string, reason: string, now: number): RecoveryGateDecision {
    const review = db.prepare(`SELECT rr.id,rr.bot_id AS botId,rr.run_id AS runId,rr.status,b.active_run_id AS activeRunId,b.lifecycle_status AS botStatus
      FROM recovery_reviews rr JOIN bots b ON b.id=rr.bot_id WHERE rr.id=?`).get(reviewId) as Row | undefined;
    if (!review) throw new RecoveryReviewCommandError(404, 'recovery_review_not_found');
    if (review.botStatus === 'deleted' || review.botStatus === 'deleting') throw new RecoveryReviewCommandError(409, 'bot_deleted');
    if (review.status !== 'open' && review.status !== 'investigating') throw new RecoveryReviewCommandError(409, 'recovery_review_not_active');
    const runId = String(review.runId);
    const run = db.prepare('SELECT status FROM runs WHERE id=? AND bot_id=?').get(runId, String(review.botId)) as Row | undefined;
    if (!run || run.status !== 'manual_review') throw new RecoveryReviewCommandError(409, 'run_not_in_manual_review');

    // A reviewed run no longer owns the Bot. Reacquire ownership only when idle.
    if (review.activeRunId !== null) throw new RecoveryReviewCommandError(409, 'bot_busy');
    const acquired = db.prepare('UPDATE bots SET active_run_id=?,updated_at=? WHERE id=? AND active_run_id IS NULL')
      .run(runId, now, String(review.botId));
    if (acquired.changes !== 1) throw new RecoveryReviewCommandError(409, 'bot_busy');

    const changed = db.prepare("UPDATE runs SET status='recovering',updated_at=? WHERE id=? AND status='manual_review'").run(now, runId);
    if (changed.changes !== 1) throw new RecoveryReviewCommandError(409, 'recovery_ownership_conflict');
    db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,'run.recovery_review_reconcile',?,?)")
      .run(String(review.botId), runId, JSON.stringify({ reviewId, action: 'evidence_reconcile_started' }), now);

    const decision = this.reconcileInTransaction(db, runId);
    if (decision.kind === 'resume') {
      const resolved = db.prepare(`UPDATE recovery_reviews SET status='resolved',updated_at=?,resolved_at=?
        WHERE id=? AND status IN ('open','investigating')`).run(now, now, reviewId);
      if (resolved.changes !== 1) throw new RecoveryReviewCommandError(409, 'recovery_review_resolution_conflict');
      db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,'run.recovery_review_resolved',?,?)")
        .run(String(review.botId), runId, JSON.stringify({ reviewId, decision: decision.kind }), now);
      db.prepare('INSERT INTO audit_log(principal_id,bot_id,action,decision,payload,created_at) VALUES (?,?,?,?,?,?)')
        .run('local-admin', String(review.botId), 'recovery.review_reconcile', 'allow',
          JSON.stringify({ reviewId, runId, reason, decision: decision.kind }), now);
      return decision;
    }

    // A valid signature is not enough to resume a Run. Preserve quarantine if
    // Recovery Gate cannot prove every checkpoint and external outcome safe.
    db.prepare("UPDATE runs SET status='manual_review',updated_at=? WHERE id=? AND status='recovering'").run(now, runId);
    db.prepare('UPDATE bots SET active_run_id=NULL,updated_at=? WHERE id=? AND active_run_id=?')
      .run(now, String(review.botId), runId);
    db.prepare('INSERT INTO audit_log(principal_id,bot_id,action,decision,payload,created_at) VALUES (?,?,?,?,?,?)')
      .run('local-admin', String(review.botId), 'recovery.review_reconcile', 'deny',
        JSON.stringify({ reviewId, runId, reason, decision: decision.kind }), now);
    return decision.kind === 'manual_review' ? decision : { kind: 'manual_review', runId, reason: 'execution_outcome_unresolved' };
  }


  reconcileInTransaction(db: import('node:sqlite').DatabaseSync, runId: string): RecoveryGateDecision {
      const run = db.prepare('SELECT bot_id,status,cancellation_intent,checkpoint FROM runs WHERE id=?').get(runId) as Row | undefined;
      if (!run) throw new Error('Recovery Gate cannot inspect a missing Run.');

      const pending = db.prepare("SELECT id,status FROM model_invocations WHERE run_id=? AND status IN ('prepared','invoking') ORDER BY ordinal")
        .all(runId) as Row[];
      let dispatchedOutcomeUnknown = false;
      for (const invocation of pending) {
        const invocationId = String(invocation.id);
        const now = this.now();
        db.prepare('DELETE FROM model_invocation_response_staging WHERE invocation_id=?').run(invocationId);
        if (invocation.status === 'prepared') {
          db.prepare("UPDATE model_invocations SET status='failed',transport_status='not_dispatched',usage_status='unknown',settled_at=? WHERE id=? AND status='prepared'")
            .run(now, invocationId);
          db.prepare("UPDATE model_attempts SET status='failed',transport_status='not_dispatched',settled_at=? WHERE invocation_id=? AND status='prepared'")
            .run(now, invocationId);
          db.prepare("UPDATE budget_reservations SET status='settled',settled_at=? WHERE invocation_id=? AND status='reserved'")
            .run(now, invocationId);
        } else {
          dispatchedOutcomeUnknown = true;
          db.prepare("UPDATE model_invocations SET status='unknown',transport_status='unknown',usage_status='unknown',settled_at=? WHERE id=? AND status='invoking'")
            .run(now, invocationId);
          db.prepare("UPDATE model_attempts SET status='unknown',transport_status='unknown',settled_at=? WHERE invocation_id=? AND status='dispatched'")
            .run(now, invocationId);
          db.prepare(`INSERT OR IGNORE INTO model_attempt_usage(attempt_id,logical_model_id,channel_id,channel_revision,channel_model_id,upstream_model_id,
            input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_write_tokens,reasoning_tokens,cost_micros,currency,usage_status,cost_status,
            pricing_revision,usage_source,usage_completeness,recorded_at)
            SELECT a.id,cm.logical_model_id,a.channel_id,a.channel_revision,a.channel_model_id,a.upstream_model_id,
              NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'unknown','unknown',NULL,NULL,'unknown',?
            FROM model_attempts a JOIN channel_models cm ON cm.id=a.channel_model_id
            WHERE a.invocation_id=? AND a.status='unknown'`).run(now,invocationId);
          db.prepare("UPDATE channel_health SET state='degraded',consecutive_failures=consecutive_failures+1,last_error='Invocation recovered with unknown outcome',updated_at=? WHERE channel_id=(SELECT channel_id FROM model_attempts WHERE invocation_id=? AND status='unknown' ORDER BY attempt_number DESC LIMIT 1)")
            .run(now, invocationId);
          db.prepare("UPDATE budget_reservations SET status='unknown',settled_at=? WHERE invocation_id=? AND status='reserved'")
            .run(now, invocationId);
          const checkpoint = parseCheckpoint(run.checkpoint);
          if (checkpoint) {
            db.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=?')
              .run(JSON.stringify({ ...checkpoint, phase: 'invocation_outcome_unknown', invocationId, updatedAt: now }), now, runId);
          }
        }
        db.prepare("INSERT INTO usage(id,invocation_id,usage_status) VALUES (?,?,'unknown') ON CONFLICT(invocation_id) DO NOTHING")
          .run(randomUUID(), invocationId);
      }

      const refreshed = db.prepare('SELECT status,cancellation_intent,checkpoint FROM runs WHERE id=?').get(runId) as Row;
      const checkpoint = parseCheckpoint(refreshed.checkpoint);
      const restoreRecoveringStatus = refreshed.status === 'recovering';
      if (restoreRecoveringStatus) db.prepare("UPDATE runs SET status='running' WHERE id=? AND status='recovering'").run(runId);
      const receipts = db.prepare(`SELECT e.id FROM execution_instances e
        JOIN tool_calls t ON t.id=e.tool_call_id AND t.bot_id=e.bot_id
        JOIN execution_receipts x ON x.execution_id=e.id
        WHERE t.run_id=? AND t.current_execution_id=e.id AND x.adopted_at IS NULL
          AND e.outcome='succeeded' ORDER BY e.registered_at,e.id`).all(runId) as Row[];
      let receiptAdoptionFailed = false;
      for (const receipt of receipts) {
        db.exec('SAVEPOINT execution_receipt_adoption');
        try {
          adoptImportedExecutionReceipt(db, String(receipt.id), this.now());
          db.exec('RELEASE execution_receipt_adoption');
        } catch {
          db.exec('ROLLBACK TO execution_receipt_adoption');
          db.exec('RELEASE execution_receipt_adoption');
          receiptAdoptionFailed = true;
          break;
        }
      }
      if (restoreRecoveringStatus) db.prepare("UPDATE runs SET status='recovering' WHERE id=? AND status='running'").run(runId);
      if (receiptAdoptionFailed) {
        const now = this.now();
        const transition = db.prepare("UPDATE runs SET status='manual_review',updated_at=? WHERE id=? AND status IN ('running','awaiting_approval','cancelling','recovering')")
          .run(now, runId);
        const latestCheckpoint = parseCheckpoint(db.prepare('SELECT checkpoint FROM runs WHERE id=?').get(runId)?.checkpoint);
        this.#persistManualReview(db, runId, latestCheckpoint, now);
        if (transition.changes > 0) {
          db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) SELECT bot_id,id,'run.recovery_manual_review',?,? FROM runs WHERE id=?")
            .run(JSON.stringify({ reason: 'execution_receipt_adoption_failed' }), now, runId);
        }
        return { kind: 'manual_review', runId, reason: 'execution_outcome_unresolved' };
      }
      const afterAdoption = db.prepare('SELECT status,cancellation_intent,checkpoint FROM runs WHERE id=?').get(runId) as Row;
      const adoptedCheckpoint = parseCheckpoint(afterAdoption.checkpoint);
      const toolFacts = this.#checkpointMatchesToolFacts(
        db, runId, String(afterAdoption.status), afterAdoption.cancellation_intent !== null, adoptedCheckpoint,
      );
      if (toolFacts === 'manual_review') {
        const now = this.now();
        const transition = db.prepare("UPDATE runs SET status='manual_review',updated_at=? WHERE id=? AND status IN ('running','awaiting_approval','cancelling','recovering')")
          .run(now, runId);
        this.#persistManualReview(db, runId, adoptedCheckpoint, now);
        if (transition.changes > 0) {
          db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) SELECT bot_id,id,'run.recovery_manual_review',?,? FROM runs WHERE id=?")
            .run(JSON.stringify({ reason: 'execution_outcome_unresolved' }), now, runId);
        }
        return { kind: 'manual_review', runId, reason: 'execution_outcome_unresolved' };
      }
      if (afterAdoption.status === 'manual_review') {
        return { kind: 'manual_review', runId, reason: 'execution_outcome_unresolved' };
      }
      if (afterAdoption.status === 'cancelling' || afterAdoption.cancellation_intent !== null) {
        return { kind: 'safe_abort', runId };
      }
      const existingUnknown = Number(db.prepare("SELECT COUNT(*) AS count FROM model_invocations WHERE run_id=? AND status='unknown'")
        .get(runId)?.count ?? 0);
      if (dispatchedOutcomeUnknown || existingUnknown > 0 || checkpoint?.phase === 'invocation_outcome_unknown') {
        return { kind: 'safe_failure', runId, reason: 'provider_outcome_unknown' };
      }
      if (checkpoint?.phase === 'provider_rejected') {
        return this.#checkpointMatchesInvocation(db, runId, checkpoint)
          ? { kind: 'safe_failure', runId, reason: 'provider_rejected' }
          : { kind: 'safe_failure', runId, reason: 'invalid_checkpoint' };
      }
      if (!checkpoint || checkpoint.runId !== runId) {
        return { kind: 'safe_failure', runId, reason: 'invalid_checkpoint' };
      }
      if (toolFacts !== 'valid' || !this.#checkpointMatchesInvocation(db, runId, checkpoint)) {
        return { kind: 'safe_failure', runId, reason: 'invalid_checkpoint' };
      }
      if (afterAdoption.status === 'recovering') {
        const now = this.now();
        const resumed = db.prepare("UPDATE runs SET status='running',updated_at=? WHERE id=? AND status='recovering'")
          .run(now, runId);
        if (resumed.changes !== 1) throw new Error('Recovery Gate could not resume the owned Run.');
        db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) SELECT bot_id,id,'run.recovery_resumed',?,? FROM runs WHERE id=?")
          .run(JSON.stringify({ phase: checkpoint.phase }), now, runId);
      }
      return { kind: 'resume', runId };
    
  }
  #persistManualReview(db: import('node:sqlite').DatabaseSync, runId: string, checkpoint: Row | undefined, now: number): void {
    db.prepare('UPDATE bots SET active_run_id=NULL,updated_at=? WHERE active_run_id=?').run(now, runId);
    db.prepare('DELETE FROM run_storage_reservations WHERE run_id=?').run(runId);
    db.prepare('DELETE FROM workspace_storage_reservations WHERE run_id=?').run(runId);
    const calls = db.prepare(`SELECT id,status,current_execution_id AS currentExecutionId,selected_execution_id AS selectedExecutionId
      FROM tool_calls WHERE run_id=? AND (status IN ('unknown','reconciling','manual_review','cancelling','abandoned')
        OR current_execution_id IS NOT NULL OR selected_execution_id IS NOT NULL
        OR (status='executing' AND (tool_name='shell' OR tool_name GLOB 'terminal.*' OR tool_name GLOB 'bash.*' OR tool_name GLOB 'mcp.*'))
        OR (status IN ('authorized','intent_committed','executing','succeeded') AND idempotency_class<>'read_only')) ORDER BY id`).all(runId) as Row[];
    const executionId = calls.map((call) => call.currentExecutionId ?? call.selectedExecutionId).find((value) => typeof value === 'string');
    const details = JSON.stringify({
      checkpointPhase: checkpoint?.phase ?? null,
      toolCalls: calls.map((call) => ({ id: call.id, status: call.status })),
    });
    db.prepare(`INSERT INTO recovery_reviews(id,bot_id,run_id,status,reason_code,execution_id,details_json,opened_at,updated_at)
      SELECT ?,bot_id,id,'open','execution_outcome_unresolved',?,?,?,? FROM runs
      WHERE id=? AND NOT EXISTS (SELECT 1 FROM recovery_reviews WHERE run_id=? AND status IN ('open','investigating'))`)
      .run(randomUUID(), executionId ?? null, details, now, now, runId, runId);
  }

  #checkpointMatchesInvocation(db: import('node:sqlite').DatabaseSync, runId: string, checkpoint: Row): boolean {
    const phase = String(checkpoint.phase);
    const needsInvocation = new Set([
      'invocation_prepared', 'provider_dispatched', 'invocation_outcome_unknown',
      'provider_rejected', 'tool_governance', 'evaluate_tool', 'await_approval', 'execute_tool',
      'consume_result', 'model_response_committed',
    ]).has(phase);
    if (!needsInvocation && checkpoint.invocationId === undefined) return true;
    if (typeof checkpoint.invocationId !== 'string' || !checkpoint.invocationId) return false;
    const invocation = db.prepare('SELECT status,transport_status,response FROM model_invocations WHERE run_id=? AND id=?')
      .get(runId, checkpoint.invocationId) as Row | undefined;
    if (!invocation) return false;
    if (!needsInvocation) return true;
    if (phase === 'invocation_prepared') {
      return invocation.status === 'failed' && invocation.transport_status === 'not_dispatched';
    }
    if (phase === 'invocation_outcome_unknown') {
      return invocation.status === 'unknown' && invocation.transport_status === 'unknown';
    }
    if (phase === 'provider_dispatched') {
      return invocation.status === 'unknown' && invocation.transport_status === 'unknown';
    }
    if (phase === 'provider_rejected') {
      const failure = checkpoint.providerFailure as Row | undefined;
      return invocation.status === 'failed' && invocation.transport_status === 'succeeded'
        && !!failure && typeof failure.category === 'string' && typeof failure.code === 'string'
        && Number.isSafeInteger(failure.upstreamStatus) && Number(failure.upstreamStatus) >= 400 && Number(failure.upstreamStatus) < 500;
    }
    if (invocation.status !== 'completed' || invocation.transport_status !== 'succeeded') return false;
    const response = parseJson(invocation.response);
    if (!response || typeof response !== 'object' || Array.isArray(response)) return false;
    const toolCalls = (response as Row).toolCalls;
    if (!Array.isArray(toolCalls)) return false;
    if (phase === 'model_response_committed') return toolCalls.length === 0;
    return toolCalls.length > 0;
  }

  #checkpointMatchesToolFacts(
    db: import('node:sqlite').DatabaseSync,
    runId: string,
    runStatus: string,
    cancellationIntentPresent: boolean,
    checkpoint: Row | undefined,
  ): 'valid' | 'invalid' | 'manual_review' {
    const calls = db.prepare(`SELECT t.id,t.invocation_id AS invocationId,t.provider_tool_call_id AS providerToolCallId,t.request_digest AS requestDigest,
        t.tool_name AS toolName,t.arguments,t.status,t.idempotency_class AS idempotencyClass,
        t.current_execution_id AS currentExecutionId,t.selected_execution_id AS selectedExecutionId,
        e.id AS executionId,
        e.lifecycle_status AS executionLifecycle,e.launch_status AS executionLaunchStatus,e.start_status AS executionStartStatus,
        e.process_status AS executionProcessStatus,e.outcome AS executionOutcome,e.effect_status AS executionEffectStatus,
        er.adopted_at AS receiptAdoptedAt,json_extract(er.payload,'$.outcome') AS receiptOutcome,
        i.status AS invocationStatus,i.transport_status AS transportStatus,i.response,i.delegation_call_id AS delegationCallId,
        (SELECT COUNT(*) FROM messages m WHERE m.run_id=t.run_id AND m.tool_call_id=t.id
          AND m.model_invocation_id=t.invocation_id AND m.role='tool' AND m.visibility='staged') AS referenceCount
      FROM tool_calls t JOIN model_invocations i ON i.id=t.invocation_id AND i.run_id=t.run_id
      LEFT JOIN execution_instances e ON e.id=COALESCE(t.current_execution_id,t.selected_execution_id)
        AND e.tool_call_id=t.id AND e.bot_id=t.bot_id
      LEFT JOIN execution_receipts er ON er.execution_id=e.id
      WHERE t.run_id=? ORDER BY t.invocation_id,t.ordinal`).all(runId) as Row[];
    const allInFlight = calls.filter((call) => ['proposed','evaluating','awaiting_approval','authorized','intent_committed','executing'].includes(String(call.status)));
    // A task remains executing while its child owns the current checkpoint.
    // Validate the child normally; only its directly referenced task is suspended.
    const suspendedTasks = new Set(calls.filter(call => typeof call.delegationCallId === 'string').map(call => String(call.delegationCallId)));
    const inFlight = allInFlight.filter(call => !(call.toolName === 'task' && call.status === 'executing' && suspendedTasks.has(String(call.id))));
    const settledMutation = (call: Row): boolean => call.status === 'succeeded'
      && call.idempotencyClass === 'conditional_idempotent' && ['write', 'edit'].includes(String(call.toolName))
      && call.currentExecutionId == null && call.selectedExecutionId === call.executionId
      && call.executionLifecycle === 'stopped' && call.executionLaunchStatus === 'closed'
      && call.executionStartStatus === 'started' && call.executionProcessStatus === 'stopped'
      && call.executionOutcome === 'succeeded' && ['none', 'confirmed'].includes(String(call.executionEffectStatus))
      && call.receiptOutcome === 'succeeded' && call.receiptAdoptedAt !== null && call.receiptAdoptedAt !== undefined;
    const unresolvedSelection = calls.some((call) => call.selectedExecutionId != null && !(
      call.currentExecutionId == null && call.executionLifecycle === 'stopped' && call.executionLaunchStatus === 'closed'
      && call.executionStartStatus === 'started' && call.executionProcessStatus === 'stopped'
      && call.executionOutcome === 'failed' && call.executionEffectStatus === 'none'
      && call.receiptOutcome === 'failed' && call.receiptAdoptedAt != null
      && call.selectedExecutionId === call.executionId && call.status === 'failed' && call.idempotencyClass === 'read_only'
    ) && !(
      call.currentExecutionId == null && call.executionLifecycle === 'stopped' && call.executionLaunchStatus === 'closed'
      && call.executionStartStatus === 'started' && call.executionProcessStatus === 'stopped'
      && call.executionOutcome === 'succeeded' && call.executionEffectStatus === 'none'
      && call.receiptAdoptedAt !== null && call.receiptAdoptedAt !== undefined
      && typeof call.selectedExecutionId === 'string' && call.selectedExecutionId === call.executionId
      && call.status === 'succeeded'
    ) && !settledMutation(call));
    const safelyClosedCancelledExecution = (call: Row): boolean => cancellationIntentPresent
      && runStatus === 'cancelling'
      && ['intent_committed','executing','cancelling','cancelled'].includes(String(call.status))
      && typeof call.currentExecutionId === 'string' && call.currentExecutionId === call.executionId
      && call.executionLifecycle === 'not_started' && call.executionLaunchStatus === 'closed'
      && call.executionStartStatus === 'not_started'
      && ['not_applicable','stopped'].includes(String(call.executionProcessStatus))
      && call.executionOutcome === 'not_started' && call.executionEffectStatus === 'none'
      && call.receiptOutcome === 'not_started'
      && (call.receiptAdoptedAt === null || call.receiptAdoptedAt === undefined);
    const unsafe = calls.some((call) => (['unknown','reconciling','manual_review','cancelling','abandoned'].includes(String(call.status))
        && !safelyClosedCancelledExecution(call))
      || (call.currentExecutionId != null && !safelyClosedCancelledExecution(call))
      || (['read','stat','list','glob','grep','bash'].includes(String(call.toolName)) && call.status === 'executing')
      || (call.status === 'executing' && (call.toolName === 'shell' || /^(terminal|bash|mcp)\./.test(String(call.toolName))))
      || (['authorized','intent_committed','executing','succeeded'].includes(String(call.status))
        && call.idempotencyClass !== 'read_only' && !settledMutation(call)));
    if (unsafe || unresolvedSelection) return 'manual_review';
    if (!checkpoint) return 'invalid';

    for (const call of calls) {
      if (call.invocationStatus !== 'completed' || call.transportStatus !== 'succeeded' || call.referenceCount !== 1) return 'invalid';
      const response = parseJson(call.response);
      if (!response || typeof response !== 'object' || Array.isArray(response)) return 'invalid';
      const toolCalls = (response as Row).toolCalls;
      if (!Array.isArray(toolCalls)) return 'invalid';
      const providerCall = toolCalls.find((item) => item && typeof item === 'object' && !Array.isArray(item)
        && (item as Row).providerToolCallId === call.providerToolCallId);
      if (!providerCall || typeof providerCall !== 'object'
        || (providerCall as Row).name !== call.toolName
        || !sameJson((providerCall as Row).arguments, parseJson(call.arguments))) return 'invalid';
    }

    const pendingApproval = inFlight.filter((call) => call.status === 'awaiting_approval');
    if (runStatus === 'awaiting_approval') {
      if (checkpoint.phase !== 'await_approval' || pendingApproval.length !== 1
        || inFlight.filter(call => call.status !== 'proposed').length !== 1 || checkpoint.pendingToolCallId !== pendingApproval[0]!.id
        || !Number.isSafeInteger(checkpoint.approvalDeadlineAt)) return 'invalid';
      const approval = db.prepare('SELECT status,request_digest AS requestDigest,deadline_at AS deadlineAt FROM approvals WHERE run_id=$runId AND tool_call_id=$toolCallId')
        .get({ $runId: runId, $toolCallId: String(pendingApproval[0]!.id) }) as Row | undefined;
      if (!approval || approval.status !== 'pending' || Number(approval.deadlineAt) !== Number(checkpoint.approvalDeadlineAt)
        || approval.requestDigest !== pendingApproval[0]!.requestDigest) return 'invalid';
      return 'valid';
    }
    if (pendingApproval.length > 0) return 'invalid';

    const active = inFlight.filter((call) => call.status !== 'proposed');
    if (active.length > 1) return 'invalid';
    const activeCall = active[0];
    if (activeCall) {
      if (activeCall.toolName === 'task' && activeCall.status === 'executing'
        && ['execute_tool','tool_governance','consume_result'].includes(String(checkpoint.phase))) return 'valid';
      if (checkpoint.pendingToolCallId !== activeCall.id) return 'invalid';
      if (['proposed','evaluating'].includes(String(activeCall.status)) && checkpoint.phase !== 'evaluate_tool') return 'invalid';
      if (['authorized','intent_committed','executing'].includes(String(activeCall.status)) && checkpoint.phase !== 'execute_tool') return 'invalid';
    } else if (checkpoint.pendingToolCallId != null && !(checkpoint.phase === 'tool_governance'
      && suspendedTasks.has(String(checkpoint.pendingToolCallId)))) {
      return 'invalid';
    }
    if (['evaluate_tool','execute_tool','await_approval'].includes(String(checkpoint.phase)) && !activeCall) return 'invalid';
    if (checkpoint.phase === 'model_response_committed' && inFlight.length > 0) return 'invalid';
    return 'valid';
  }
}

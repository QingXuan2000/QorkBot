import type { DatabaseSync } from 'node:sqlite';

type Database = DatabaseSync;
type ExecutionSettlementRow = {
  id: string;
  lifecycleStatus: string;
  launchStatus: string;
  startStatus: string;
  processStatus: string;
  outcome: string;
  effectStatus: string;
  toolStatus: string;
  selectedExecutionId: string | null;
  receiptAdoptedAt: number | null;
};

export class UnsettledExecutionError extends Error {
  constructor(readonly runId: string) {
    super('Run has an Execution whose launch, process, side effects, or result adoption is unresolved.');
    this.name = 'UnsettledExecutionError';
  }
}

/** Retained directories can be reused only after old executions cannot still act on them. */
export function retainedWorkspaceHasUnresolvedExecutions(db: Database, workspace: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM bots b JOIN execution_instances e ON e.bot_id=b.id
    WHERE b.lifecycle_status='deleted' AND b.retained_workspace_path=? AND NOT (
      e.launch_status='closed' AND e.lifecycle_status IN ('stopped','not_started')
      AND e.process_status IN ('stopped','not_applicable') AND e.effect_status IN ('none','confirmed')
    ) LIMIT 1`).get(workspace))
    || Boolean(db.prepare(`SELECT 1 FROM bots b JOIN tool_calls t ON t.bot_id=b.id
      WHERE b.lifecycle_status='deleted' AND b.retained_workspace_path=?
      AND t.status IN ('authorized','intent_committed','executing','unknown','reconciling','manual_review')
      AND NOT EXISTS (SELECT 1 FROM execution_instances e WHERE e.tool_call_id=t.id) LIMIT 1`).get(workspace));
}

/** Prevents terminal Run settlement from releasing Ownership ahead of native cleanup and adoption. */
export function assertRunExecutionSettlementSafe(db: Database, runId: string): void {
  const openReview = db.prepare("SELECT 1 FROM recovery_reviews WHERE run_id=? AND status IN ('open','investigating') LIMIT 1")
    .get(runId);
  if (openReview) throw new UnsettledExecutionError(runId);
  // A host process or external tool may have acted before cancellation or a crash.
  const externalInFlight = db.prepare(`SELECT 1 FROM tool_calls WHERE run_id=? AND status='executing'
    AND (tool_name='shell' OR tool_name GLOB 'terminal.*' OR tool_name GLOB 'bash.*' OR tool_name GLOB 'mcp.*') LIMIT 1`).get(runId);
  if (externalInFlight) throw new UnsettledExecutionError(runId);
  const rows = db.prepare(`SELECT e.id,e.lifecycle_status AS lifecycleStatus,e.launch_status AS launchStatus,
      e.start_status AS startStatus,e.process_status AS processStatus,e.outcome,e.effect_status AS effectStatus,
      t.status AS toolStatus,t.selected_execution_id AS selectedExecutionId,r.adopted_at AS receiptAdoptedAt
    FROM execution_instances e
    JOIN tool_calls t ON t.id=e.tool_call_id AND t.bot_id=e.bot_id
    LEFT JOIN execution_receipts r ON r.execution_id=e.id
    WHERE t.run_id=? ORDER BY e.registered_at,e.id`).all(runId) as ExecutionSettlementRow[];
  for (const execution of rows) {
    const neverStarted = execution.lifecycleStatus === 'not_started'
      && execution.launchStatus === 'closed'
      && execution.startStatus === 'not_started'
      && ['not_applicable', 'stopped'].includes(execution.processStatus)
      && execution.outcome === 'not_started'
      && execution.effectStatus === 'none';
    const stopped = execution.lifecycleStatus === 'stopped'
      && execution.launchStatus === 'closed'
      && execution.startStatus === 'started'
      && execution.processStatus === 'stopped'
      && ['succeeded', 'failed', 'cancelled'].includes(execution.outcome)
      && ['none', 'confirmed'].includes(execution.effectStatus);
    const adopted = execution.outcome !== 'succeeded'
      || (execution.selectedExecutionId === execution.id && execution.toolStatus === 'succeeded'
        && execution.receiptAdoptedAt !== null);
    if ((!neverStarted && !stopped) || !adopted) throw new UnsettledExecutionError(runId);
  }
}

/** Bot deletion/reset must also respect open reviews and any Execution not proven safe to settle. */
export function assertBotHasNoUnresolvedExecutions(db: Database, botId: string): void {
  const openReview = db.prepare("SELECT 1 FROM recovery_reviews WHERE bot_id=? AND status IN ('open','investigating') LIMIT 1")
    .get(botId);
  if (openReview) throw new UnsettledExecutionError(botId);
  if (db.prepare(`SELECT 1 FROM tool_calls WHERE bot_id=? AND status='executing'
    AND (tool_name='shell' OR tool_name GLOB 'terminal.*' OR tool_name GLOB 'bash.*' OR tool_name GLOB 'mcp.*') LIMIT 1`).get(botId)) {
    throw new UnsettledExecutionError(botId);
  }
  const runIds = db.prepare(`SELECT DISTINCT r.id FROM runs r JOIN tool_calls t ON t.run_id=r.id
      JOIN execution_instances e ON e.tool_call_id=t.id AND e.bot_id=t.bot_id WHERE r.bot_id=? ORDER BY r.id`)
    .all(botId) as Array<{ id: string }>;
  for (const run of runIds) assertRunExecutionSettlementSafe(db, run.id);
}

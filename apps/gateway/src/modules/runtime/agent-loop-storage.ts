import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

type Row = Record<string, unknown>;
const json = (value: unknown): string => JSON.stringify(value);

function checkpoint(database: DatabaseSync, runId: string, phase: string, extra: Row, now: number, base?: Row): void {
  const current = base ?? JSON.parse(String(database.prepare('SELECT checkpoint FROM runs WHERE id=?').get(runId)?.checkpoint || '{}')) as Row;
  database.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=?')
    .run(json({ ...current, ...extra, phase, updatedAt: now }), now, runId);
}

export function cancelPendingToolsInTransaction(database: DatabaseSync, runId: string, now: number): void {
  database.prepare("UPDATE tool_calls SET status='cancelled',logical_result=?,updated_at=? WHERE run_id=? AND status IN ('proposed','evaluating','awaiting_approval','authorized','intent_committed','executing')")
    .run(JSON.stringify({ ok: false, error: 'Run cancellation requested.' }), now, runId);
  database.prepare("UPDATE approvals SET status='cancelled',decision='cancelled',decision_reason='run_cancelled',decided_at=? WHERE run_id=? AND status='pending'")
    .run(now, runId);
  const checkpoint = JSON.parse(String(database.prepare('SELECT checkpoint FROM runs WHERE id=?').get(runId)?.checkpoint || '{}')) as Record<string, unknown>;
  database.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=?')
    .run(JSON.stringify({ ...checkpoint, pendingToolCallId: null, phase: 'finalize', updatedAt: now }), now, runId);
}

export function evaluateToolInTransaction(database: DatabaseSync, runId: string, toolCallId: string, now: number): void {
  database.prepare("UPDATE tool_calls SET status='evaluating',updated_at=? WHERE id=? AND status IN ('proposed','evaluating')")
    .run(now, toolCallId);
  checkpoint(database, runId, 'evaluate_tool', { pendingToolCallId: toolCallId }, now);
}

export function createApprovalInTransaction(database: DatabaseSync, input: {
  runId: string; toolCallId: string; requestDigest: string; toolName: string; now: number; deadlineAt: number;
}): { approvalDeadlineAt: number } {
  const approval = database.prepare(`SELECT r.bot_id AS botId,r.permission_profile_id AS permissionProfileId,p.version AS permissionProfileVersion,
      (SELECT i.principal_id FROM idempotency_keys i WHERE i.operation='run.admit' AND i.response_reference=r.id ORDER BY i.created_at LIMIT 1) AS requesterPrincipalId
    FROM runs r JOIN permission_profiles p ON p.bot_id=r.bot_id AND p.id=r.permission_profile_id WHERE r.id=?`).get(input.runId) as Row | undefined;
  if (!approval) throw new Error('Permission Profile disappeared before Approval creation.');
  database.prepare(`INSERT INTO approvals(id,bot_id,run_id,tool_call_id,requester_principal_id,permission_profile_id,permission_profile_version,
      request_digest,status,created_at,deadline_at) VALUES (?,?,?,?,?,?,?,?,'pending',?,?)`)
    .run(randomUUID(), String(approval.botId), input.runId, input.toolCallId,
      typeof approval.requesterPrincipalId === 'string' ? approval.requesterPrincipalId : null,
      String(approval.permissionProfileId), Number(approval.permissionProfileVersion), input.requestDigest,
      input.now, input.deadlineAt);
  database.prepare("UPDATE tool_calls SET status='awaiting_approval',updated_at=? WHERE id=?")
    .run(input.now, input.toolCallId);
  database.prepare("UPDATE runs SET status='awaiting_approval',updated_at=? WHERE id=? AND status='running'")
    .run(input.now, input.runId);
  checkpoint(database, input.runId, 'await_approval', {
    pendingToolCallId: input.toolCallId, approvalDeadlineAt: input.deadlineAt,
  }, input.now);
  database.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) SELECT bot_id,id,'tool.awaiting_approval',?,? FROM runs WHERE id=?")
    .run(json({ toolCallId: input.toolCallId, approvalDeadlineAt: input.deadlineAt, name: input.toolName }), input.now, input.runId);
  return { approvalDeadlineAt: input.deadlineAt };
}

export function authorizeToolInTransaction(database: DatabaseSync, runId: string, toolCallId: string, now: number): void {
  database.prepare(`UPDATE tool_calls SET status='authorized',idempotency_class=CASE
    WHEN tool_name IN ('write','edit') THEN 'conditional_idempotent' ELSE 'read_only' END,updated_at=?
    WHERE id=? AND status='evaluating'`)
    .run(now, toolCallId);
  checkpoint(database, runId, 'execute_tool', { pendingToolCallId: toolCallId }, now);
}

export function authorizeToolForExecutionInTransaction(
  database: DatabaseSync, botId: string, toolCallId: string, now: number,
): void {
  const row = database.prepare('SELECT run_id AS runId,status FROM tool_calls WHERE id=? AND bot_id=?')
    .get(toolCallId, botId) as { runId: string; status: string } | undefined;
  if (!row || !['proposed', 'evaluating'].includes(String(row.status))) {
    throw new Error('execution_tool_not_authorizable');
  }
  evaluateToolInTransaction(database, row.runId, toolCallId, now);
  authorizeToolInTransaction(database, row.runId, toolCallId, now);
  transitionToolInTransaction(database, {
    runId: row.runId, toolCallId, from: 'authorized', to: 'intent_committed', now,
  });
}

export function expireApprovalInTransaction(database: DatabaseSync, runId: string, now: number): { expired: boolean } {
  const run = database.prepare('SELECT bot_id,status,checkpoint FROM runs WHERE id=?').get(runId) as Row | undefined;
  if (!run || run.status !== 'awaiting_approval') return { expired: false };
  const state = JSON.parse(String(run.checkpoint || '{}')) as Row;
  const toolCallId = String(state.pendingToolCallId || '');
  const deadlineAt = Number(state.approvalDeadlineAt);
  if (!toolCallId || !Number.isFinite(deadlineAt) || now < deadlineAt) return { expired: false };
  database.prepare("UPDATE tool_calls SET status='denied',logical_result=?,updated_at=? WHERE id=? AND status='awaiting_approval'")
    .run(json({ ok: false, error: 'Approval deadline expired; request denied.' }), now, toolCallId);
  database.prepare("UPDATE approvals SET status='expired',decision='expired',decision_reason='approval_deadline_expired',decided_at=? WHERE tool_call_id=? AND status='pending'")
    .run(now, toolCallId);
  const { pendingToolCallId: _pending, approvalDeadlineAt: _deadline, ...rest } = state;
  database.prepare("UPDATE runs SET status='running',checkpoint=?,updated_at=? WHERE id=? AND status='awaiting_approval'")
    .run(json({ ...rest, phase: 'consume_result', step: Number(rest.step ?? 0) + 1, updatedAt: now }), now, runId);
  database.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?, 'approval.expired',?,?)")
    .run(String(run.bot_id), runId, json({ toolCallId }), now);
  return { expired: true };
}

export function transitionToolInTransaction(database: DatabaseSync, input: {
  runId: string; toolCallId: string; from: string; to: string; now: number;
}): void {
  database.prepare('UPDATE tool_calls SET status=?,updated_at=? WHERE id=? AND status=?')
    .run(input.to, input.now, input.toolCallId, input.from);
  checkpoint(database, input.runId,
    input.to === 'intent_committed' || input.to === 'executing' ? 'execute_tool' : 'evaluate_tool',
    { pendingToolCallId: input.toolCallId }, input.now);
  database.prepare('INSERT INTO events(bot_id,run_id,type,payload,created_at) SELECT bot_id,id,?,?,? FROM runs WHERE id=?')
    .run(`tool.${input.to}`, json({ toolCallId: input.toolCallId }), input.now, input.runId);
}

export function recordToolResultInTransaction(database: DatabaseSync, input: {
  runId: string; toolCallId: string; status: 'succeeded' | 'denied' | 'failed'; result: unknown; event: string; now: number;
}): void {
  const run = database.prepare('SELECT bot_id,checkpoint FROM runs WHERE id=?').get(input.runId) as Row | undefined;
  if (!run) throw new Error('Run disappeared while adopting Tool result.');
  database.prepare('UPDATE tool_calls SET status=?,logical_result=?,updated_at=? WHERE id=?')
    .run(input.status, json(input.result), input.now, input.toolCallId);
  const state = JSON.parse(String(run.checkpoint || '{}')) as Row;
  const { pendingToolCallId: _pending, ...rest } = state;
  checkpoint(database, input.runId, 'consume_result', { step: Number(rest.step ?? 0) + 1 }, input.now, rest);
  database.prepare('INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,?,?,?)')
    .run(String(run.bot_id), input.runId, input.event,
      json({ toolCallId: input.toolCallId, status: input.status }), input.now);
}

export function markUnstartedToolsInTransaction(database: DatabaseSync, runId: string, reason: string, now: number): void {
  const pending = database.prepare("SELECT id FROM tool_calls WHERE run_id=? AND status IN ('proposed','evaluating')").all(runId) as Row[];
  for (const row of pending) {
    database.prepare("UPDATE tool_calls SET status='not_started',logical_result=?,updated_at=? WHERE id=?")
      .run(json({ ok: false, error: reason }), now, String(row.id));
  }
}

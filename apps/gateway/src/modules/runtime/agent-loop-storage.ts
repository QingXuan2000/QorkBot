import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { applyMemoryTool, isMemoryTool } from '../plugins/memory-tools.js';
import { applyScheduleTool } from '../plugins/schedule-tools.js';
import { filePathPolicy } from '../execution/path-policy.js';
import { resolveBotWorkDirectory } from '../workspace/bot-workspace.js';

type Row = Record<string, unknown>;
const json = (value: unknown): string => JSON.stringify(value);

function checkpoint(database: DatabaseSync, runId: string, phase: string, extra: Row, now: number, base?: Row): void {
  const current = base ?? JSON.parse(String(database.prepare('SELECT checkpoint FROM runs WHERE id=?').get(runId)?.checkpoint || '{}')) as Row;
  database.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=?')
    .run(json({ ...current, ...extra, phase, updatedAt: now }), now, runId);
}

export function cancelPendingToolsInTransaction(database: DatabaseSync, runId: string, now: number): void {
  database.prepare("UPDATE tool_calls SET status='cancelled',logical_result=?,updated_at=? WHERE run_id=? AND status IN ('proposed','evaluating','awaiting_approval','authorized','intent_committed','executing') AND NOT (status='executing' AND (tool_name='shell' OR tool_name GLOB 'terminal.*' OR tool_name GLOB 'bash.*' OR tool_name GLOB 'mcp.*'))")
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
  const file = database.prepare(`SELECT t.arguments,b.workspace_path FROM tool_calls t JOIN bots b ON b.id=t.bot_id
    WHERE t.id=? AND t.run_id=?`).get(input.toolCallId,input.runId);
  const target = file ? filePathPolicy(input.toolName, JSON.parse(String(file.arguments)),
    resolveBotWorkDirectory(String(file.workspace_path))) : undefined;
  if (target?.protectedPath) throw new Error('protected_path');
  database.prepare(`INSERT INTO approvals(id,bot_id,run_id,tool_call_id,requester_principal_id,permission_profile_id,permission_profile_version,
      request_digest,status,created_at,deadline_at,resolved_target_path) VALUES (?,?,?,?,?,?,?,?,'pending',?,?,?)`)
    .run(randomUUID(), String(approval.botId), input.runId, input.toolCallId,
      typeof approval.requesterPrincipalId === 'string' ? approval.requesterPrincipalId : null,
      String(approval.permissionProfileId), Number(approval.permissionProfileVersion), input.requestDigest,
      input.now, input.deadlineAt, target?.resolvedPath ?? null);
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
    WHEN tool_name IN ('write','edit','memory_write','todo','schedule') THEN 'conditional_idempotent'
    WHEN tool_name='shell' OR tool_name GLOB 'mcp.*' THEN 'unknown' ELSE 'read_only' END,updated_at=?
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
  const run = database.prepare(`SELECT r.bot_id,r.checkpoint,t.tool_name,t.status AS toolStatus FROM runs r JOIN tool_calls t ON t.run_id=r.id AND t.bot_id=r.bot_id WHERE r.id=? AND t.id=?`).get(input.runId,input.toolCallId) as Row | undefined;
  if (!run) throw new Error('Run disappeared while adopting Tool result.');
  // A result that arrives after cancellation must not rewrite the durable terminal
  // state or apply Memory/Schedule side effects for a call the Run already abandoned.
  if (['cancelled', 'abandoned', 'not_started'].includes(String(run.toolStatus))) {
    database.prepare('INSERT INTO audit_log(bot_id,run_id,action,decision,payload,created_at) VALUES (?,?,?,?,?,?)')
      .run(String(run.bot_id), input.runId, 'tool.result_late', 'ignored', json({
        toolCallId: input.toolCallId, tool: run.tool_name, toolStatus: run.toolStatus, reportedStatus: input.status,
      }), input.now);
    return;
  }
  const result = input.status !== 'succeeded' ? input.result
    : isMemoryTool(String(run.tool_name)) ? applyMemoryTool(database,input.runId,input.toolCallId,input.now)
    : run.tool_name === 'schedule' ? applyScheduleTool(database,input.runId,input.toolCallId,input.now) : input.result;
  // A completed invocation can still report a failed operation (for example a
  // revision conflict, an unavailable search provider, or a nonzero exit).
  const status = input.status === 'succeeded' && result !== null && typeof result === 'object'
    && ((result as Row).ok === false || run.tool_name === 'web.search' && (result as Row).status === 'unavailable')
    ? 'failed' : input.status;
  const event = status !== input.status ? 'tool.failed' : input.event;
  const updated = database.prepare(`UPDATE tool_calls SET status=?,logical_result=?,updated_at=? WHERE id=?
    AND status NOT IN ('cancelled','abandoned','not_started')`).run(status, json(result), input.now, input.toolCallId);
  if (updated.changes !== 1) throw new Error('tool_result_state_conflict');
  const state = JSON.parse(String(run.checkpoint || '{}')) as Row;
  const { pendingToolCallId: _pending, ...rest } = state;
  checkpoint(database, input.runId, 'consume_result', { step: Number(rest.step ?? 0) + 1 }, input.now, rest);
  database.prepare('INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,?,?,?)')
    .run(String(run.bot_id), input.runId, event,
      json({ toolCallId: input.toolCallId, status }), input.now);
  database.prepare('INSERT INTO audit_log(bot_id,run_id,action,decision,payload,created_at) VALUES (?,?,?,?,?,?)')
    .run(String(run.bot_id),input.runId,'tool.result',status,json({ toolCallId: input.toolCallId, tool: run.tool_name }),input.now);
}

export function markUnstartedToolsInTransaction(database: DatabaseSync, runId: string, reason: string, now: number): void {
  const pending = database.prepare("SELECT id FROM tool_calls WHERE run_id=? AND status IN ('proposed','evaluating')").all(runId) as Row[];
  for (const row of pending) {
    database.prepare("UPDATE tool_calls SET status='not_started',logical_result=?,updated_at=? WHERE id=?")
      .run(json({ ok: false, error: reason }), now, String(row.id));
  }
}

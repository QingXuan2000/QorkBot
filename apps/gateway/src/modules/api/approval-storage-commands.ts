import { z } from 'zod';
import type { GatewayConfig } from '../../config.js';
import { isConfiguredToolCapability } from '../execution/capabilities.js';
import { RuntimeConflictError } from '../runtime/bot-runtime.js';
import type { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';
import { parseRunInputSnapshot } from '../model/model-invocation-storage.js';

type Row = Record<string, unknown>;
export type ApprovalDecisionResult = {
  approvalId: string; runId: string; status: string; replayed: boolean; resume: boolean;
} | { error: 'not_found' };

const decisionSchema = z.strictObject({
  principalId: z.string().min(1), botId: z.string().min(1), approvalId: z.string().min(1),
  requestedDecision: z.enum(['approve', 'deny']), now: z.number().int().nonnegative(),
});

export function registerApprovalStorageCommands(processor: StorageWriteCommandProcessor, config: GatewayConfig): void {
  processor.register('api.approval.decide', (value) => decisionSchema.parse(value), (db, input) =>
    decideApprovalInTransaction(db, config, input));
}

function decideApprovalInTransaction(
  db: import('node:sqlite').DatabaseSync,
  config: GatewayConfig,
  input: z.infer<typeof decisionSchema>,
): ApprovalDecisionResult {
  const { principalId, botId, approvalId, requestedDecision, now } = input;
      const approval = db.prepare(`SELECT id,bot_id AS botId,run_id AS runId,tool_call_id AS toolCallId,
          permission_profile_id AS permissionProfileId,permission_profile_version AS permissionProfileVersion,
          request_digest AS requestDigest,status,decision,approver_principal_id AS approverPrincipalId,deadline_at AS deadlineAt
        FROM approvals WHERE bot_id=? AND id=?`).get(botId, approvalId) as Row | undefined;
      if (!approval) return { error: 'not_found' };

      const runId = String(approval.runId);
      const toolCallId = String(approval.toolCallId);
      const previousStatus = String(approval.status);
      if (previousStatus !== 'pending') {
        const sameDecision = (requestedDecision === 'approve' && approval.decision === 'approved')
          || (requestedDecision === 'deny' && approval.decision === 'denied');
        if (sameDecision && approval.approverPrincipalId === principalId) {
          return { approvalId, runId, status: previousStatus, replayed: true, resume: false };
        }
        throw new RuntimeConflictError('Approval is no longer pending.');
      }

            const run = db.prepare(`SELECT id,status,permission_profile_id AS permissionProfileId,input_snapshot AS inputSnapshot,
          checkpoint,cancellation_intent AS cancellationIntent FROM runs WHERE id=? AND bot_id=?`).get(runId, botId) as Row | undefined;
      const bot = db.prepare(`SELECT active_run_id AS activeRunId,current_permission_profile_id AS currentProfileId
        FROM bots WHERE id=? AND lifecycle_status='enabled'`).get(botId) as Row | undefined;
      const tool = db.prepare(`SELECT tool_name AS toolName,request_digest AS requestDigest,status
        FROM tool_calls WHERE id=? AND run_id=?`).get(toolCallId, runId) as Row | undefined;
      if (!run || !bot || !tool || run.status !== 'awaiting_approval' || bot.activeRunId !== runId
        || run.cancellationIntent !== null || tool.status !== 'awaiting_approval'
        || String(tool.requestDigest) !== String(approval.requestDigest)
        || String(run.permissionProfileId) !== String(approval.permissionProfileId)) {
        throw new RuntimeConflictError('Approval Run ownership or request state changed.');
      }

      let checkpoint: Row;
      let snapshot: Row;
      try {
        checkpoint = JSON.parse(String(run.checkpoint)) as Row;
        snapshot = parseRunInputSnapshot(String(run.inputSnapshot)) as unknown as Row;
      } catch {
        throw new RuntimeConflictError('Approval Run checkpoint is invalid.');
      }
      if (checkpoint.phase !== 'await_approval' || checkpoint.pendingToolCallId !== toolCallId
        || Number(checkpoint.approvalDeadlineAt) !== Number(approval.deadlineAt)
        || !Number.isFinite(Number(approval.deadlineAt))) {
        throw new RuntimeConflictError('Approval checkpoint no longer matches the request.');
      }

      const expire = () => {
        db.prepare(`UPDATE approvals SET status='expired',decision='expired',decision_reason='approval_deadline_expired',decided_at=?
          WHERE id=? AND status='pending'`).run(now, approvalId);
        db.prepare(`UPDATE tool_calls SET status='denied',logical_result=?,updated_at=? WHERE id=? AND status='awaiting_approval'`)
          .run(JSON.stringify({ ok: false, error: 'Approval deadline expired; request denied.' }), now, toolCallId);
        const { pendingToolCallId: _pending, approvalDeadlineAt: _deadline, ...rest } = checkpoint;
        db.prepare("UPDATE runs SET status='running',checkpoint=?,updated_at=? WHERE id=? AND status='awaiting_approval'")
          .run(JSON.stringify({ ...rest, phase: 'consume_result', step: Number(rest.step ?? 0) + 1, updatedAt: now }), now, runId);
        db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,'approval.expired',?,?)")
          .run(botId, runId, JSON.stringify({ approvalId, toolCallId }), now);
      };

      if (now >= Number(approval.deadlineAt)) {
        expire();
        return { approvalId, runId, status: 'expired', replayed: false, resume: true };
      }

      if (requestedDecision === 'deny') {
        db.prepare(`UPDATE approvals SET status='denied',decision='denied',approver_principal_id=?,decision_reason='approver_denied',decided_at=?
          WHERE id=? AND status='pending'`).run(principalId, now, approvalId);
        db.prepare(`UPDATE tool_calls SET status='denied',logical_result=?,updated_at=? WHERE id=? AND status='awaiting_approval'`)
          .run(JSON.stringify({ ok: false, error: 'Tool request denied by an approver.' }), now, toolCallId);
        const { pendingToolCallId: _pending, approvalDeadlineAt: _deadline, ...rest } = checkpoint;
        db.prepare("UPDATE runs SET status='running',checkpoint=?,updated_at=? WHERE id=? AND status='awaiting_approval'")
          .run(JSON.stringify({ ...rest, phase: 'consume_result', step: Number(rest.step ?? 0) + 1, updatedAt: now }), now, runId);
        db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,'approval.denied',?,?)")
          .run(botId, runId, JSON.stringify({ approvalId, toolCallId, approverPrincipalId: principalId }), now);
        return { approvalId, runId, status: 'denied', replayed: false, resume: true };
      }

      let currentProfile: { value: Row } | undefined;
      try {
        const row = db.prepare('SELECT id,version,profile FROM permission_profiles WHERE bot_id=$botId AND id=$id')
          .get({ $botId: botId, $id: String(bot.currentProfileId) }) as Row | undefined;
        if (row) currentProfile = { ...row, value: JSON.parse(String(row.profile)) as Row };
      } catch { currentProfile = undefined; }
      const originalProfile = (snapshot.permissionProfile ?? {}) as Row;
      const name = String(tool.toolName);
      const originallyRequested = (Array.isArray(originalProfile.askTools) && originalProfile.askTools.includes(name))
        || (Array.isArray(originalProfile.tools) && originalProfile.tools.includes(name));
      const currentlyAllowed = currentProfile && (
        (Array.isArray(currentProfile.value.tools) && currentProfile.value.tools.includes(name))
        || (Array.isArray(currentProfile.value.askTools) && currentProfile.value.askTools.includes(name))
      );
      if (!originallyRequested || !currentlyAllowed || !isConfiguredToolCapability(config, name)) {
        db.prepare(`UPDATE approvals SET status='denied',decision='denied',approver_principal_id=?,decision_reason='policy_revoked',decided_at=?
          WHERE id=? AND status='pending'`).run(principalId, now, approvalId);
        db.prepare(`UPDATE tool_calls SET status='denied',logical_result=?,updated_at=? WHERE id=? AND status='awaiting_approval'`)
          .run(JSON.stringify({ ok: false, error: 'Permission policy changed before approval was consumed.' }), now, toolCallId);
        const { pendingToolCallId: _pending, approvalDeadlineAt: _deadline, ...rest } = checkpoint;
        db.prepare("UPDATE runs SET status='running',checkpoint=?,updated_at=? WHERE id=? AND status='awaiting_approval'")
          .run(JSON.stringify({ ...rest, phase: 'consume_result', step: Number(rest.step ?? 0) + 1, updatedAt: now }), now, runId);
        db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,'approval.denied',?,?)")
          .run(botId, runId, JSON.stringify({ approvalId, toolCallId, reason: 'policy_revoked' }), now);
        return { approvalId, runId, status: 'denied', replayed: false, resume: true };
      }

      db.prepare(`UPDATE approvals SET status='consumed',decision='approved',approver_principal_id=?,decision_reason='approved',decided_at=?,consumed_at=?
        WHERE id=? AND status='pending'`).run(principalId, now, now, approvalId);
      db.prepare("UPDATE tool_calls SET status='intent_committed',idempotency_class='read_only',updated_at=? WHERE id=? AND status='awaiting_approval'")
        .run(now, toolCallId);
      const { pendingToolCallId: _pending, approvalDeadlineAt: _deadline, ...rest } = checkpoint;
      db.prepare("UPDATE runs SET status='running',checkpoint=?,updated_at=? WHERE id=? AND status='awaiting_approval'")
        .run(JSON.stringify({ ...rest, phase: 'execute_tool', pendingToolCallId: toolCallId, step: Number(rest.step ?? 0) + 1, updatedAt: now }), now, runId);
      db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,'approval.consumed',?,?)")
        .run(botId, runId, JSON.stringify({ approvalId, toolCallId, approverPrincipalId: principalId }), now);
      db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,'tool.intent_committed',?,?)")
        .run(botId, runId, JSON.stringify({ toolCallId, idempotencyClass: 'read_only', approvalId }), now);
      return { approvalId, runId, status: 'consumed', replayed: false, resume: true };

}

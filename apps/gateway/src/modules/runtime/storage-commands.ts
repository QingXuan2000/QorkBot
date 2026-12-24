import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { decideToolPermission } from '../execution/tool-permission-engine.js';
import { filePathPolicy } from '../execution/path-policy.js';
import { resolveBotWorkDirectory } from '../workspace/bot-workspace.js';
import { BOT_AVATAR_SHAPES } from '@qorkbot/gateway-contracts';
import type { BotRuntime } from './bot-runtime.js';
import type { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';
import {
  authorizeToolInTransaction,
  cancelPendingToolsInTransaction,
  createApprovalInTransaction,
  evaluateToolInTransaction,
  expireApprovalInTransaction,
  markUnstartedToolsInTransaction,
  recordToolResultInTransaction,
  transitionToolInTransaction,
} from './agent-loop-storage.js';

const admissionSchema = z.strictObject({
  principalId: z.string().min(1),
  botId: z.string().min(1),
  idempotencyKey: z.string().min(1).max(200),
  expectedHistoryRevision: z.number().int().positive(),
  content: z.string().min(1),
  adapter: z.enum(['native', 'openai-chat']).optional(),
});

const claimSchema = z.strictObject({ botId: z.string().min(1) });
const cancelSchema = z.strictObject({ runId: z.string().min(1), reason: z.string().min(1).max(200) });
const cancelPendingSchema = z.strictObject({ runId: z.string().min(1), now: z.number().int().nonnegative() });
const reserveStorageSchema = z.strictObject({ runId: z.string().min(1) });
const scheduledOccurrenceSchema = z.strictObject({
  jobId: z.string().min(1), jobRevision: z.number().int().positive(), expectedNextRunAt: z.number().int().nonnegative(),
  scheduledOccurrence: z.number().int().nonnegative(), nextRunAt: z.number().int().nonnegative(),
  heartbeatInstruction: z.string().max(8_192).optional(), now: z.number().int().nonnegative().optional(),
});
const missedOccurrenceSchema = z.strictObject({
  jobId: z.string().min(1), jobRevision: z.number().int().positive(), scheduledOccurrence: z.number().int().nonnegative(),
  nextRunAt: z.number().int().nonnegative(), now: z.number().int().nonnegative().optional(),
});
const manualJobAdmissionSchema = z.strictObject({
  principalId: z.string().min(1), jobId: z.string().min(1), expectedJobRevision: z.number().int().positive(),
  idempotencyKey: z.string().min(1).max(200), now: z.number().int().nonnegative().optional(),
});
const botPrincipalSchema = z.strictObject({ principalId: z.string().min(1), botId: z.string().min(1) });
const lifecycleSchema = botPrincipalSchema.extend({ target: z.enum(['enabled', 'paused']) });
const heartbeatUpdateSchema = z.strictObject({
  principalId: z.string().min(1), botId: z.string().min(1), expectedRevision: z.number().int().nonnegative(),
  update: z.strictObject({
    enabled: z.boolean().optional(), intervalMs: z.number().int().min(1_000).max(31_536_000_000).optional(),
  }),
});
const memoryWriteSchema = z.strictObject({
  principalId: z.string().min(1), botId: z.string().min(1).optional(), key: z.string().min(1), value: z.unknown(),
  contentTrust: z.enum(['trusted', 'untrusted', 'mixed', 'unknown']).optional(), provenance: z.array(z.unknown()).optional(),
});
const memoryReviseSchema = z.strictObject({
  principalId: z.string().min(1), botId: z.string().min(1).optional(), entryId: z.string().min(1),
  expectedRevision: z.number().int().positive(), value: z.unknown().optional(),
  contentTrust: z.enum(['trusted', 'untrusted', 'mixed', 'unknown']).optional(),
  provenance: z.array(z.unknown()).optional(), deleted: z.boolean().optional(),
});
const intervalJobCreateSchema = z.strictObject({
  principalId: z.string().min(1), botId: z.string().min(1), input: z.strictObject({
    id: z.string().optional(), name: z.string(), intervalMs: z.number().int().min(1_000).optional(),
    cron: z.string().max(120).optional(), timezone: z.string().max(100).optional(),
    missedTriggerPolicy: z.enum(['skip', 'coalesce']).optional(), overlapPolicy: z.enum(['skip', 'coalesce']).optional(),
    maxPendingRuns: z.number().int().min(1).max(32).optional(), content: z.string().max(20_000),
  }),
});
const intervalJobUpdateSchema = z.strictObject({
  principalId: z.string().min(1), jobId: z.string().min(1), expectedRevision: z.number().int().positive(),
  update: z.strictObject({
    name: z.string().optional(), intervalMs: z.number().int().min(1_000).optional(),
    cron: z.string().max(120).optional(), timezone: z.string().max(100).optional(),
    missedTriggerPolicy: z.enum(['skip', 'coalesce']).optional(), overlapPolicy: z.enum(['skip', 'coalesce']).optional(),
    maxPendingRuns: z.number().int().optional(), content: z.string().optional(),
  }),
});
const intervalJobStatusSchema = z.strictObject({
  principalId: z.string().min(1), jobId: z.string().min(1), expectedRevision: z.number().int().positive(),
  status: z.enum(['enabled', 'paused', 'deleted']),
});
const botCreateSchema = z.strictObject({
  principalId: z.string().min(1), input: z.strictObject({
    id: z.string().optional(), name: z.string(), workspacePath: z.string(), model: z.string(), soul: z.string().optional(),
    permissionProfile: z.record(z.string(), z.unknown()).optional(),
    avatarType: z.enum(BOT_AVATAR_SHAPES).optional(),
    avatarColor: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  }),
});
const botConfigurationSchema = z.strictObject({
  principalId: z.string().min(1), botId: z.string().min(1), expectedConfigRevision: z.number().int(),
  update: z.strictObject({
    name: z.string().optional(), workspacePath: z.string().optional(), model: z.string().optional(), soul: z.string().optional(),
    permissionProfile: z.record(z.string(), z.unknown()).optional(),
    avatarType: z.enum(BOT_AVATAR_SHAPES).optional(),
    avatarColor: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().optional(),
  }),
});
const permissionProfileDefaultsSchema = z.strictObject({
  principalId: z.string().min(1),
  expectedRevision: z.number().int().nonnegative(),
  profile: z.record(z.string(), z.unknown()),
});
const deleteBotBeginSchema = botPrincipalSchema;
const deleteBotCompleteSchema = botPrincipalSchema.extend({ workspaceCleanupComplete: z.boolean(), workspaceRetained: z.boolean().optional() });
const toolRunSchema = z.strictObject({ runId: z.string().min(1), toolCallId: z.string().min(1), now: z.number().int().nonnegative() });
const toolAuthorizeSchema = toolRunSchema.extend({
  evaluate: z.boolean().optional(),
  commitIntent: z.boolean().optional(),
});
const approvalCreateSchema = z.strictObject({
  runId: z.string().min(1), toolCallId: z.string().min(1), requestDigest: z.string().min(1),
  toolName: z.string().min(1), now: z.number().int().nonnegative(), deadlineAt: z.number().int().nonnegative(),
});
const approvalExpireSchema = z.strictObject({ runId: z.string().min(1), now: z.number().int().nonnegative() });
const toolTransitionSchema = z.strictObject({
  runId: z.string().min(1), toolCallId: z.string().min(1),
  from: z.enum(['authorized', 'intent_committed']), to: z.enum(['intent_committed', 'executing']),
  now: z.number().int().nonnegative(),
});
const toolResultSchema = z.strictObject({
  runId: z.string().min(1), toolCallId: z.string().min(1),
  status: z.enum(['succeeded', 'denied', 'failed']), result: z.unknown(),
  event: z.enum(['tool.denied', 'tool.protocol_failed', 'tool.succeeded']), now: z.number().int().nonnegative(),
});
const markUnstartedSchema = z.strictObject({ runId: z.string().min(1), reason: z.string().min(1).max(200), now: z.number().int().nonnegative() });
const settleSchema = z.strictObject({
  runId: z.string().min(1),
  target: z.enum(['completed', 'failed', 'aborted', 'abandoned']),
  finalContent: z.string().optional(),
  failureCode: z.enum(['context_limit_exceeded', 'model_budget_exceeded']).optional(),
  administratorPrincipalId: z.string().min(1).optional(),
});

export function registerRuntimeStorageCommands(processor: StorageWriteCommandProcessor, runtime: BotRuntime): void {
  processor.register('runtime.approval.reuse', (value) => toolRunSchema.parse(value), (db, input) => {
    const row = db.prepare(`SELECT t.bot_id,t.tool_name,t.arguments,t.request_digest,t.status,
      r.permission_profile_id,r.context_version,r.status AS run_status,r.trigger_type,
      b.current_permission_profile_id,b.active_run_id,p.version,p.profile
      FROM tool_calls t JOIN runs r ON r.id=t.run_id JOIN bots b ON b.id=r.bot_id
      JOIN permission_profiles p ON p.id=r.permission_profile_id AND p.bot_id=b.id
      WHERE t.id=? AND r.id=?`).get(input.toolCallId,input.runId);
    if (!row || row.status !== 'evaluating' || row.run_status !== 'running' || row.active_run_id !== input.runId
      || row.permission_profile_id !== row.current_permission_profile_id || row.trigger_type !== 'interactive') return { reused: false };
    const args = JSON.parse(String(row.arguments)) as Record<string, unknown>;
    const workspace = db.prepare('SELECT workspace_path FROM bots WHERE id=?').get(String(row.bot_id))?.workspace_path;
    const pathPolicy = filePathPolicy(String(row.tool_name), args,
      typeof workspace === 'string' && workspace ? resolveBotWorkDirectory(workspace) : '');
    const verdict = decideToolPermission({ name: String(row.tool_name), args, ...pathPolicy,
      profile: JSON.parse(String(row.profile)), interactive: true });
    if (verdict.decision !== 'ask' || verdict.onceOnly) return { reused: false };
    const grant = db.prepare(`SELECT * FROM tool_permission_grants WHERE bot_id=? AND permission_profile_id=?
      AND tool_name=? AND request_digest=? AND resolved_target_path IS ? AND (scope='always' OR (scope='session' AND context_version=?))
      ORDER BY created_at DESC LIMIT 1`).get(String(row.bot_id),String(row.permission_profile_id),String(row.tool_name),
      String(row.request_digest),pathPolicy.resolvedPath ?? null,Number(row.context_version));
    if (!grant) return { reused: false };
    const approvalId = randomUUID();
    db.prepare(`INSERT INTO approvals(id,bot_id,run_id,tool_call_id,approver_principal_id,permission_profile_id,
      permission_profile_version,request_digest,status,decision,decision_reason,created_at,deadline_at,decided_at,consumed_at,resolved_target_path)
      VALUES (?,?,?,?,?,?,?,?,'consumed','approved','stored_grant',?,?,?,?,?)`).run(
      approvalId,String(row.bot_id),input.runId,input.toolCallId,String(grant.principal_id),String(row.permission_profile_id),
      Number(row.version),String(row.request_digest),input.now,input.now+60000,input.now,input.now,pathPolicy.resolvedPath ?? null);
    db.prepare("UPDATE tool_calls SET status='intent_committed',idempotency_class=?,updated_at=? WHERE id=?")
      .run('conditional_idempotent',input.now,input.toolCallId);
    const checkpoint = JSON.parse(String(db.prepare('SELECT checkpoint FROM runs WHERE id=?').get(input.runId)?.checkpoint ?? '{}')) as Record<string, unknown>;
    db.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=?').run(JSON.stringify({ ...checkpoint,
      phase: 'execute_tool', pendingToolCallId: input.toolCallId, updatedAt: input.now }), input.now, input.runId);
    db.prepare('INSERT INTO audit_log(principal_id,bot_id,run_id,action,decision,payload,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(String(grant.principal_id),String(row.bot_id),input.runId,'tool.permission.reuse','allow',
        JSON.stringify({ toolCallId: input.toolCallId, approvalId, grantId: grant.id, requestDigest: row.request_digest }),input.now);
    return { reused: true };
  });
  processor.register('runtime.bot.create', (value) => botCreateSchema.parse(value), (database, input) =>
    ({ botId: runtime.createBotInTransaction(database, input.principalId, input.input) }));
  processor.register('runtime.bot.configure', (value) => botConfigurationSchema.parse(value), (database, input) => {
    runtime.updateBotConfigurationInTransaction(database, input.principalId, input.botId, input.expectedConfigRevision, input.update);
    return { updated: true };
  });
  processor.register('runtime.permission_defaults.set', (value) => permissionProfileDefaultsSchema.parse(value),
    (database, input) => ({
      revision: runtime.updatePermissionProfileDefaultsInTransaction(
        database,
        input.principalId,
        input.expectedRevision,
        input.profile,
      ),
    }));
  processor.register('runtime.bot.delete.begin', (value) => deleteBotBeginSchema.parse(value), (database, input) => {
    runtime.beginDeleteBotInTransaction(database, input.principalId, input.botId);
    return { deleting: true };
  });
  processor.register('runtime.bot.delete.complete', (value) => deleteBotCompleteSchema.parse(value), (database, input) => {
    runtime.completeDeleteBotInTransaction(database, input.principalId, input.botId, input.workspaceCleanupComplete, input.workspaceRetained === true);
    return { deleted: true };
  });
  processor.register('runtime.bot.context.reset', (value) => botPrincipalSchema.parse(value), (database, input) =>
    ({ contextVersion: runtime.resetContextInTransaction(database, input.principalId, input.botId) }));
  processor.register('runtime.bot.lifecycle.set', (value) => lifecycleSchema.parse(value), (database, input) => {
    runtime.setLifecycleInTransaction(database, input.principalId, input.botId, input.target);
    return { updated: true };
  });
  processor.register('runtime.heartbeat.update', (value) => heartbeatUpdateSchema.parse(value), (database, input) => {
    runtime.updateHeartbeatInTransaction(database, input.principalId, input.botId, input.expectedRevision, input.update);
    return { updated: true };
  });
  processor.register('runtime.memory.put', (value) => memoryWriteSchema.parse(value), (database, input) =>
    ({ revision: runtime.putMemoryInTransaction(database, input.principalId, input) }));
  processor.register('runtime.memory.revise', (value) => memoryReviseSchema.parse(value), (database, input) =>
    runtime.reviseMemoryInTransaction(database, input.principalId, input));
  processor.register('runtime.job.create', (value) => intervalJobCreateSchema.parse(value), (database, input) =>
    ({ jobId: runtime.createIntervalJobInTransaction(database, input.principalId, input.botId, input.input) }));
  processor.register('runtime.job.update', (value) => intervalJobUpdateSchema.parse(value), (database, input) => {
    runtime.updateIntervalJobInTransaction(database, input.principalId, input.jobId, input.expectedRevision, input.update);
    return { updated: true };
  });
  processor.register('runtime.job.set_status', (value) => intervalJobStatusSchema.parse(value), (database, input) => {
    runtime.setIntervalJobStatusInTransaction(database, input.principalId, input.jobId, input.expectedRevision, input.status);
    return { updated: true };
  });
  processor.register('runtime.admission.admit', (value) => admissionSchema.parse(value),
    (database, input) => runtime.admitMessageInTransaction(database, input));
  processor.register('runtime.run.claim', (value) => claimSchema.parse(value), (database, input) => {
    const claimed = runtime.claimNextInTransaction(database, input.botId);
    // Keep the durable IPC ledger result bounded. The Gateway reads the committed snapshot after ACK.
    return claimed ? { runId: claimed.runId, runDeadlineAt: claimed.runDeadlineAt } : null;
  });
  processor.register('runtime.run.reserve_storage', (value) => reserveStorageSchema.parse(value), (database, input) =>
    ({ reserved: runtime.tryReserveStorageInTransaction(database, input.runId) }));
  processor.register('runtime.job.admit_occurrence', (value) => scheduledOccurrenceSchema.parse(value), (database, input) =>
    runtime.admitScheduledOccurrenceInTransaction(database, input));
  processor.register('runtime.job.skip_missed_occurrence', (value) => missedOccurrenceSchema.parse(value), (database, input) =>
    ({ skipped: runtime.skipMissedJobOccurrenceInTransaction(database, input) }));
  processor.register('runtime.job.admit_manual', (value) => manualJobAdmissionSchema.parse(value), (database, input) =>
    runtime.admitManualJobInTransaction(database, input));
  processor.register('runtime.run.cancel', (value) => cancelSchema.parse(value), (database, input) => {
    runtime.requestCancellationInTransaction(database, input.runId, input.reason);
    return { requested: true };
  });
  processor.register('runtime.run.cancel_pending', (value) => cancelPendingSchema.parse(value), (database, input) => {
    cancelPendingToolsInTransaction(database, input.runId, input.now);
    return { cancelled: true };
  });
  processor.register('runtime.tool.evaluate', (value) => toolRunSchema.extend({
    verdict: z.strictObject({ decision: z.enum(['allow','ask','deny']), rule: z.string().max(128), onceOnly: z.boolean() }).optional(),
  }).parse(value), (database, input) => {
    evaluateToolInTransaction(database, input.runId, input.toolCallId, input.now);
    if (input.verdict) {
      const call = database.prepare('SELECT bot_id,tool_name,request_digest FROM tool_calls WHERE id=? AND run_id=?')
        .get(input.toolCallId, input.runId);
      if (!call) throw new Error('tool_call_missing');
      database.prepare('INSERT INTO audit_log(bot_id,run_id,action,decision,payload,created_at) VALUES (?,?,?,?,?,?)')
        .run(String(call.bot_id), input.runId, 'tool.permission', input.verdict.decision, JSON.stringify({
          toolCallId: input.toolCallId, tool: call.tool_name, requestDigest: call.request_digest,
          rule: input.verdict.rule, onceOnly: input.verdict.onceOnly,
        }), input.now);
    }
    return { evaluated: true };
  });
  processor.register('runtime.approval.create', (value) => approvalCreateSchema.parse(value), (database, input) =>
    createApprovalInTransaction(database, input));
  processor.register('runtime.tool.authorize', (value) => toolAuthorizeSchema.parse(value), (database, input) => {
    if (input.evaluate) evaluateToolInTransaction(database, input.runId, input.toolCallId, input.now);
    authorizeToolInTransaction(database, input.runId, input.toolCallId, input.now);
    if (input.commitIntent) {
      transitionToolInTransaction(database, {
        runId: input.runId, toolCallId: input.toolCallId, from: 'authorized', to: 'intent_committed', now: input.now,
      });
    }
    return { authorized: true, ...(input.commitIntent ? { intentCommitted: true } : {}) };
  });
  processor.register('runtime.approval.expire', (value) => approvalExpireSchema.parse(value), (database, input) =>
    expireApprovalInTransaction(database, input.runId, input.now));
  processor.register('runtime.tool.transition', (value) => toolTransitionSchema.parse(value), (database, input) => {
    transitionToolInTransaction(database, input);
    return { transitioned: true };
  });
  processor.register('runtime.tool.result', (value) => toolResultSchema.parse(value), (database, input) => {
    recordToolResultInTransaction(database, input);
    return { recorded: true };
  });
  processor.register('runtime.tool.mark_unstarted', (value) => markUnstartedSchema.parse(value), (database, input) => {
    markUnstartedToolsInTransaction(database, input.runId, input.reason, input.now);
    return { marked: true };
  });
  processor.register('runtime.run.settle', (value) => settleSchema.parse(value), (database, input) => {
    runtime.settleRunInTransaction(database, input);
    return { settled: true };
  });
}

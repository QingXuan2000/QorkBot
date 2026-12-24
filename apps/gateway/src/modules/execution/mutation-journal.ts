import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { basename, relative, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import { filePathPolicy } from './path-policy.js';
import { resolveBotWorkDirectory } from '../workspace/bot-workspace.js';
import { canonicalJson } from '../../supervisor/evidence.js';
import { transitionToolInTransaction } from '../runtime/agent-loop-storage.js';

export interface ExecutionMutationPlanInput {
  executionId: string;
  requestId: string;
  toolCallId: string;
  tool: 'write' | 'edit';
  relativePath: string;
  targetIdentityDigest: string;
  beforeContentDigest: string;
  beforeMetadataDigest: string | null;
  afterContentDigest: string;
  afterMetadataDigest: string | null;
  protocolVersion: number;
  now: number;
}

export interface PersistedMutationPlan {
  planDigest: string;
  acknowledgedAt: number;
  replayed: boolean;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Commits the immutable plan before an Engine may replace its target file. */
export function persistExecutionMutationPlan(db: DatabaseSync, input: ExecutionMutationPlanInput): PersistedMutationPlan {
  if (!input.relativePath || input.relativePath.startsWith('/') || input.relativePath.includes('\\')
    || input.relativePath.includes('\0') || input.relativePath.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('mutation_target_path_invalid');
  }
  if (input.beforeContentDigest === input.afterContentDigest
    && input.beforeMetadataDigest === input.afterMetadataDigest) {
    throw new Error('mutation_noop_must_not_be_planned');
  }

  const execution = db.prepare(`SELECT e.bot_id AS botId,e.tool_call_id AS toolCallId,e.request_id AS requestId,r.id AS runId,
      e.purpose,e.lifecycle_status AS lifecycleStatus,
      e.launch_status AS launchStatus,e.start_status AS startStatus,e.process_status AS processStatus,e.outcome,
      t.tool_name AS toolName,t.status AS toolStatus,t.current_execution_id AS currentExecutionId,
      r.status AS runStatus,r.cancellation_intent AS cancellationIntent
    FROM execution_instances e
    JOIN tool_calls t ON t.id=e.tool_call_id AND t.bot_id=e.bot_id
    JOIN runs r ON r.id=t.run_id AND r.bot_id=t.bot_id
    WHERE e.id=?`).get(input.executionId) as {
      botId: string; toolCallId: string; requestId: string; runId: string; purpose: string; lifecycleStatus: string; launchStatus: string;
      startStatus: string; processStatus: string; outcome: string; toolName: string; toolStatus: string;
      currentExecutionId: string | null; runStatus: string; cancellationIntent: string | null;
    } | undefined;
  if (!execution) throw new Error('execution_not_found');
  const target = db.prepare(`SELECT t.arguments,b.workspace_path,a.resolved_target_path FROM tool_calls t
    JOIN bots b ON b.id=t.bot_id LEFT JOIN approvals a ON a.tool_call_id=t.id AND a.status='consumed' AND a.decision='approved'
    WHERE t.id=? AND t.bot_id=?`).get(input.toolCallId,execution.botId);
  if (!target) throw new Error('mutation_target_missing');
  const workspaceDirectory = resolveBotWorkDirectory(String(target.workspace_path));
  const pathPolicy = filePathPolicy(input.tool, JSON.parse(String(target.arguments)), workspaceDirectory);
  if (pathPolicy.protectedPath || !pathPolicy.resolvedPath || (pathPolicy.outsideWorkspace
    ? target.resolved_target_path !== pathPolicy.resolvedPath || input.relativePath !== basename(pathPolicy.resolvedPath)
    : input.relativePath !== relative(realpathSync(workspaceDirectory), pathPolicy.resolvedPath).split(sep).join('/'))) {
    throw new Error('mutation_target_changed');
  }
  const prior = db.prepare('SELECT plan_digest AS planDigest,acknowledged_at AS acknowledgedAt FROM execution_mutation_plans WHERE execution_id=?')
    .get(input.executionId) as { planDigest: string; acknowledgedAt: number } | undefined;
  const expectedToolStatus = prior ? 'executing' : 'intent_committed';
  if (execution.toolCallId !== input.toolCallId || execution.requestId !== input.requestId
    || execution.toolName !== input.tool || execution.purpose !== 'tool_attempt'
    || execution.lifecycleStatus !== 'active' || !['consumed','revoking'].includes(execution.launchStatus) || execution.startStatus !== 'started'
    || execution.processStatus !== 'active' || execution.outcome !== 'pending' || execution.toolStatus !== expectedToolStatus
    || execution.currentExecutionId !== input.executionId || execution.runStatus !== 'running' || execution.cancellationIntent !== null) {
    throw new Error('mutation_execution_not_authorized');
  }

  const plan = {
    executionId: input.executionId,
    requestId: input.requestId,
    toolCallId: input.toolCallId,
    botId: execution.botId,
    tool: input.tool,
    relativePath: input.relativePath,
    targetIdentityDigest: input.targetIdentityDigest,
    beforeContentDigest: input.beforeContentDigest,
    beforeMetadataDigest: input.beforeMetadataDigest,
    afterContentDigest: input.afterContentDigest,
    afterMetadataDigest: input.afterMetadataDigest,
    protocolVersion: input.protocolVersion,
  };
  const planDigest = sha256(canonicalJson(plan));
  if (prior) {
    if (prior.planDigest !== planDigest) throw new Error('mutation_plan_conflict');
    return { planDigest, acknowledgedAt: Number(prior.acknowledgedAt), replayed: true };
  }
  db.prepare(`INSERT INTO execution_mutation_plans(execution_id,bot_id,tool_call_id,request_id,tool,relative_path,
    target_identity_digest,before_content_digest,before_metadata_digest,after_content_digest,after_metadata_digest,
    protocol_version,plan_digest,acknowledged_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(input.executionId, execution.botId, input.toolCallId, input.requestId, input.tool, input.relativePath,
      input.targetIdentityDigest, input.beforeContentDigest, input.beforeMetadataDigest, input.afterContentDigest,
      input.afterMetadataDigest, input.protocolVersion, planDigest, input.now);
  transitionToolInTransaction(db, {
    runId: execution.runId,
    toolCallId: input.toolCallId,
    from: 'intent_committed',
    to: 'executing',
    now: input.now,
  });
  return { planDigest, acknowledgedAt: input.now, replayed: false };
}

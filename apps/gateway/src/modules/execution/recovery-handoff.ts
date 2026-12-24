import { realpathSync, statSync } from 'node:fs';
import type { GatewayStore } from '../store/sqlite-store.js';
import type { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import type { DurableExecutionRecoveryHandoff } from './receipt-spool.js';
import { createExecutionWriteQueue } from './storage-commands.js';
import { mutationTempNamespace } from './mutation-temp.js';
import { resolveBotWorkDirectory } from '../workspace/bot-workspace.js';

export interface RecoveryHandoffImportResult {
  evidenceCount: number;
  replayedEvidenceCount: number;
  receiptImported: boolean;
  executionOutcome: 'not_started' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
}

/** Reconciles one signed Worker/Supervisor handoff before the ordinary owned-Run Recovery Gate. */
export async function importExecutionRecoveryHandoff(
  store: GatewayStore,
  input: DurableExecutionRecoveryHandoff,
  now = Date.now(),
  writes?: StorageWriteCommandQueue,
): Promise<RecoveryHandoffImportResult> {
  const writeQueue = writes ?? createExecutionWriteQueue(store);
  const handoff = input?.handoff;
  if (!input || input.version !== 1 || typeof input.workerIdentity !== 'string'
    || !input.workerIdentity.trim() || !Number.isSafeInteger(input.createdAt) || input.createdAt < 0
    || input.createdAt > now || !handoff || typeof handoff.executionId !== 'string'
    || !handoff.executionId.trim() || !Array.isArray(handoff.evidence) || handoff.evidence.length < 2
    || handoff.evidence.length > 128) throw new Error('recovery_handoff_invalid');

  const execution = store.read((db) => db.prepare(`SELECT e.anchor_identity AS anchorIdentity,e.launch_status AS launchStatus,
      e.lifecycle_status AS lifecycleStatus,e.start_status AS startStatus,e.outcome,e.effect_status AS effectStatus,
      t.tool_name AS toolName,t.idempotency_class AS idempotencyClass,COALESCE(b.retained_workspace_path,b.workspace_path) AS workspacePath,
      (SELECT relative_path FROM execution_mutation_plans WHERE execution_id=e.id) AS mutationPath
    FROM execution_instances e JOIN tool_calls t ON t.id=e.tool_call_id AND t.bot_id=e.bot_id
    JOIN bots b ON b.id=e.bot_id WHERE e.id=?`)
    .get(handoff.executionId) as {
      anchorIdentity: string; launchStatus: string; lifecycleStatus: string; startStatus: string;
      outcome: string; effectStatus: string; toolName: string; idempotencyClass: string;
      workspacePath: string; mutationPath: string | null;
    } | undefined);
  if (!execution) throw new Error('recovery_execution_not_found');
  const readOnly = ['read','stat','list','glob','grep','bash'].includes(execution.toolName)
    && execution.idempotencyClass === 'read_only';
  const mutation = ['write','edit'].includes(execution.toolName) && execution.idempotencyClass === 'conditional_idempotent';
  if (!readOnly && !mutation) {
    throw new Error('recovery_handoff_capability_not_supported');
  }
  let anchor: Record<string, unknown>;
  try { anchor = JSON.parse(execution.anchorIdentity) as Record<string, unknown>; }
  catch { throw new Error('recovery_anchor_invalid'); }
  if (anchor.workerIdentity !== input.workerIdentity) throw new Error('recovery_worker_identity_mismatch');

  // Close the authorization gate before accepting closure facts. A Worker can
  // disappear while authorization is pending or issued; closure evidence is
  // only valid against the revoking state.
  if (!['closed', 'revoking'].includes(execution.launchStatus)) {
    await writeQueue.submitCommand('execution.launch.revoke', { executionId: handoff.executionId });
  }

  const ids = new Set<string>();
  let replayedEvidenceCount = 0;
  for (const record of handoff.evidence) {
    if (!record || typeof record.id !== 'string' || !record.id.trim() || ids.has(record.id)
      || !record.evidence || record.evidence.executionId !== handoff.executionId) {
      throw new Error('recovery_evidence_invalid');
    }
    ids.add(record.id);
    const result = await writeQueue.submitCommand('execution.evidence.import', { executionId: handoff.executionId, record, now });
    if (result.result === true) replayedEvidenceCount++;
  }

  const processStarted = handoff.evidence.some((record) => record.evidence.evidenceType === 'process_started');
  const processStopped = [...handoff.evidence].reverse().find((record) => record.evidence.evidenceType === 'process_stopped');
  const toolLaunchAttempted = processStopped?.evidence.payload.toolLaunchAttempted === true;
  if (!processStopped || !handoff.evidence.some((record) => record.evidence.evidenceType === 'launch_gate_closed')
    || !handoff.evidence.some((record) => record.evidence.evidenceType === 'resource_group_closed')) {
    throw new Error('recovery_closure_evidence_missing');
  }

  const current = store.read((db) => db.prepare(`SELECT launch_status AS launchStatus,lifecycle_status AS lifecycleStatus,
      start_status AS startStatus,outcome,effect_status AS effectStatus FROM execution_instances WHERE id=?`)
    .get(handoff.executionId) as {
      launchStatus: string; lifecycleStatus: string; startStatus: string; outcome: string; effectStatus: string;
    } | undefined);
  if (!current) throw new Error('recovery_execution_not_found');
  if (current.startStatus === 'not_started' && processStarted
    && ['consumed','revoking'].includes(current.launchStatus) && current.lifecycleStatus === 'launching') {
    await writeQueue.submitCommand('execution.start.mark_started', { executionId: handoff.executionId, now });
  }

  const afterStart = store.read((db) => db.prepare(`SELECT launch_status AS launchStatus,lifecycle_status AS lifecycleStatus,
      start_status AS startStatus,outcome FROM execution_instances WHERE id=?`)
    .get(handoff.executionId) as { launchStatus: string; lifecycleStatus: string; startStatus: string; outcome: string } | undefined);
  if (!afterStart) throw new Error('recovery_execution_not_found');
  const afterRevoke = store.read((db) => db.prepare(`SELECT launch_status AS launchStatus,lifecycle_status AS lifecycleStatus,
      start_status AS startStatus,outcome FROM execution_instances WHERE id=?`)
    .get(handoff.executionId) as { launchStatus: string; lifecycleStatus: string; startStatus: string; outcome: string } | undefined);
  if (!afterRevoke) throw new Error('recovery_execution_not_found');

  if (afterRevoke.launchStatus !== 'closed') {
    if (!toolLaunchAttempted) {
      if (handoff.receipt && handoff.receipt.outcome !== 'not_started') throw new Error('recovery_receipt_outcome_mismatch');
      await writeQueue.submitCommand('execution.close', { executionId: handoff.executionId, input: { outcome: 'not_started', effectStatus: 'none', now } });
    } else {
      if (afterRevoke.startStatus === 'not_started') await writeQueue.submitCommand('execution.start.mark_unknown', { executionId: handoff.executionId, now });
      const outcome = handoff.receipt?.outcome ?? 'unknown';
      const effectStatus = handoff.receipt?.effectStatus ?? (mutation ? 'unknown' : 'none');
      if (outcome === 'not_started' || readOnly && effectStatus !== 'none'
        || mutation && outcome === 'succeeded' && effectStatus === 'confirmed'
          && !store.read((db) => Boolean(db.prepare('SELECT 1 FROM execution_mutation_plans WHERE execution_id=?')
            .get(handoff.executionId)))) {
        throw new Error('recovery_receipt_outcome_mismatch');
      }
      await writeQueue.submitCommand('execution.close', { executionId: handoff.executionId, input: {
        outcome,
        effectStatus,
        now,
      } });
    }
  }

  if (mutation && execution.mutationPath) {
    // A deleted Bot's retained workspace may now belong to a different Bot.
    const reassigned = store.read((db) => db.prepare(`SELECT 1 FROM bots b JOIN execution_instances e ON e.bot_id<>b.id
      WHERE e.id=? AND b.workspace_path=? AND b.lifecycle_status<>'deleted' LIMIT 1`)
      .get(handoff.executionId, execution.workspacePath));
    if (reassigned) throw new Error('recovery_workspace_reassigned');
    let workspaceRoot: string | undefined;
    try {
      workspaceRoot = realpathSync(resolveBotWorkDirectory(execution.workspacePath));
      if (!statSync(workspaceRoot).isDirectory()) throw new Error('recovery_workspace_invalid');
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
    if (workspaceRoot) {
      const nativeBinding = await import('@qorkbot/native-binding');
      nativeBinding.cleanupMutationTemp(workspaceRoot, execution.mutationPath, mutationTempNamespace(handoff.executionId));
    }
  }

  if (handoff.receipt) await writeQueue.submitCommand('execution.receipt.import', { receipt: handoff.receipt, now });
  const closed = store.read((db) => db.prepare('SELECT outcome FROM execution_instances WHERE id=?')
    .get(handoff.executionId) as { outcome: RecoveryHandoffImportResult['executionOutcome'] } | undefined);
  if (!closed || !['not_started','succeeded','failed','cancelled','unknown'].includes(closed.outcome)) {
    throw new Error('recovery_execution_not_closed');
  }
  return {
    evidenceCount: handoff.evidence.length,
    replayedEvidenceCount,
    receiptImported: Boolean(handoff.receipt),
    executionOutcome: closed.outcome,
  };
}

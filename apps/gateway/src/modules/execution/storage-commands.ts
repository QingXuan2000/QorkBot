import { z } from 'zod';
import type { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';
import { StorageWriteCommandProcessor as Processor } from '../store/storage-write-processor.js';
import { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import type { GatewayStore } from '../store/sqlite-store.js';
import { persistExecutionMutationPlan } from './mutation-journal.js';
import { adoptImportedExecutionReceipt, importExecutionReceipt, parseReceipt, type SignedExecutionReceipt } from './receipts.js';
import {
  beginExecutionPreparation, closeExecution, consumeLaunchAuthorization, importRecoveryEvidence, issueLaunchAuthorization,
  markExecutionPrepared, markExecutionStarted, markExecutionStartUnknown, recordSupervisorEvidence, registerExecutionAnchor,
  revokeLaunchAuthorization,
} from './registry.js';

const id = z.string().min(1).max(256);
const digest = z.string().regex(/^[a-f0-9]{64}$/i);
const now = z.number().int().nonnegative();
const identitySchema = z.strictObject({
  deploymentId: id, executionId: id, backend: id, hostBootId: id, resourceGroupKey: id, workerIdentity: id,
  backendIdentity: id.optional(), supervisorPid: z.number().int().positive().optional(), supervisorStartTime: id.optional(), supervisorPublicKey: z.string().min(1).max(512),
});
const signedEvidenceSchema = z.strictObject({
  version: z.literal(1), executionId: id,
  evidenceType: z.enum(['resource_prepared','process_started','launch_gate_closed','resource_group_closed','process_stopped']),
  createdAt: now, payload: z.record(z.string(), z.unknown()), signature: z.string().min(1).max(2048),
});
const registerSchema = z.strictObject({
  executionId: id, requestId: id, botId: id, toolCallId: id, workerIdentity: id,
  purpose: z.enum(['tool_attempt','reconciliation']), attemptOrdinal: z.number().int().positive(), permissionProfileId: id,
  effectiveProfile: z.record(z.string(), z.unknown()), effectiveProfileDigest: digest, permissionDigest: digest, sandboxProfileDigest: digest,
  anchor: identitySchema, latestStartAt: now, executionDeadlineAt: now, now: now.optional(),
  authorize: z.boolean().optional(),
});
const executionNowSchema = z.strictObject({ executionId: id, now: now.optional() });
const supervisorEvidenceSchema = z.strictObject({ executionId: id, evidence: z.strictObject({
  evidenceType: z.enum(['resource_prepared','process_started','launch_gate_closed','resource_group_closed','process_stopped']),
  payload: z.record(z.string(), z.unknown()), signature: z.string().min(1).max(2048), now: now.optional(),
}) });
const importEvidenceSchema = z.strictObject({ executionId: id, record: z.strictObject({ id, evidence: signedEvidenceSchema }), now: now.optional() });
const authorizeLaunchSchema = z.strictObject({ executionId: id, evidence: supervisorEvidenceSchema.shape.evidence,
  input: z.strictObject({ requestId: id, workerIdentity: id, requestDigest: digest, permissionDigest: digest,
    sandboxProfileDigest: digest, now: now.optional() }) });
const closeSchema = z.strictObject({ executionId: id, input: z.strictObject({
  outcome: z.enum(['not_started','succeeded','failed','cancelled','unknown']), effectStatus: z.enum(['none','confirmed','possible','unknown']), now: now.optional(),
}) });
const mutationDigest = z.string().regex(/^[a-f0-9]{64}$/);
const mutationPlanSchema = z.strictObject({ executionId: id, requestId: id, toolCallId: id, tool: z.enum(['write','edit']),
  relativePath: z.string().min(1).max(4096), targetIdentityDigest: mutationDigest,
  beforeContentDigest: z.union([z.literal('absent'), mutationDigest]), beforeMetadataDigest: mutationDigest.nullable(),
  afterContentDigest: mutationDigest, afterMetadataDigest: mutationDigest.nullable(), protocolVersion: z.number().int().positive(), now });

export type AuthorizeExecutionTool = (
  database: import('node:sqlite').DatabaseSync,
  botId: string,
  toolCallId: string,
  now: number,
) => void;

export function registerExecutionStorageCommands(
  processor: StorageWriteCommandProcessor,
  authorizeExecutionTool?: AuthorizeExecutionTool,
): void {
  processor.register('execution.mutation.plan.persist', (value) => mutationPlanSchema.parse(value), (db, input) =>
    persistExecutionMutationPlan(db, input));
  processor.register('execution.anchor.register', (value) => registerSchema.parse(value), (db, input) => registerExecutionAnchor(db, input));
  processor.register('execution.prepare.register', (value) => registerSchema.parse(value), (db, input) => {
    if (input.authorize) {
      if (!authorizeExecutionTool) throw new Error('execution_tool_authorization_unavailable');
      authorizeExecutionTool(db, input.botId, input.toolCallId, input.now ?? Date.now());
    }
    const authorization = registerExecutionAnchor(db, input);
    beginExecutionPreparation(db, input.executionId, input.now);
    return authorization;
  });
  processor.register('execution.preparation.begin', (value) => executionNowSchema.parse(value), (db, input) => {
    beginExecutionPreparation(db, input.executionId, input.now); return { ok: true };
  });
  processor.register('execution.evidence.record', (value) => supervisorEvidenceSchema.parse(value), (db, input) => recordSupervisorEvidence(db, input.executionId, input.evidence));
  processor.register('execution.prepare.authorize', (value) => authorizeLaunchSchema.parse(value), (db, input) => {
    const evidenceId = recordSupervisorEvidence(db, input.executionId, input.evidence);
    markExecutionPrepared(db, input.executionId, input.evidence.now);
    const now = input.input.now ?? Date.now();
    issueLaunchAuthorization(db, input.executionId, { permissionDigest: input.input.permissionDigest,
      sandboxProfileDigest: input.input.sandboxProfileDigest, now });
    const authorization = consumeLaunchAuthorization(db, input.executionId, { ...input.input, now });
    return { evidenceId, authorization };
  });
  processor.register('execution.evidence.import', (value) => importEvidenceSchema.parse(value), (db, input) => importRecoveryEvidence(db, input.executionId, input.record, input.now));
  processor.register('execution.start.mark_unknown', (value) => executionNowSchema.parse(value), (db, input) => {
    markExecutionStartUnknown(db, input.executionId, input.now); return { ok: true };
  });
  processor.register('execution.preparation.complete', (value) => executionNowSchema.parse(value), (db, input) => {
    markExecutionPrepared(db, input.executionId, input.now); return { ok: true };
  });
  processor.register('execution.start.mark_started', (value) => executionNowSchema.parse(value), (db, input) => {
    markExecutionStarted(db, input.executionId, input.now); return { ok: true };
  });
  processor.register('execution.start.commit', (value) => supervisorEvidenceSchema.parse(value), (db, input) => {
    recordSupervisorEvidence(db, input.executionId, input.evidence);
    markExecutionStarted(db, input.executionId, input.evidence.now);
    revokeLaunchAuthorization(db, input.executionId);
    return { ok: true };
  });
  processor.register('execution.launch.revoke', (value) => z.strictObject({ executionId: id }).parse(value), (db, input) => revokeLaunchAuthorization(db, input.executionId));
  processor.register('execution.close', (value) => closeSchema.parse(value), (db, input) => {
    closeExecution(db, input.executionId, input.input); return { ok: true };
  });
  processor.register('execution.close.with_evidence', (value) => z.strictObject({
    executionId: id,
    evidence: z.array(supervisorEvidenceSchema.shape.evidence).min(1).max(4),
    input: closeSchema.shape.input,
  }).parse(value), (db, input) => {
    for (const evidence of input.evidence) recordSupervisorEvidence(db, input.executionId, evidence);
    closeExecution(db, input.executionId, input.input);
    return { ok: true };
  });
  processor.register('execution.receipt.import', (value) => z.strictObject({ receipt: z.custom<SignedExecutionReceipt>((item) => {
    try { parseReceipt(item as SignedExecutionReceipt); return true; } catch { return false; }
  }), now }).parse(value), (db, input) => importExecutionReceipt(db, input.receipt, input.now));
  processor.register('execution.receipt.import_and_adopt', (value) => z.strictObject({ receipt: z.custom<SignedExecutionReceipt>((item) => {
    try { parseReceipt(item as SignedExecutionReceipt); return true; } catch { return false; }
  }), now }).parse(value), (db, input) => {
    const imported = importExecutionReceipt(db, input.receipt, input.now);
    const adopted = adoptImportedExecutionReceipt(db, input.receipt.executionId, input.now);
    return { ...imported, adopted };
  });
  processor.register('execution.receipt.adopt', (value) => z.strictObject({ executionId: id, now: now.optional() }).parse(value),
    (db, input) => adoptImportedExecutionReceipt(db, input.executionId, input.now));
  processor.register('execution.receipt.spool_deleted', (value) => z.strictObject({ executionId: id, now }).parse(value), (db, input) => {
    const changed = db.prepare(`UPDATE execution_receipts SET spool_deleted_at=?
      WHERE execution_id=? AND adopted_at IS NOT NULL AND spool_deleted_at IS NULL`).run(input.now, input.executionId);
    if (changed.changes === 0) {
      const current = db.prepare('SELECT spool_deleted_at FROM execution_receipts WHERE execution_id=?').get(input.executionId) as { spool_deleted_at: number | null } | undefined;
      if (!current || current.spool_deleted_at === null) throw new Error('adoption_required');
    }
    return { ok: true };
  });
}

/** Local command transport for direct module fixtures; production injects the shared Gateway queue. */
export function createExecutionWriteQueue(store: GatewayStore): StorageWriteCommandQueue {
  const processor = new Processor(store);
  registerExecutionStorageCommands(processor);
  return new StorageWriteCommandQueue(processor);
}

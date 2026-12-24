import { createHash, verify } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { GatewayStore } from '../store/sqlite-store.js';
import { mutationPlanDigest, parseNativeMessage } from '../../worker/protocol.js';
import { parseStoredExecutionReceiptPayload, serializeStoredExecutionReceiptPayload } from './receipt-storage.js';
import { verifyMutationAppliedReceipt } from '../../supervisor/mutation-receipt.js';
import {
  canonicalJson,
  parseSupervisorPublicKey,
  verifySignedSupervisorEvidence,
  type SignedSupervisorEvidence,
} from '../../supervisor/evidence.js';

export type ExecutionReceiptOutcome = 'not_started' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
export type ExecutionReceiptEffectStatus = 'none' | 'confirmed' | 'possible' | 'unknown';
const TOOL_RESULT_REFERENCE_THRESHOLD_BYTES = 1_024;

export interface SignedExecutionReceipt {
  version: 1;
  executionId: string;
  requestId: string;
  anchorDigest: string;
  profileDigest: string;
  outcome: ExecutionReceiptOutcome;
  effectStatus: ExecutionReceiptEffectStatus;
  result?: unknown;
  resultDigest: string;
  evidenceReferences: string[];
  createdAt: number;
  signature: string;
}

export class ExecutionReceiptError extends Error {
  constructor(readonly code:
    | 'invalid_receipt'
    | 'execution_not_found'
    | 'receipt_conflict'
    | 'execution_not_closed'
    | 'evidence_mismatch'
    | 'invalid_signature') {
    super(code);
    this.name = 'ExecutionReceiptError';
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256 && !value.includes('\0');
}

interface MutationExecutionBinding {
  executionId: string;
  requestId: string;
  botId: string;
  runId: string;
  toolCallId: string;
  workerIdentity: string;
  permissionProfileId: string;
  permissionDigest: string;
  sandboxProfileDigest: string;
  toolName: string;
  idempotencyClass: string;
}

function verifiedMutationPlan(db: DatabaseSync, binding: MutationExecutionBinding): {
  plan: ReturnType<typeof parseNativeMessage>;
  planDigest: string;
  acknowledgedAt: number;
} {
  if (!['write', 'edit'].includes(binding.toolName) || binding.idempotencyClass !== 'conditional_idempotent') {
    throw new ExecutionReceiptError('evidence_mismatch');
  }
  const row = db.prepare(`SELECT bot_id AS botId,tool_call_id AS toolCallId,request_id AS requestId,tool,relative_path AS relativePath,
      target_identity_digest AS targetIdentityDigest,before_content_digest AS beforeContentDigest,
      before_metadata_digest AS beforeMetadataDigest,after_content_digest AS afterContentDigest,
      after_metadata_digest AS afterMetadataDigest,protocol_version AS protocolVersion,plan_digest AS planDigest,acknowledged_at AS acknowledgedAt
    FROM execution_mutation_plans WHERE execution_id=?`).get(binding.executionId) as {
    botId: string; toolCallId: string; requestId: string; tool: string; relativePath: string; targetIdentityDigest: string;
    beforeContentDigest: string; beforeMetadataDigest: string | null; afterContentDigest: string;
    afterMetadataDigest: string | null; protocolVersion: number; planDigest: string; acknowledgedAt: number;
  } | undefined;
  if (!row) throw new ExecutionReceiptError('evidence_mismatch');
  let plan: ReturnType<typeof parseNativeMessage>;
  try {
    plan = parseNativeMessage(JSON.stringify({
      type: 'execution.mutation_planned', protocolVersion: row.protocolVersion,
      requestId: row.requestId, executionId: binding.executionId, workerIdentity: binding.workerIdentity,
      botId: binding.botId, runId: binding.runId, toolCallId: binding.toolCallId, purpose: 'tool_attempt',
      permissionProfileId: binding.permissionProfileId, permissionDigest: binding.permissionDigest,
      sandboxProfileDigest: binding.sandboxProfileDigest,
      payload: {
        tool: row.tool, relativePath: row.relativePath, targetIdentityDigest: row.targetIdentityDigest,
        beforeContentDigest: row.beforeContentDigest, beforeMetadataDigest: row.beforeMetadataDigest,
        afterContentDigest: row.afterContentDigest, afterMetadataDigest: row.afterMetadataDigest,
        protocolVersion: row.protocolVersion,
      },
    }));
  } catch { throw new ExecutionReceiptError('evidence_mismatch'); }
  const planDigest = mutationPlanDigest(plan);
  if (row.botId !== binding.botId || row.toolCallId !== binding.toolCallId
    || row.requestId !== binding.requestId || row.tool !== binding.toolName || row.planDigest !== planDigest) {
    throw new ExecutionReceiptError('evidence_mismatch');
  }
  if (!Number.isSafeInteger(row.acknowledgedAt) || row.acknowledgedAt < 0) throw new ExecutionReceiptError('evidence_mismatch');
  return { plan, planDigest, acknowledgedAt: row.acknowledgedAt };
}

function verifyConfirmedMutationReceipt(
  db: DatabaseSync,
  receipt: SignedExecutionReceipt,
  binding: MutationExecutionBinding,
): void {
  const { plan, planDigest, acknowledgedAt } = verifiedMutationPlan(db, binding);
  if (acknowledgedAt > receipt.createdAt) throw new ExecutionReceiptError('evidence_mismatch');
  const result = receipt.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)
    || Object.keys(result).sort().join(',') !== 'planDigest,receipt'
    || (result as Record<string, unknown>).planDigest !== planDigest) {
    throw new ExecutionReceiptError('evidence_mismatch');
  }
  let applied: ReturnType<typeof parseNativeMessage>;
  try {
    applied = parseNativeMessage(JSON.stringify({
      type: 'execution.mutation_applied', protocolVersion: 1, requestId: 'receipt-adoption',
      executionId: binding.executionId, workerIdentity: binding.workerIdentity, botId: binding.botId,
      runId: binding.runId, toolCallId: binding.toolCallId, purpose: 'tool_attempt',
      permissionProfileId: binding.permissionProfileId, permissionDigest: binding.permissionDigest,
      sandboxProfileDigest: binding.sandboxProfileDigest, payload: result,
    }));
    verifyMutationAppliedReceipt(plan, applied);
  } catch { throw new ExecutionReceiptError('evidence_mismatch'); }
}

function verifyMutationNoopReceipt(receipt: SignedExecutionReceipt, binding: MutationExecutionBinding, argumentsJson: string): void {
  if (!['write', 'edit'].includes(binding.toolName) || binding.idempotencyClass !== 'conditional_idempotent') {
    throw new ExecutionReceiptError('evidence_mismatch');
  }
  let args: unknown;
  try { args = JSON.parse(argumentsJson) as unknown; } catch { throw new ExecutionReceiptError('evidence_mismatch'); }
  const result = receipt.result;
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ExecutionReceiptError('evidence_mismatch');
  const request = args as Record<string, unknown>;
  const contentMatches = binding.toolName === 'edit' ? typeof request.old === 'string' && request.old === request.new
    : typeof request.content === 'string' && (result as Record<string, unknown> | undefined)?.contentDigest === digest(request.content);
  if (!args || typeof args !== 'object' || Array.isArray(args) || !result || typeof result !== 'object' || Array.isArray(result)
    || Object.keys(result).sort().join(',') !== 'contentDigest,noOp,path'
    || (result as Record<string, unknown>).noOp !== true
    || (result as Record<string, unknown>).path !== (args as Record<string, unknown>).path
    || !contentMatches
    || !/^[a-f0-9]{64}$/i.test((result as Record<string, unknown>).contentDigest as string)) {
    throw new ExecutionReceiptError('evidence_mismatch');
  }
}

function verifyToolResultForReceipt(
  db: DatabaseSync,
  receipt: SignedExecutionReceipt,
  binding: MutationExecutionBinding,
  argumentsJson: string,
): void {
  if (binding.idempotencyClass === 'read_only') {
    if (receipt.outcome !== 'succeeded' || receipt.effectStatus !== 'none') {
      throw new ExecutionReceiptError('evidence_mismatch');
    }
    return;
  }
  if (binding.idempotencyClass !== 'conditional_idempotent') throw new ExecutionReceiptError('evidence_mismatch');
  if (receipt.outcome === 'succeeded' && receipt.effectStatus === 'confirmed') {
    verifyConfirmedMutationReceipt(db, receipt, binding);
    return;
  }
  if (receipt.outcome === 'succeeded' && receipt.effectStatus === 'none') {
    verifyMutationNoopReceipt(receipt, binding, argumentsJson);
    return;
  }
  throw new ExecutionReceiptError('evidence_mismatch');
}

export function parseReceipt(value: SignedExecutionReceipt): SignedExecutionReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => !['version','executionId','requestId','anchorDigest','profileDigest','outcome','effectStatus','result','resultDigest','evidenceReferences','createdAt','signature'].includes(key))
    || !['version','executionId','requestId','anchorDigest','profileDigest','outcome','effectStatus','resultDigest','evidenceReferences','createdAt','signature']
      .every((key) => Object.hasOwn(value, key))
    || value.version !== 1
    || !validId(value.executionId) || !validId(value.requestId)
    || !/^[a-f0-9]{64}$/i.test(value.anchorDigest) || !/^[a-f0-9]{64}$/i.test(value.profileDigest)
    || !['not_started', 'succeeded', 'failed', 'cancelled', 'unknown'].includes(value.outcome)
    || !['none', 'confirmed', 'possible', 'unknown'].includes(value.effectStatus)
    || !/^[a-f0-9]{64}$/i.test(value.resultDigest)
    || !Array.isArray(value.evidenceReferences) || value.evidenceReferences.length < 2 || value.evidenceReferences.length > 128
    || value.evidenceReferences.some((id) => !validId(id)) || new Set(value.evidenceReferences).size !== value.evidenceReferences.length
    || !Number.isSafeInteger(value.createdAt) || value.createdAt < 0
    || typeof value.signature !== 'string' || !value.signature.trim()) throw new ExecutionReceiptError('invalid_receipt');
  if (value.outcome === 'not_started' && value.effectStatus !== 'none') throw new ExecutionReceiptError('invalid_receipt');
  if (value.outcome === 'succeeded' && value.result === undefined) throw new ExecutionReceiptError('invalid_receipt');
  try {
    const serialized = JSON.stringify(value);
    if (!serialized || JSON.parse(serialized).signature !== value.signature) throw new Error('receipt_not_json');
  } catch { throw new ExecutionReceiptError('invalid_receipt'); }
  return value;
}

function verifiedReceiptPayload(receipt: SignedExecutionReceipt, publicKeyBase64: string, expectedDigest: string): string {
  const unsigned = { ...receipt } as Record<string, unknown>;
  delete unsigned.signature;
  const payload = canonicalJson(unsigned);
  const signature = Buffer.from(receipt.signature, 'base64');
  const key = parseSupervisorPublicKey(publicKeyBase64);
  if (digest(payload) !== expectedDigest || !key || !signature.length || signature.toString('base64') !== receipt.signature
    || !verify(null, Buffer.from(payload), key, signature)) throw new ExecutionReceiptError('invalid_signature');
  return payload;
}

function evidenceForReceipt(
  rows: Array<{ id: string; executionId: string; evidenceType: string; payload: string; digest: string; signature: string | null; createdAt: number }>,
  publicKey: string,
  executionId: string,
  resourceGroupKey: string,
  workerIdentity: string,
): Set<string> {
  const verified = new Set<string>();
  for (const row of rows) {
    let payload: unknown;
    try { payload = JSON.parse(row.payload) as unknown; } catch { continue; }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || digest(canonicalJson(payload)) !== row.digest
      || !verifySignedSupervisorEvidence({
        version: 1,
        executionId: row.executionId,
        evidenceType: row.evidenceType as SignedSupervisorEvidence['evidenceType'],
        createdAt: row.createdAt,
        payload: payload as Record<string, unknown>,
        signature: row.signature ?? '',
      }, publicKey)) continue;
    const claims = payload as Record<string, unknown>;
    if (row.executionId !== executionId || claims.executionId !== executionId
      || claims.resourceGroupKey !== resourceGroupKey || claims.workerIdentity !== workerIdentity) continue;
    if (row.evidenceType === 'launch_gate_closed'
      && claims.authorizationInvalidated === true && claims.noPendingLaunchActions === true) verified.add(row.evidenceType);
    if (row.evidenceType === 'resource_group_closed'
      && claims.resourcesClosed === true && claims.systemdUnitInactive === true && claims.processStopped === true) verified.add(row.evidenceType);
    if (row.evidenceType === 'process_started' && claims.processIdentityVerified === true) verified.add(row.evidenceType);
    if (row.evidenceType === 'process_stopped' && claims.processStopped === true) verified.add(row.evidenceType);
  }
  return verified;
}

/** Atomically adopts a successful read-only Receipt into the tool result and Run checkpoint. */
export function adoptImportedExecutionReceipt(db: DatabaseSync, executionId: string, now = Date.now()): { replayed: boolean } {
  if (!validId(executionId) || !Number.isSafeInteger(now) || now < 0) throw new ExecutionReceiptError('invalid_receipt');
  const row = db.prepare(`SELECT r.receipt_digest AS receiptDigest,r.payload,r.signature,r.adopted_at AS adoptedAt,
      e.request_id AS requestId,e.anchor_identity AS anchorIdentity,e.effective_profile_digest AS profileDigest,
      e.permission_profile_id AS permissionProfileId,
      json_extract(e.launch_authorization,'$.permissionDigest') AS permissionDigest,
      json_extract(e.launch_authorization,'$.sandboxProfileDigest') AS sandboxProfileDigest,
      e.anchor_key AS resourceGroupKey,e.launch_status AS launchStatus,e.lifecycle_status AS lifecycleStatus,
      e.start_status AS startStatus,e.process_status AS processStatus,e.outcome,e.effect_status AS effectStatus,
      json_extract(e.anchor_identity,'$.workerIdentity') AS workerIdentity,
      json_extract(e.anchor_identity,'$.supervisorPublicKey') AS supervisorPublicKey,
      t.id AS toolCallId,t.bot_id AS botId,t.run_id AS runId,t.invocation_id AS invocationId,
      t.provider_tool_call_id AS providerToolCallId,t.tool_name AS toolName,t.arguments,t.request_digest AS requestDigest,
      t.status AS toolStatus,t.current_execution_id AS currentExecutionId,t.selected_execution_id AS selectedExecutionId,
      t.idempotency_class AS idempotencyClass,rn.status AS runStatus,rn.cancellation_intent AS cancellationIntent,
      rn.checkpoint,rn.bot_id AS runBotId
    FROM execution_receipts r JOIN execution_instances e ON e.id=r.execution_id
    JOIN tool_calls t ON t.id=e.tool_call_id AND t.bot_id=e.bot_id
    JOIN runs rn ON rn.id=t.run_id AND rn.bot_id=t.bot_id WHERE r.execution_id=?`).get(executionId) as {
    receiptDigest: string; payload: string; signature: string; adoptedAt: number | null;
    requestId: string; anchorIdentity: string; profileDigest: string; resourceGroupKey: string;
    launchStatus: string; lifecycleStatus: string; startStatus: string; processStatus: string;
    outcome: string; effectStatus: string; workerIdentity: string; supervisorPublicKey: string;
    toolCallId: string; botId: string; runId: string; invocationId: string; providerToolCallId: string | null;
    permissionProfileId: string; permissionDigest: string; sandboxProfileDigest: string;
    toolName: string; arguments: string; requestDigest: string; toolStatus: string;
    currentExecutionId: string | null; selectedExecutionId: string | null; idempotencyClass: string;
    runStatus: string; cancellationIntent: string | null; checkpoint: string; runBotId: string;
  } | undefined;
  if (!row) throw new ExecutionReceiptError('execution_not_found');
  let stored: unknown;
  try { stored = parseStoredExecutionReceiptPayload(row.payload); } catch { throw new ExecutionReceiptError('invalid_receipt'); }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new ExecutionReceiptError('invalid_receipt');
  const receipt = parseReceipt({ ...(stored as Omit<SignedExecutionReceipt, 'signature'>), signature: row.signature });
  verifiedReceiptPayload(receipt, row.supervisorPublicKey, row.receiptDigest);
  if (digest(canonicalJson(JSON.parse(row.anchorIdentity))) !== receipt.anchorDigest
    || receipt.executionId !== executionId || receipt.requestId !== row.requestId
    || receipt.profileDigest !== row.profileDigest || receipt.resultDigest !== digest(canonicalJson(receipt.result))) {
    throw new ExecutionReceiptError('evidence_mismatch');
  }
  const evidenceRows = db.prepare(`SELECT id,execution_id AS executionId,evidence_type AS evidenceType,payload,digest,
      signature,created_at AS createdAt FROM execution_evidence WHERE execution_id=? AND source='supervisor'`)
    .all(executionId) as Array<{ id: string; executionId: string; evidenceType: string; payload: string; digest: string; signature: string | null; createdAt: number }>;
  const references = new Set(receipt.evidenceReferences);
  const citedRows = evidenceRows.filter((evidence) => references.has(evidence.id));
  if (citedRows.length !== references.size) throw new ExecutionReceiptError('evidence_mismatch');
  const verified = evidenceForReceipt(citedRows, row.supervisorPublicKey, executionId, row.resourceGroupKey, row.workerIdentity);
  if (!verified.has('launch_gate_closed') || !verified.has('resource_group_closed')
    || receipt.outcome !== 'not_started' && (!verified.has('process_started') || !verified.has('process_stopped'))
    || row.launchStatus !== 'closed' || !['stopped', 'not_started'].includes(row.lifecycleStatus)
    || row.processStatus !== 'stopped' && row.processStatus !== 'not_applicable'
    || row.outcome !== receipt.outcome || row.effectStatus !== receipt.effectStatus) {
    throw new ExecutionReceiptError('execution_not_closed');
  }
  const binding: MutationExecutionBinding = {
    executionId, requestId: row.requestId, botId: row.botId, runId: row.runId, toolCallId: row.toolCallId,
    workerIdentity: row.workerIdentity, permissionProfileId: row.permissionProfileId,
    permissionDigest: row.permissionDigest, sandboxProfileDigest: row.sandboxProfileDigest,
    toolName: row.toolName, idempotencyClass: row.idempotencyClass,
  };
  if (receipt.outcome === 'succeeded') verifyToolResultForReceipt(db, receipt, binding, row.arguments);
  if (row.adoptedAt !== null) return { replayed: true };
  const safeReadFailure = receipt.outcome === 'failed' && receipt.effectStatus === 'none'
    && row.idempotencyClass === 'read_only' && ['read','stat','list','glob','grep','bash'].includes(row.toolName);
  if ((!safeReadFailure && receipt.outcome !== 'succeeded') || !['none', 'confirmed'].includes(receipt.effectStatus)
    || row.lifecycleStatus !== 'stopped' || row.startStatus !== 'started' || row.processStatus !== 'stopped'
    || !['read_only', 'conditional_idempotent'].includes(row.idempotencyClass)
    || row.idempotencyClass === 'read_only' && receipt.effectStatus !== 'none'
    || row.idempotencyClass === 'conditional_idempotent' && !['write', 'edit'].includes(row.toolName)
    || row.runStatus !== 'running' || row.cancellationIntent !== null
    || row.toolStatus !== 'intent_committed' && row.toolStatus !== 'executing'
    || row.currentExecutionId !== executionId || row.selectedExecutionId !== null) {
    throw new ExecutionReceiptError('execution_not_closed');
  }
  let checkpoint: Record<string, unknown>;
  try { checkpoint = JSON.parse(row.checkpoint) as Record<string, unknown>; }
  catch { throw new ExecutionReceiptError('evidence_mismatch'); }
  if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)
    || checkpoint.version !== 1 || checkpoint.runId !== row.runId || checkpoint.phase !== 'execute_tool'
    || checkpoint.pendingToolCallId !== row.toolCallId || checkpoint.invocationId !== row.invocationId
    || !Number.isSafeInteger(checkpoint.step)) throw new ExecutionReceiptError('evidence_mismatch');
  const invocation = db.prepare('SELECT response,status,transport_status FROM model_invocations WHERE id=? AND run_id=?')
    .get(row.invocationId, row.runId) as { response: string | null; status: string; transport_status: string } | undefined;
  let response: Record<string, unknown> | undefined;
  try { response = invocation?.response ? JSON.parse(invocation.response) as Record<string, unknown> : undefined; }
  catch { response = undefined; }
  const providerCall = Array.isArray(response?.toolCalls)
    ? response!.toolCalls.find((call) => call && typeof call === 'object' && !Array.isArray(call)
      && (call as Record<string, unknown>).providerToolCallId === row.providerToolCallId) as Record<string, unknown> | undefined
    : undefined;
  const referenceCount = Number(db.prepare(`SELECT COUNT(*) AS count FROM messages WHERE run_id=? AND bot_id=?
      AND model_invocation_id=? AND tool_call_id=? AND role='tool' AND source='tool_reference' AND visibility='staged'`)
    .get(row.runId, row.botId, row.invocationId, row.toolCallId)?.count ?? 0);
  if (!invocation || invocation.status !== 'completed' || invocation.transport_status !== 'succeeded'
    || !providerCall || providerCall.name !== row.toolName || canonicalJson(providerCall.arguments) !== canonicalJson(JSON.parse(row.arguments))
    || referenceCount !== 1 || !row.providerToolCallId) throw new ExecutionReceiptError('evidence_mismatch');

  const resultJson = canonicalJson(safeReadFailure
    ? { ok: false, error: 'native_tool_failed', outcome: receipt.outcome, executionId }
    : receipt.result);
  const storedResult = Buffer.byteLength(resultJson, 'utf8') > TOOL_RESULT_REFERENCE_THRESHOLD_BYTES
    ? canonicalJson({ kind: 'execution_receipt_ref', executionId })
    : resultJson;
  const provenance = JSON.stringify(receipt.evidenceReferences.map((evidenceId) => ({ source: 'execution_evidence', evidenceId })));
  const changedTool = db.prepare(`UPDATE tool_calls SET status=?,logical_result=?,current_execution_id=NULL,
      selected_execution_id=?,updated_at=? WHERE id=? AND status IN ('intent_committed','executing')
        AND current_execution_id=? AND selected_execution_id IS NULL`)
    .run(safeReadFailure ? 'failed' : 'succeeded', storedResult, executionId, now, row.toolCallId, executionId);
  if (changedTool.changes !== 1) throw new ExecutionReceiptError('execution_not_closed');
  // The signed immutable Receipt is canonical; large Tool values stay in one place and
  // are resolved during context assembly, while small values remain convenient to inspect.
  db.prepare(`UPDATE execution_instances SET content_trust='untrusted',provenance=? WHERE id=?`)
    .run(provenance, executionId);
  const updatedCheckpoint = { ...checkpoint, pendingToolCallId: null, phase: 'consume_result',
    step: Number(checkpoint.step) + 1, updatedAt: now };
  db.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=? AND status=\'running\' AND cancellation_intent IS NULL')
    .run(JSON.stringify(updatedCheckpoint), now, row.runId);
  db.prepare('UPDATE execution_receipts SET adopted_at=? WHERE execution_id=? AND adopted_at IS NULL')
    .run(now, executionId);
  db.prepare(`INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,'execution.receipt_adopted',?,?)`)
    .run(row.botId, row.runId, JSON.stringify({ executionId, toolCallId: row.toolCallId, receiptDigest: row.receiptDigest }), now);
  db.prepare('INSERT INTO audit_log(bot_id,run_id,action,decision,payload,created_at) VALUES (?,?,?,?,?,?)')
    .run(row.botId,row.runId,'tool.result',safeReadFailure ? 'failed' : 'succeeded',JSON.stringify({
      executionId, toolCallId: row.toolCallId, tool: row.toolName, requestDigest: row.requestDigest, receiptDigest: row.receiptDigest,
    }),now);
  return { replayed: false };
}

/** Imports one signed, already-closed receipt. Replays are idempotent; conflicting receipts are retained for review. */
export function importExecutionReceipt(target: GatewayStore | DatabaseSync, input: SignedExecutionReceipt, now = Date.now()): {
  receiptDigest: string;
  replayed: boolean;
} {
  const receipt = parseReceipt(input);
  if (!Number.isSafeInteger(now) || now < receipt.createdAt) throw new ExecutionReceiptError('invalid_receipt');
  const unsigned = { ...receipt } as Record<string, unknown>;
  delete unsigned.signature;
  const receiptPayload = canonicalJson(unsigned);
  const receiptDigest = digest(receiptPayload);

  const execute = (db: DatabaseSync) => {
    const execution = db.prepare(`SELECT e.request_id AS requestId,e.bot_id AS botId,e.tool_call_id AS toolCallId,
        e.permission_profile_id AS permissionProfileId,
        json_extract(e.launch_authorization,'$.permissionDigest') AS permissionDigest,
        json_extract(e.launch_authorization,'$.sandboxProfileDigest') AS sandboxProfileDigest,
        t.run_id AS runId,t.tool_name AS toolName,t.arguments,t.idempotency_class AS idempotencyClass,
        e.anchor_identity AS anchorIdentity,e.effective_profile_digest AS profileDigest,e.anchor_key AS resourceGroupKey,e.launch_status AS launchStatus,
        e.lifecycle_status AS lifecycleStatus,e.start_status AS startStatus,e.process_status AS processStatus,
        e.outcome,e.effect_status AS effectStatus,e.registered_at AS registeredAt,
        json_extract(e.anchor_identity,'$.workerIdentity') AS workerIdentity,
        json_extract(e.anchor_identity,'$.supervisorPublicKey') AS supervisorPublicKey
      FROM execution_instances e JOIN tool_calls t ON t.id=e.tool_call_id AND t.bot_id=e.bot_id WHERE e.id=?`).get(receipt.executionId) as {
      requestId: string; botId: string; toolCallId: string; permissionProfileId: string; permissionDigest: string;
      sandboxProfileDigest: string; runId: string; toolName: string; arguments: string; idempotencyClass: string; anchorIdentity: string; profileDigest: string; resourceGroupKey: string;
      launchStatus: string; lifecycleStatus: string; startStatus: string; processStatus: string;
      outcome: string; effectStatus: string; registeredAt: number; workerIdentity: string; supervisorPublicKey: string;
    } | undefined;
    if (!execution) throw new ExecutionReceiptError('execution_not_found');
    if (receipt.requestId !== execution.requestId || receipt.createdAt < execution.registeredAt
      || receipt.anchorDigest !== digest(canonicalJson(JSON.parse(execution.anchorIdentity)))
      || receipt.profileDigest !== execution.profileDigest
      || receipt.resultDigest !== digest(canonicalJson(receipt.result === undefined ? null : receipt.result))) {
      throw new ExecutionReceiptError('evidence_mismatch');
    }
    verifiedReceiptPayload(receipt, execution.supervisorPublicKey, receiptDigest);

    const evidenceRows = db.prepare(`SELECT id,execution_id AS executionId,evidence_type AS evidenceType,payload,digest,
        signature,created_at AS createdAt FROM execution_evidence WHERE execution_id=? AND source='supervisor'`)
      .all(receipt.executionId) as Array<{ id: string; executionId: string; evidenceType: string; payload: string; digest: string; signature: string | null; createdAt: number }>;
    const referenced = new Set(receipt.evidenceReferences);
    const referencedRows = evidenceRows.filter((row) => referenced.has(row.id));
    if (referencedRows.length !== referenced.size) throw new ExecutionReceiptError('evidence_mismatch');
    const verified = evidenceForReceipt(referencedRows, execution.supervisorPublicKey, receipt.executionId,
      execution.resourceGroupKey, execution.workerIdentity);
    if (!verified.has('launch_gate_closed') || !verified.has('resource_group_closed')
      || receipt.outcome !== 'not_started' && (!verified.has('process_started') || !verified.has('process_stopped'))) {
      throw new ExecutionReceiptError('evidence_mismatch');
    }
    if (execution.launchStatus !== 'closed' || !['stopped', 'not_started'].includes(execution.lifecycleStatus)
      || execution.processStatus !== 'stopped' && execution.processStatus !== 'not_applicable'
      || execution.outcome !== receipt.outcome || execution.effectStatus !== receipt.effectStatus
      || (receipt.outcome === 'not_started' && execution.startStatus !== 'not_started')
      || (receipt.outcome !== 'not_started' && execution.startStatus !== 'started')) {
      throw new ExecutionReceiptError('execution_not_closed');
    }
    if (receipt.outcome === 'succeeded') verifyToolResultForReceipt(db, receipt, {
      executionId: receipt.executionId, requestId: execution.requestId, botId: execution.botId,
      runId: execution.runId, toolCallId: execution.toolCallId,
      workerIdentity: execution.workerIdentity, permissionProfileId: execution.permissionProfileId,
      permissionDigest: execution.permissionDigest, sandboxProfileDigest: execution.sandboxProfileDigest,
      toolName: execution.toolName, idempotencyClass: execution.idempotencyClass,
    }, execution.arguments);
    const prior = db.prepare('SELECT receipt_digest AS receiptDigest FROM execution_receipts WHERE execution_id=?')
      .get(receipt.executionId) as { receiptDigest: string } | undefined;
    if (prior) {
      if (prior.receiptDigest !== receiptDigest) throw new ExecutionReceiptError('receipt_conflict');
      return { receiptDigest, replayed: true };
    }
    db.prepare(`INSERT INTO execution_receipts(execution_id,receipt_digest,payload,signature,imported_at)
      VALUES (?,?,?,?,?)`).run(receipt.executionId, receiptDigest, serializeStoredExecutionReceiptPayload(unsigned), receipt.signature, now);
    return { receiptDigest, replayed: false };
  };
  return 'transaction' in target && typeof target.transaction === 'function'
    ? target.transaction(execute)
    : execute(target as DatabaseSync);
}

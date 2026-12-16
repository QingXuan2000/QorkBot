import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { GatewayStore } from '../store/sqlite-store.js';
import { canonicalJson as canonical, parseSupervisorPublicKey, verifySignedSupervisorEvidence } from '../../supervisor/evidence.js';

export type ExecutionPurpose = 'tool_attempt' | 'reconciliation';
export type LaunchAuthorizationStatus = 'pending' | 'issued' | 'consumed' | 'revoking' | 'closed';

export interface ExecutionAnchorIdentity {
  deploymentId: string;
  executionId: string;
  backend: string;
  hostBootId: string;
  resourceGroupKey: string;
  workerIdentity: string;
  backendIdentity?: string;
  supervisorPid?: number;
  supervisorStartTime?: string;
  supervisorPublicKey: string;
}

export interface LaunchAuthorization {
  version: 1;
  executionId: string;
  requestId: string;
  workerIdentity: string;
  requestDigest: string;
  permissionDigest: string;
  sandboxProfileDigest: string;
  latestStartAt: number;
  executionDeadlineAt: number;
  status: LaunchAuthorizationStatus;
  issuedAt?: number;
  consumedAt?: number;
  closedAt?: number;
}

export class ExecutionRegistryError extends Error {
  constructor(readonly code: 'invalid_input' | 'execution_not_found' | 'run_not_authorized' | 'profile_changed' | 'deadline_expired' | 'invalid_transition' | 'evidence_required' | 'authorization_mismatch' | 'invalid_signature') {
    super(code);
    this.name = 'ExecutionRegistryError';
  }
}

function identity(value: string): boolean {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256 && !value.includes('\0');
}

function digest(value: string): boolean {
  return /^[a-f0-9]{64}$/i.test(value);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

type ExecutionWriteTarget = GatewayStore | DatabaseSync;
function runInTransaction<T>(target: ExecutionWriteTarget, callback: (db: DatabaseSync) => T): T {
  if ('transaction' in target && typeof target.transaction === 'function') return target.transaction(callback);
  return callback(target as DatabaseSync);
}

function parseAuthorization(text: string): LaunchAuthorization {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new ExecutionRegistryError('invalid_transition'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ExecutionRegistryError('invalid_transition');
  const auth = value as LaunchAuthorization;
  if (auth.version !== 1 || !['pending', 'issued', 'consumed', 'revoking', 'closed'].includes(auth.status)) {
    throw new ExecutionRegistryError('invalid_transition');
  }
  return auth;
}

function verifiedEvidenceRow(row: {
  executionId: string; evidenceType: string; payload: string; digest: string; signature: string | null;
  createdAt: number; anchorIdentity: string;
}): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(row.payload) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || sha256(canonical(value)) !== row.digest
      || !verifySignedSupervisorEvidence({ version: 1, executionId: row.executionId,
        evidenceType: row.evidenceType as import('../../supervisor/evidence.js').SupervisorEvidenceType,
        createdAt: row.createdAt, payload: value as Record<string, unknown>, signature: row.signature ?? '' },
      (JSON.parse(row.anchorIdentity) as ExecutionAnchorIdentity).supervisorPublicKey)) {
      return undefined;
    }
    return value as Record<string, unknown>;
  } catch { return undefined; }
}

export interface RegisterExecutionInput {
  executionId: string;
  requestId: string;
  botId: string;
  toolCallId: string;
  workerIdentity: string;
  purpose: ExecutionPurpose;
  attemptOrdinal: number;
  permissionProfileId: string;
  effectiveProfile: Record<string, unknown>;
  effectiveProfileDigest: string;
  permissionDigest: string;
  sandboxProfileDigest: string;
  anchor: ExecutionAnchorIdentity;
  latestStartAt: number;
  executionDeadlineAt: number;
  now?: number;
}

export function registerExecutionAnchor(store: ExecutionWriteTarget, input: RegisterExecutionInput): LaunchAuthorization {
  const now = input.now ?? Date.now();
  if (![input.executionId, input.requestId, input.botId, input.toolCallId, input.workerIdentity, input.permissionProfileId,
    input.anchor.deploymentId, input.anchor.backend, input.anchor.hostBootId, input.anchor.resourceGroupKey,
    input.anchor.supervisorPublicKey].every(identity)
    || !Number.isSafeInteger(input.attemptOrdinal) || input.attemptOrdinal < 1
    || ![input.effectiveProfileDigest, input.permissionDigest, input.sandboxProfileDigest].every(digest)
    || !input.effectiveProfile || typeof input.effectiveProfile !== 'object' || Array.isArray(input.effectiveProfile)
    || sha256(canonical(input.effectiveProfile)) !== input.effectiveProfileDigest
    || sha256(JSON.stringify(input.effectiveProfile)) !== input.sandboxProfileDigest
    || ![input.latestStartAt, input.executionDeadlineAt, now].every(Number.isSafeInteger)
    || now < 0
    || input.latestStartAt <= now || input.executionDeadlineAt <= input.latestStartAt
    || input.anchor.executionId !== input.executionId || input.anchor.workerIdentity !== input.workerIdentity
    || !parseSupervisorPublicKey(input.anchor.supervisorPublicKey)
    || input.anchor.resourceGroupKey.trim() !== input.anchor.resourceGroupKey) {
    throw new ExecutionRegistryError('invalid_input');
  }

  return runInTransaction(store, (db) => {
    const row = db.prepare(`SELECT t.status AS toolStatus,t.request_digest AS requestDigest,t.current_execution_id AS currentExecutionId,
        r.status AS runStatus,r.permission_profile_id AS runProfileId,r.deadline_at AS runDeadline,
        r.cancellation_intent AS cancellationIntent,b.lifecycle_status AS botStatus,
        b.current_permission_profile_id AS currentProfileId
      FROM tool_calls t JOIN runs r ON r.id=t.run_id AND r.bot_id=t.bot_id
      JOIN bots b ON b.id=t.bot_id WHERE t.id=? AND t.bot_id=?`).get(input.toolCallId, input.botId) as {
      toolStatus: string; requestDigest: string; currentExecutionId: string | null; runStatus: string;
      runProfileId: string | null; runDeadline: number | null; cancellationIntent: string | null;
      botStatus: string; currentProfileId: string | null;
    } | undefined;
    if (!row || row.toolStatus !== 'intent_committed' || row.runStatus !== 'running' || row.cancellationIntent !== null
      || row.botStatus !== 'enabled' || row.runProfileId !== input.permissionProfileId || row.currentProfileId !== input.permissionProfileId
      || (row.runDeadline !== null && input.executionDeadlineAt > row.runDeadline)) {
      throw new ExecutionRegistryError('run_not_authorized');
    }
    if (row.currentExecutionId) {
      const current = db.prepare('SELECT lifecycle_status,launch_status FROM execution_instances WHERE id=? AND tool_call_id=?')
        .get(row.currentExecutionId, input.toolCallId) as { lifecycle_status: string; launch_status: string } | undefined;
      if (!current || current.lifecycle_status !== 'stopped' && current.lifecycle_status !== 'not_started'
        || current.launch_status !== 'closed') throw new ExecutionRegistryError('run_not_authorized');
    }

    const authorization: LaunchAuthorization = {
      version: 1, executionId: input.executionId, requestId: input.requestId, workerIdentity: input.workerIdentity,
      requestDigest: row.requestDigest, permissionDigest: input.permissionDigest, sandboxProfileDigest: input.sandboxProfileDigest,
      latestStartAt: input.latestStartAt, executionDeadlineAt: input.executionDeadlineAt, status: 'pending',
    };
    db.prepare(`INSERT INTO execution_instances(id,bot_id,tool_call_id,request_id,purpose,attempt_ordinal,permission_profile_id,
      effective_profile,effective_profile_digest,anchor_identity,anchor_key,launch_status,launch_authorization,lifecycle_status,
      start_status,process_status,outcome,effect_status,result,content_trust,provenance,registered_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?,'registered','not_started','not_applicable','pending','none',NULL,'unknown','[]',?)`)
      .run(input.executionId, input.botId, input.toolCallId, input.requestId, input.purpose, input.attemptOrdinal,
        input.permissionProfileId, canonical(input.effectiveProfile), input.effectiveProfileDigest, canonical(input.anchor),
        input.anchor.resourceGroupKey, JSON.stringify(authorization), now);
    db.prepare('UPDATE tool_calls SET current_execution_id=?,updated_at=? WHERE id=? AND bot_id=?')
      .run(input.executionId, now, input.toolCallId, input.botId);
    return authorization;
  });
}

export interface SupervisorEvidenceInput {
  evidenceType: 'resource_prepared' | 'launch_gate_closed' | 'resource_group_closed' | 'process_started' | 'process_stopped';
  payload: Record<string, unknown>;
  signature: string;
  now?: number;
}

export function beginExecutionPreparation(store: ExecutionWriteTarget, executionId: string, now = Date.now()): void {
  if (!identity(executionId) || !Number.isSafeInteger(now) || now < 0) throw new ExecutionRegistryError('invalid_input');
  runInTransaction(store, (db) => {
    const row = db.prepare(`SELECT e.lifecycle_status AS lifecycleStatus,e.launch_status AS launchStatus,
        e.launch_authorization AS authorization,r.status AS runStatus,r.deadline_at AS runDeadline,
        r.cancellation_intent AS cancellationIntent,b.lifecycle_status AS botStatus
      FROM execution_instances e JOIN tool_calls t ON t.id=e.tool_call_id AND t.bot_id=e.bot_id
      JOIN runs r ON r.id=t.run_id AND r.bot_id=t.bot_id JOIN bots b ON b.id=e.bot_id WHERE e.id=?`).get(executionId) as {
      lifecycleStatus: string; launchStatus: LaunchAuthorizationStatus; authorization: string; runStatus: string;
      runDeadline: number | null; cancellationIntent: string | null; botStatus: string;
    } | undefined;
    if (!row) throw new ExecutionRegistryError('execution_not_found');
    const auth = parseAuthorization(row.authorization);
    if (row.lifecycleStatus !== 'registered' || row.launchStatus !== 'pending' || auth.status !== 'pending') {
      throw new ExecutionRegistryError('invalid_transition');
    }
    if (auth.latestStartAt <= now || auth.executionDeadlineAt <= now || (row.runDeadline !== null && row.runDeadline <= now)) {
      throw new ExecutionRegistryError('deadline_expired');
    }
    if (row.runStatus !== 'running' || row.cancellationIntent !== null || row.botStatus !== 'enabled') {
      throw new ExecutionRegistryError('run_not_authorized');
    }
    db.prepare(`UPDATE execution_instances SET lifecycle_status='preparing',preparation_started_at=? WHERE id=? AND lifecycle_status='registered'`)
      .run(now, executionId);
  });
}

export function recordSupervisorEvidence(store: ExecutionWriteTarget, executionId: string, evidence: SupervisorEvidenceInput): string {
  if (!identity(executionId) || !evidence.payload || typeof evidence.payload !== 'object' || Array.isArray(evidence.payload)
    || typeof evidence.signature !== 'string') {
    throw new ExecutionRegistryError('invalid_input');
  }
  const now = evidence.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0) throw new ExecutionRegistryError('invalid_input');
  const id = randomUUID();
  const payload = canonical(evidence.payload);
  const evidenceDigest = sha256(payload);
  runInTransaction(store, (db) => {
    const execution = db.prepare(`SELECT anchor_identity AS anchorIdentity,lifecycle_status AS lifecycleStatus,
        launch_status AS launchStatus FROM execution_instances WHERE id=?`).get(executionId) as {
      anchorIdentity: string; lifecycleStatus: string; launchStatus: LaunchAuthorizationStatus;
    } | undefined;
    if (!execution) throw new ExecutionRegistryError('execution_not_found');
    const anchor = JSON.parse(execution.anchorIdentity) as ExecutionAnchorIdentity;
    const signedEvidence = { version: 1 as const, executionId, evidenceType: evidence.evidenceType,
      createdAt: now, payload: evidence.payload, signature: evidence.signature };
    if (!parseSupervisorPublicKey(anchor.supervisorPublicKey)
      || !verifySignedSupervisorEvidence(signedEvidence, anchor.supervisorPublicKey)) {
      throw new ExecutionRegistryError('invalid_signature');
    }
    const phaseMatches = evidence.evidenceType === 'resource_prepared'
      ? execution.lifecycleStatus === 'preparing' && execution.launchStatus === 'pending'
      : evidence.evidenceType === 'process_started'
        ? execution.lifecycleStatus === 'launching' && execution.launchStatus === 'consumed'
        : evidence.evidenceType === 'process_stopped'
          ? execution.launchStatus === 'revoking'
          : ['launch_gate_closed', 'resource_group_closed'].includes(evidence.evidenceType)
            && execution.launchStatus === 'revoking';
    if (!phaseMatches) throw new ExecutionRegistryError('invalid_transition');
    db.prepare(`INSERT INTO execution_evidence(id,execution_id,source,evidence_type,payload,digest,created_at,signature)
      VALUES (?,?,'supervisor',?,?,?,?,?)`).run(id, executionId, evidence.evidenceType, payload, evidenceDigest, now, evidence.signature);
  });
  return evidenceDigest;
}

export interface RecoveryEvidenceRecord {
  id: string;
  evidence: import('../../supervisor/evidence.js').SignedSupervisorEvidence;
}

/** Imports a Supervisor-signed handoff fact after a process boundary was lost. */
export function importRecoveryEvidence(store: ExecutionWriteTarget, executionId: string, record: RecoveryEvidenceRecord, now = Date.now()): boolean {
  const evidence = record?.evidence;
  if (!identity(executionId) || !identity(record?.id) || !evidence || evidence.executionId !== executionId
    || !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(evidence.createdAt) || evidence.createdAt > now
    || !['resource_prepared','process_started','launch_gate_closed','resource_group_closed','process_stopped'].includes(evidence.evidenceType)
    || !evidence.payload || typeof evidence.payload !== 'object' || Array.isArray(evidence.payload)) {
    throw new ExecutionRegistryError('invalid_input');
  }
  return runInTransaction(store, (db) => {
    const row = db.prepare(`SELECT e.anchor_identity AS anchorIdentity,e.anchor_key AS resourceGroupKey,
        e.registered_at AS registeredAt,e.preparation_started_at AS preparationStartedAt,
        e.started_at AS startedAt,e.launch_authorization AS authorization
      FROM execution_instances e WHERE e.id=?`).get(executionId) as {
      anchorIdentity: string; resourceGroupKey: string; registeredAt: number;
      preparationStartedAt: number | null; startedAt: number | null; authorization: string;
    } | undefined;
    if (!row) throw new ExecutionRegistryError('execution_not_found');
    const anchor = JSON.parse(row.anchorIdentity) as ExecutionAnchorIdentity;
    const payload = evidence.payload;
    if (!parseSupervisorPublicKey(anchor.supervisorPublicKey)
      || !verifySignedSupervisorEvidence(evidence, anchor.supervisorPublicKey)
      || payload.executionId !== executionId || payload.workerIdentity !== anchor.workerIdentity
      || payload.resourceGroupKey !== row.resourceGroupKey || evidence.createdAt < row.registeredAt) {
      throw new ExecutionRegistryError('invalid_signature');
    }
    const authorization = parseAuthorization(row.authorization);
    if (evidence.evidenceType === 'resource_prepared'
      && (payload.boundaryVerified !== true || payload.processIdentityVerified !== true
        || row.preparationStartedAt === null || evidence.createdAt < row.preparationStartedAt
        || evidence.createdAt > authorization.latestStartAt || evidence.createdAt >= authorization.executionDeadlineAt)) {
      throw new ExecutionRegistryError('authorization_mismatch');
    }
    if (evidence.evidenceType === 'process_started') {
      const startedAt = payload.startedAt;
      if (payload.processIdentityVerified !== true || authorization.consumedAt === undefined
        || typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt)
        || evidence.createdAt < authorization.consumedAt || evidence.createdAt > authorization.latestStartAt
        || evidence.createdAt >= authorization.executionDeadlineAt || startedAt < authorization.consumedAt
        || startedAt > authorization.latestStartAt || startedAt >= authorization.executionDeadlineAt) {
        throw new ExecutionRegistryError('authorization_mismatch');
      }
    }
    if (evidence.evidenceType === 'launch_gate_closed'
      && (payload.authorizationInvalidated !== true || payload.noPendingLaunchActions !== true)) {
      throw new ExecutionRegistryError('evidence_required');
    }
    if (evidence.evidenceType === 'resource_group_closed'
      && (payload.resourcesClosed !== true || payload.systemdUnitInactive !== true || payload.processStopped !== true)) {
      throw new ExecutionRegistryError('evidence_required');
    }
    if (evidence.evidenceType === 'process_stopped') {
      const stoppedAt = payload.stoppedAt;
      if (payload.processStopped !== true || typeof stoppedAt !== 'number' || !Number.isSafeInteger(stoppedAt)
        || stoppedAt > evidence.createdAt || (authorization.consumedAt !== undefined && stoppedAt < authorization.consumedAt)
        || (row.startedAt !== null && stoppedAt < row.startedAt) || typeof payload.toolLaunchAttempted !== 'boolean') {
        throw new ExecutionRegistryError('authorization_mismatch');
      }
    }
    const payloadJson = canonical(evidence.payload);
    const evidenceDigest = sha256(payloadJson);
    const prior = db.prepare(`SELECT execution_id AS executionId,evidence_type AS evidenceType,payload,digest,
        signature,created_at AS createdAt FROM execution_evidence WHERE id=?`).get(record.id) as {
      executionId: string; evidenceType: string; payload: string; digest: string; signature: string | null; createdAt: number;
    } | undefined;
    if (prior) {
      if (prior.executionId !== executionId || prior.evidenceType !== evidence.evidenceType
        || prior.payload !== payloadJson || prior.digest !== evidenceDigest || prior.signature !== evidence.signature
        || prior.createdAt !== evidence.createdAt) throw new ExecutionRegistryError('invalid_transition');
      return true;
    }
    db.prepare(`INSERT INTO execution_evidence(id,execution_id,source,evidence_type,payload,digest,created_at,signature)
      VALUES (?,?,'supervisor',?,?,?,?,?)`).run(record.id, executionId, evidence.evidenceType, payloadJson,
      evidenceDigest, evidence.createdAt, evidence.signature);
    return false;
  });
}

export function markExecutionStartUnknown(store: ExecutionWriteTarget, executionId: string, now = Date.now()): void {
  if (!identity(executionId) || !Number.isSafeInteger(now) || now < 0) throw new ExecutionRegistryError('invalid_input');
  runInTransaction(store, (db) => {
    const row = db.prepare(`SELECT e.launch_status AS launchStatus,e.launch_authorization AS authorization,
        e.start_status AS startStatus,e.anchor_key AS resourceGroupKey,e.anchor_identity AS anchorIdentity
      FROM execution_instances e WHERE e.id=?`).get(executionId) as {
      launchStatus: LaunchAuthorizationStatus; authorization: string; startStatus: string;
      resourceGroupKey: string; anchorIdentity: string;
    } | undefined;
    if (!row) throw new ExecutionRegistryError('execution_not_found');
    if (row.startStatus === 'unknown') return;
    const authorization = parseAuthorization(row.authorization);
    if (row.launchStatus !== 'revoking' || authorization.status !== 'revoking'
      || authorization.consumedAt === undefined || row.startStatus !== 'not_started') {
      throw new ExecutionRegistryError('invalid_transition');
    }
    const evidence = db.prepare(`SELECT v.execution_id AS executionId,v.evidence_type AS evidenceType,v.payload,v.digest,
        v.signature,v.created_at AS createdAt,e.anchor_identity AS anchorIdentity
      FROM execution_evidence v JOIN execution_instances e ON e.id=v.execution_id
      WHERE v.execution_id=? AND v.source='supervisor' AND v.evidence_type='process_stopped'
      ORDER BY v.created_at DESC,v.id DESC`).all(executionId) as Array<Parameters<typeof verifiedEvidenceRow>[0]>;
    const anchor = JSON.parse(row.anchorIdentity) as ExecutionAnchorIdentity;
    const attempted = evidence.some((item) => {
      const payload = verifiedEvidenceRow(item);
      return payload?.executionId === executionId && payload.workerIdentity === anchor.workerIdentity
        && payload.resourceGroupKey === row.resourceGroupKey && payload.processStopped === true
        && payload.toolLaunchAttempted === true && typeof payload.stoppedAt === 'number'
        && payload.stoppedAt >= authorization.consumedAt! && payload.stoppedAt <= item.createdAt && item.createdAt <= now;
    });
    if (!attempted) throw new ExecutionRegistryError('evidence_required');
    db.prepare(`UPDATE execution_instances SET start_status='unknown' WHERE id=? AND launch_status='revoking'
      AND start_status='not_started'`).run(executionId);
  });
}

export function markExecutionPrepared(store: ExecutionWriteTarget, executionId: string, now = Date.now()): void {
  if (!Number.isSafeInteger(now) || now < 0) throw new ExecutionRegistryError('invalid_input');
  runInTransaction(store, (db) => {
    const row = db.prepare(`SELECT e.lifecycle_status AS lifecycleStatus,e.anchor_key AS anchorKey,e.anchor_identity AS anchorIdentity,
        e.preparation_started_at AS preparationStartedAt,e.launch_authorization AS authorization,
        r.status AS runStatus,r.deadline_at AS runDeadline,r.cancellation_intent AS cancellationIntent,
        b.lifecycle_status AS botStatus
      FROM execution_instances e JOIN tool_calls t ON t.id=e.tool_call_id AND t.bot_id=e.bot_id
      JOIN runs r ON r.id=t.run_id AND r.bot_id=t.bot_id JOIN bots b ON b.id=e.bot_id WHERE e.id=?`).get(executionId) as {
      lifecycleStatus: string; anchorKey: string; anchorIdentity: string; preparationStartedAt: number | null; authorization: string;
      runStatus: string; cancellationIntent: string | null; botStatus: string; runDeadline: number | null;
    } | undefined;
    if (!row) throw new ExecutionRegistryError('execution_not_found');
    const auth = parseAuthorization(row.authorization);
    if (row.lifecycleStatus !== 'preparing' || auth.status !== 'pending') throw new ExecutionRegistryError('invalid_transition');
    if (auth.latestStartAt <= now || auth.executionDeadlineAt <= now || (row.runDeadline !== null && row.runDeadline <= now)) {
      throw new ExecutionRegistryError('deadline_expired');
    }
    if (row.runStatus !== 'running' || row.cancellationIntent !== null || row.botStatus !== 'enabled') throw new ExecutionRegistryError('run_not_authorized');
    const evidence = db.prepare(`SELECT v.execution_id AS executionId,v.evidence_type AS evidenceType,v.payload,v.digest,v.signature,v.created_at AS createdAt,
        e.anchor_identity AS anchorIdentity FROM execution_evidence v JOIN execution_instances e ON e.id=v.execution_id
      WHERE v.execution_id=? AND v.source='supervisor' AND v.evidence_type='resource_prepared' ORDER BY v.created_at DESC,v.id DESC LIMIT 1`)
      .get(executionId) as Parameters<typeof verifiedEvidenceRow>[0] | undefined;
    if (!evidence) throw new ExecutionRegistryError('evidence_required');
    const payload = verifiedEvidenceRow(evidence);
    if (!payload) throw new ExecutionRegistryError('authorization_mismatch');
    const anchor = JSON.parse(row.anchorIdentity) as ExecutionAnchorIdentity;
    if (payload.resourceGroupKey !== row.anchorKey || payload.executionId !== executionId
      || payload.workerIdentity !== anchor.workerIdentity || payload.boundaryVerified !== true
      || row.preparationStartedAt === null || evidence.createdAt < row.preparationStartedAt
      || evidence.createdAt > now || evidence.createdAt > auth.latestStartAt
      || evidence.createdAt >= auth.executionDeadlineAt) {
      throw new ExecutionRegistryError('authorization_mismatch');
    }
    db.prepare(`UPDATE execution_instances SET lifecycle_status='prepared' WHERE id=? AND lifecycle_status='preparing'`).run(executionId);
  });
}

export function issueLaunchAuthorization(store: ExecutionWriteTarget, executionId: string, input: { permissionDigest: string; sandboxProfileDigest: string; now?: number }): LaunchAuthorization {
  const now = input.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0 || !digest(input.permissionDigest) || !digest(input.sandboxProfileDigest)) throw new ExecutionRegistryError('invalid_input');
  return runInTransaction(store, (db) => {
    const row = db.prepare(`SELECT e.launch_status AS launchStatus,e.launch_authorization AS authorization,e.lifecycle_status AS lifecycleStatus,
        t.request_digest AS requestDigest,r.status AS runStatus,r.deadline_at AS runDeadline,r.cancellation_intent AS cancellationIntent,
        r.permission_profile_id AS runProfileId,b.lifecycle_status AS botStatus,b.current_permission_profile_id AS currentProfileId,
        EXISTS(SELECT 1 FROM execution_evidence v WHERE v.execution_id=e.id AND v.source='supervisor' AND v.evidence_type='resource_prepared') AS hasPreparedEvidence
      FROM execution_instances e JOIN tool_calls t ON t.id=e.tool_call_id AND t.bot_id=e.bot_id
      JOIN runs r ON r.id=t.run_id AND r.bot_id=t.bot_id JOIN bots b ON b.id=e.bot_id WHERE e.id=?`).get(executionId) as {
      launchStatus: LaunchAuthorizationStatus; authorization: string; lifecycleStatus: string; requestDigest: string;
      runStatus: string; runDeadline: number | null; cancellationIntent: string | null; runProfileId: string | null;
      botStatus: string; currentProfileId: string | null; hasPreparedEvidence: number;
    } | undefined;
    if (!row) throw new ExecutionRegistryError('execution_not_found');
    const auth = parseAuthorization(row.authorization);
    if (row.launchStatus !== 'pending' || auth.status !== 'pending' || row.lifecycleStatus !== 'prepared' || row.hasPreparedEvidence !== 1) {
      throw new ExecutionRegistryError('invalid_transition');
    }
    if (auth.latestStartAt <= now || auth.executionDeadlineAt <= now || (row.runDeadline !== null && auth.executionDeadlineAt > row.runDeadline)) {
      throw new ExecutionRegistryError('deadline_expired');
    }
    if (row.runStatus !== 'running' || row.cancellationIntent !== null || row.botStatus !== 'enabled') throw new ExecutionRegistryError('run_not_authorized');
    if (row.currentProfileId !== row.runProfileId || row.requestDigest !== auth.requestDigest
      || input.permissionDigest !== auth.permissionDigest || input.sandboxProfileDigest !== auth.sandboxProfileDigest) {
      throw new ExecutionRegistryError('profile_changed');
    }
    const issued = { ...auth, status: 'issued' as const, issuedAt: now };
    db.prepare(`UPDATE execution_instances SET launch_status='issued',launch_authorization=?,dispatched_at=? WHERE id=? AND launch_status='pending'`)
      .run(JSON.stringify(issued), now, executionId);
    return issued;
  });
}

export function markExecutionStarted(store: ExecutionWriteTarget, executionId: string, now = Date.now()): void {
  if (!Number.isSafeInteger(now) || now < 0) throw new ExecutionRegistryError('invalid_input');
  runInTransaction(store, (db) => {
    const row = db.prepare(`SELECT e.launch_status AS launchStatus,e.launch_authorization AS authorization,e.lifecycle_status AS lifecycleStatus,
        e.anchor_key AS anchorKey,e.anchor_identity AS anchorIdentity
      FROM execution_instances e WHERE e.id=?`).get(executionId) as {
      launchStatus: LaunchAuthorizationStatus; authorization: string; lifecycleStatus: string; anchorKey: string; anchorIdentity: string;
    } | undefined;
    if (!row) throw new ExecutionRegistryError('execution_not_found');
    const auth = parseAuthorization(row.authorization);
    if (!['consumed', 'revoking'].includes(row.launchStatus) || auth.status !== row.launchStatus
      || auth.consumedAt === undefined || row.lifecycleStatus !== 'launching') {
      throw new ExecutionRegistryError('invalid_transition');
    }
    const evidence = db.prepare(`SELECT v.execution_id AS executionId,v.evidence_type AS evidenceType,v.payload,v.digest,v.signature,v.created_at AS createdAt,
        e.anchor_identity AS anchorIdentity FROM execution_evidence v JOIN execution_instances e ON e.id=v.execution_id
      WHERE v.execution_id=? AND v.source='supervisor' AND v.evidence_type='process_started' ORDER BY v.created_at DESC,v.id DESC LIMIT 1`)
      .get(executionId) as Parameters<typeof verifiedEvidenceRow>[0] | undefined;
    if (!evidence) throw new ExecutionRegistryError('evidence_required');
    const payload = verifiedEvidenceRow(evidence);
    if (!payload) throw new ExecutionRegistryError('authorization_mismatch');
    const anchor = JSON.parse(row.anchorIdentity) as ExecutionAnchorIdentity;
    const startedAt = payload.startedAt;
    if (payload.executionId !== executionId || payload.resourceGroupKey !== row.anchorKey
      || payload.workerIdentity !== anchor.workerIdentity || payload.processIdentityVerified !== true
      || typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt)
      || evidence.createdAt < (auth.consumedAt ?? Number.MAX_SAFE_INTEGER)
      || evidence.createdAt > auth.latestStartAt || evidence.createdAt >= auth.executionDeadlineAt
      || startedAt < (auth.consumedAt ?? Number.MAX_SAFE_INTEGER)
      || startedAt > auth.latestStartAt || startedAt >= auth.executionDeadlineAt) {
      throw new ExecutionRegistryError('authorization_mismatch');
    }
    db.prepare(`UPDATE execution_instances SET lifecycle_status='active',start_status='started',process_status='active',started_at=?
      WHERE id=? AND lifecycle_status='launching'`).run(startedAt, executionId);
  });
}

export interface ConsumeLaunchAuthorizationInput {
  requestId: string;
  workerIdentity: string;
  requestDigest: string;
  permissionDigest: string;
  sandboxProfileDigest: string;
  now?: number;
}

export function consumeLaunchAuthorization(store: ExecutionWriteTarget, executionId: string, input: ConsumeLaunchAuthorizationInput): LaunchAuthorization {
  const now = input.now ?? Date.now();
  if (!identity(executionId) || !identity(input.requestId) || !identity(input.workerIdentity)
    || ![input.requestDigest, input.permissionDigest, input.sandboxProfileDigest].every(digest)
    || !Number.isSafeInteger(now) || now < 0) {
    throw new ExecutionRegistryError('invalid_input');
  }
  return runInTransaction(store, (db) => {
    const row = db.prepare(`SELECT e.launch_status AS launchStatus,e.launch_authorization AS authorization,e.lifecycle_status AS lifecycleStatus,
        r.status AS runStatus,r.deadline_at AS runDeadline,r.cancellation_intent AS cancellationIntent,b.lifecycle_status AS botStatus,
        r.permission_profile_id AS runProfileId,b.current_permission_profile_id AS currentProfileId
      FROM execution_instances e JOIN tool_calls t ON t.id=e.tool_call_id AND t.bot_id=e.bot_id
      JOIN runs r ON r.id=t.run_id AND r.bot_id=t.bot_id JOIN bots b ON b.id=e.bot_id WHERE e.id=?`).get(executionId) as {
      launchStatus: LaunchAuthorizationStatus; authorization: string; lifecycleStatus: string; runStatus: string;
      cancellationIntent: string | null; botStatus: string; runProfileId: string | null; currentProfileId: string | null; runDeadline: number | null;
    } | undefined;
    if (!row) throw new ExecutionRegistryError('execution_not_found');
    const auth = parseAuthorization(row.authorization);
    if (row.launchStatus !== 'issued' || auth.status !== 'issued' || row.lifecycleStatus !== 'prepared') throw new ExecutionRegistryError('invalid_transition');
    if (auth.latestStartAt < now || auth.executionDeadlineAt <= now || (row.runDeadline !== null && row.runDeadline <= now)) {
      throw new ExecutionRegistryError('deadline_expired');
    }
    if (row.runStatus !== 'running' || row.cancellationIntent !== null || row.botStatus !== 'enabled') throw new ExecutionRegistryError('run_not_authorized');
    if (row.currentProfileId !== row.runProfileId || auth.requestId !== input.requestId || auth.workerIdentity !== input.workerIdentity
      || auth.requestDigest !== input.requestDigest || auth.permissionDigest !== input.permissionDigest
      || auth.sandboxProfileDigest !== input.sandboxProfileDigest) throw new ExecutionRegistryError('authorization_mismatch');
    const consumed = { ...auth, status: 'consumed' as const, consumedAt: now };
    db.prepare(`UPDATE execution_instances SET launch_status='consumed',launch_authorization=?,lifecycle_status='launching'
      WHERE id=? AND launch_status='issued'`).run(JSON.stringify(consumed), executionId);
    return consumed;
  });
}

export function revokeLaunchAuthorization(store: ExecutionWriteTarget, executionId: string): LaunchAuthorization {
  return runInTransaction(store, (db) => {
    const row = db.prepare('SELECT launch_status AS status,launch_authorization AS authorization FROM execution_instances WHERE id=?')
      .get(executionId) as { status: LaunchAuthorizationStatus; authorization: string } | undefined;
    if (!row) throw new ExecutionRegistryError('execution_not_found');
    const auth = parseAuthorization(row.authorization);
    if (!['pending', 'issued', 'consumed'].includes(row.status) || auth.status !== row.status) throw new ExecutionRegistryError('invalid_transition');
    const revoking = { ...auth, status: 'revoking' as const };
    db.prepare(`UPDATE execution_instances SET launch_status='revoking',launch_authorization=? WHERE id=?`).run(JSON.stringify(revoking), executionId);
    return revoking;
  });
}

export interface CloseExecutionInput {
  outcome: 'not_started' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  effectStatus: 'none' | 'confirmed' | 'possible' | 'unknown';
  now?: number;
}

export function closeExecution(store: ExecutionWriteTarget, executionId: string, input: CloseExecutionInput): void {
  const now = input.now ?? Date.now();
  if (!identity(executionId) || !Number.isSafeInteger(now) || now < 0) throw new ExecutionRegistryError('invalid_input');
  runInTransaction(store, (db) => {
    const row = db.prepare(`SELECT e.launch_status AS launchStatus,e.launch_authorization AS authorization,e.lifecycle_status AS lifecycleStatus,
        e.start_status AS startStatus,e.started_at AS startedAt,e.anchor_key AS anchorKey,e.anchor_identity AS anchorIdentity
      FROM execution_instances e WHERE e.id=?`).get(executionId) as {
      launchStatus: LaunchAuthorizationStatus; authorization: string; lifecycleStatus: string; startStatus: string;
      startedAt: number | null; anchorKey: string; anchorIdentity: string;
    } | undefined;
    if (!row) throw new ExecutionRegistryError('execution_not_found');
    const auth = parseAuthorization(row.authorization);
    if (!['pending', 'issued', 'consumed', 'revoking'].includes(row.launchStatus) || auth.status !== row.launchStatus) {
      throw new ExecutionRegistryError('invalid_transition');
    }
    const evidence = db.prepare(`SELECT v.execution_id AS executionId,v.evidence_type AS evidenceType,v.payload,v.digest,v.signature,v.created_at AS createdAt,
        e.anchor_identity AS anchorIdentity FROM execution_evidence v JOIN execution_instances e ON e.id=v.execution_id
      WHERE v.execution_id=? AND v.source='supervisor'
        AND v.evidence_type IN ('launch_gate_closed','resource_group_closed','process_stopped')`).all(executionId) as Array<Parameters<typeof verifiedEvidenceRow>[0]>;
    const anchor = JSON.parse(row.anchorIdentity) as ExecutionAnchorIdentity;
    const claims = new Set<string>();
    for (const item of evidence) {
      if (item.createdAt > now) continue;
      const payload = verifiedEvidenceRow(item);
      if (payload?.executionId !== executionId || payload.resourceGroupKey !== row.anchorKey
        || payload.workerIdentity !== anchor.workerIdentity) continue;
      if (item.evidenceType === 'launch_gate_closed'
        && payload.authorizationInvalidated === true && payload.noPendingLaunchActions === true) {
        claims.add(item.evidenceType);
        continue;
      }
      if (item.evidenceType === 'resource_group_closed'
        && payload.resourcesClosed === true && payload.systemdUnitInactive === true) {
        claims.add(item.evidenceType);
        continue;
      }
      if (item.evidenceType === 'process_stopped') {
        const stoppedAt = payload.stoppedAt;
        if (payload.processStopped === true && typeof stoppedAt === 'number' && Number.isSafeInteger(stoppedAt)
          && stoppedAt <= item.createdAt && stoppedAt <= now
          && (auth.consumedAt === undefined || stoppedAt >= auth.consumedAt)
          && (row.startedAt === null || stoppedAt >= row.startedAt)) {
          claims.add(item.evidenceType);
        }
      }
    }
    const processStopRequired = auth.consumedAt !== undefined || row.startStatus !== 'not_started';
    if (!claims.has('launch_gate_closed') || !claims.has('resource_group_closed')
      || (processStopRequired && !claims.has('process_stopped'))) {
      throw new ExecutionRegistryError('evidence_required');
    }
    if (input.outcome === 'not_started' && row.startStatus !== 'not_started') throw new ExecutionRegistryError('invalid_transition');
    if (['succeeded', 'failed', 'cancelled'].includes(input.outcome) && row.startStatus !== 'started') {
      throw new ExecutionRegistryError('invalid_transition');
    }
    if (input.outcome === 'unknown' && !['started', 'unknown'].includes(row.startStatus)) throw new ExecutionRegistryError('invalid_transition');
    if (input.outcome === 'not_started' && input.effectStatus !== 'none') throw new ExecutionRegistryError('invalid_transition');
    const closed = { ...auth, status: 'closed' as const, closedAt: now };
    db.prepare(`UPDATE execution_instances SET launch_status='closed',launch_authorization=?,lifecycle_status=?,
        start_status=?,process_status=?,outcome=?,effect_status=?,stopped_at=? WHERE id=?`)
      .run(JSON.stringify(closed), input.outcome === 'not_started' ? 'not_started' : 'stopped',
        input.outcome === 'not_started' ? 'not_started' : row.startStatus, input.outcome === 'not_started' ? 'not_applicable' : 'stopped',
        input.outcome, input.effectStatus, now, executionId);
  });
}

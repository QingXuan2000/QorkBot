import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { GatewayStore } from '../store/sqlite-store.js';
import { compactRunInputSnapshotForStorage, serializeRunInputSnapshot } from '../model/model-invocation-storage.js';
import { DEFAULT_MODEL_CONTEXT_CHARACTER_LIMIT, MAX_CONTEXT_HISTORY_RUNS } from '../context-limits.js';

type Database = DatabaseSync;
type TerminalRunStatus = 'completed' | 'failed' | 'aborted' | 'abandoned';
type JsonObject = Record<string, unknown>;

const ownedStatuses = ['running', 'awaiting_approval', 'cancelling', 'recovering', 'manual_review'] as const;
const json = (value: unknown): string => JSON.stringify(value);
const digest = (value: unknown): string => createHash('sha256').update(json(value)).digest('hex');

export class RuntimeConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeConflictError';
  }
}

export class RuntimeNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeNotFoundError';
  }
}

export interface BotCreateInput {
  id?: string;
  name: string;
  workspacePath: string;
  model: string;
  soul?: string;
  permissionProfile?: JsonObject;
}

export interface BotRecord {
  id: string;
  name: string;
  lifecycleStatus: string;
  workspacePath: string;
  model: string;
  soul: string;
  soulRevision: number;
  configRevision: number;
  contextVersion: number;
  historyRevision: number;
  currentPermissionProfileId: string;
}

export interface AdmissionInput {
  principalId: string;
  botId: string;
  idempotencyKey: string;
  expectedHistoryRevision: number;
  content: string;
  adapter?: 'native' | 'openai-chat';
}

export interface RunReference {
  runId: string;
  botId: string;
  admissionSequence: number;
  status: string;
  replayed: boolean;
}

export interface ScheduledAdmissionResult {
  admitted: boolean;
  duplicate: boolean;
  botId: string;
  runId?: string;
  reason?: string;
}

export interface IntervalJobInput {
  id?: string;
  name: string;
  intervalMs: number;
  missedTriggerPolicy?: 'skip' | 'coalesce';
  overlapPolicy?: 'skip' | 'coalesce';
  maxPendingRuns?: number;
  content: string;
}

export interface IntervalJobUpdate {
  name?: string;
  intervalMs?: number;
  missedTriggerPolicy?: 'skip' | 'coalesce';
  overlapPolicy?: 'skip' | 'coalesce';
  maxPendingRuns?: number;
  content?: string;
}

export interface HeartbeatConfigurationUpdate {
  enabled?: boolean;
  intervalMs?: number;
}

export interface ClaimResult extends RunReference {
  runDeadlineAt: number;
  inputSnapshot: JsonObject;
  checkpoint: JsonObject;
}

export interface BotRuntimeOptions {
  authorizeAdministrator: (principalId: string) => void;
  audit?: (database: Database, principalId: string, action: string, decision: string, payload: JsonObject, botId?: string) => void;
  now?: () => number;
  maxPendingPerBot?: number;
  maxPendingGlobal?: number;
  queueTtlMs?: number;
  runTimeoutMs?: number;
  assertSettlementSafe?: (database: Database, runId: string) => void;
  assertNoUnresolvedRecovery?: (database: Database, botId: string) => void;
  isSystemAvailable?: (workspacePath?: string) => boolean;
  tryReserveStorage?: (database: Database, runId: string) => boolean;
}

const defaultHeartbeatIntervalMs = 30 * 60 * 1_000;
const heartbeatInstructionFile = 'HEARTBEAT.md';
const heartbeatNoopSentinel = 'HEARTBEAT_OK';

export class BotRuntime {
  readonly #now: () => number;
  readonly #maxPendingPerBot: number;
  readonly #maxPendingGlobal: number;
  readonly #queueTtlMs: number;
  readonly #runTimeoutMs: number;

  constructor(private readonly store: GatewayStore, private readonly options: BotRuntimeOptions) {
    this.#now = options.now ?? Date.now;
    this.#maxPendingPerBot = options.maxPendingPerBot ?? 32;
    this.#maxPendingGlobal = options.maxPendingGlobal ?? 256;
    this.#queueTtlMs = options.queueTtlMs ?? 5 * 60_000;
    this.#runTimeoutMs = options.runTimeoutMs ?? 15 * 60_000;
  }

  createBotInTransaction(db: Database, principalId: string, input: BotCreateInput): string {
    this.options.authorizeAdministrator(principalId);
    const id = input.id ?? randomUUID();
    const name = input.name.trim();
    const model = input.model.trim();
    const workspacePath = resolve(input.workspacePath);
    if (!name || !model || !input.workspacePath.trim()) throw new TypeError('Bot name, model, and workspace path are required.');
    const now = this.#now();
    const profileId = randomUUID();
      this.#assertLogicalModel(db, model);
      db.prepare(`
        INSERT INTO bots(id, name, lifecycle_status, workspace_path, model, active_run_id,
          current_permission_profile_id, created_at, updated_at)
        VALUES (?, ?, 'enabled', ?, ?, NULL, NULL, ?, ?)
      `).run(id, name, workspacePath, model, now, now);
      db.prepare('INSERT INTO permission_profiles(id, bot_id, version, profile, created_at) VALUES (?, ?, 1, ?, ?)')
        .run(profileId, id, json(input.permissionProfile ?? {}), now);
      db.prepare('UPDATE bots SET current_permission_profile_id = ? WHERE id = ?').run(profileId, id);
      db.prepare("UPDATE bots SET soul = ? WHERE id = ?").run(input.soul ?? "", id);
      this.#event(db, id, null, 'bot.created', { botId: id, configRevision: 1, profileVersion: 1 }, now);
      this.options.audit?.(db, principalId, 'bot.create', 'allow', { botId: id }, id);
    return id;
  }

  getBot(botId: string): BotRecord {
    const row = this.store.read((db) => db.prepare(`
      SELECT id, name, lifecycle_status, workspace_path, model, soul, soul_revision,
        config_revision, context_version, history_revision, current_permission_profile_id
      FROM bots WHERE id = ?
    `).get(botId)) as Record<string, unknown> | undefined;
    if (!row) throw new RuntimeNotFoundError(`Bot not found: ${botId}`);
    return {
      id: String(row.id),
      name: String(row.name),
      lifecycleStatus: String(row.lifecycle_status),
      workspacePath: String(row.workspace_path),
      model: String(row.model),
      soul: String(row.soul),
      soulRevision: Number(row.soul_revision),
      configRevision: Number(row.config_revision),
      contextVersion: Number(row.context_version),
      historyRevision: Number(row.history_revision),
      currentPermissionProfileId: String(row.current_permission_profile_id),
    };
  }

  getAvailability(botId: string): 'unavailable' | 'blocked' | 'recovering' | 'paused' | 'busy' | 'available' {
    return this.store.read((db) => {
      const bot = this.#botRow(db, botId);
      if (bot.lifecycle_status === 'deleting' || bot.lifecycle_status === 'deleted') return 'unavailable';
      const owned = db.prepare("SELECT status FROM runs WHERE bot_id = ? AND status IN ('running', 'awaiting_approval', 'cancelling', 'recovering', 'manual_review') LIMIT 1")
        .get(botId) as { status: string } | undefined;
      if (owned?.status === 'manual_review') return 'blocked';
      if (owned?.status === 'recovering') return 'recovering';
      if (this.options.isSystemAvailable && !this.options.isSystemAvailable(String(bot.workspace_path))) return 'unavailable';
      if (bot.lifecycle_status === 'paused') return 'paused';
      if (owned) return 'busy';
      return 'available';
    });
  }

  listMessages(botId: string): Array<Record<string, unknown>> {
    return this.store.read((db) => db.prepare(`
      SELECT m.id, m.run_id AS runId, r.admission_sequence AS admissionSequence,
        r.context_version AS contextVersion, m.message_ordinal AS messageOrdinal,
        m.role, m.source, m.content, m.visibility, m.content_trust AS contentTrust,
        m.instruction_authority AS instructionAuthority, m.provenance
      FROM messages m JOIN runs r ON r.id = m.run_id
      WHERE m.bot_id = ? AND m.visibility = 'public'
      ORDER BY r.context_version, r.admission_sequence, m.message_ordinal
    `).all(botId) as Array<Record<string, unknown>>);
  }

  resetContextInTransaction(db: Database, principalId: string, botId: string): number {
    this.options.authorizeAdministrator(principalId);
    const now = this.#now();
      const bot = this.#botRow(db, botId);
      if (bot.lifecycle_status === 'deleting' || bot.lifecycle_status === 'deleted') {
        throw new RuntimeConflictError('A deleting or deleted Bot cannot be reset.');
      }
      this.options.assertNoUnresolvedRecovery?.(db, botId);
      if (bot.active_run_id !== null || this.#hasOwnedRun(db, botId)) {
        throw new RuntimeConflictError('Bot context cannot change while an Owned Run exists.');
      }
      this.#abortQueuedRuns(db, botId, 'context_reset', now);
      db.prepare('DELETE FROM provider_states WHERE bot_id=?').run(botId);
      const contextVersion = Number(bot.context_version) + 1;
      db.prepare('UPDATE bots SET context_version = ?, updated_at = ? WHERE id = ?').run(contextVersion, now, botId);
      this.#event(db, botId, null, 'bot.context_reset', { botId, contextVersion }, now);
      this.options.audit?.(db, principalId, 'bot.context_reset', 'allow', { botId, contextVersion }, botId);
      return contextVersion;
  }

  beginDeleteBotInTransaction(db: Database, principalId: string, botId: string): void {
    this.options.authorizeAdministrator(principalId);
    const now = this.#now();
      const bot = this.#botRow(db, botId);
      if (bot.lifecycle_status === 'deleted') return;
      this.options.assertNoUnresolvedRecovery?.(db, botId);
      if (bot.active_run_id !== null || this.#hasOwnedRun(db, botId)) {
        throw new RuntimeConflictError('Bot cannot be deleted while an Owned Run exists.');
      }
      this.#abortQueuedRuns(db, botId, 'bot_deleting', now);
      db.prepare("UPDATE bots SET lifecycle_status = 'deleting', updated_at = ? WHERE id = ?").run(now, botId);
      this.#event(db, botId, null, 'bot.deleting', { botId }, now);
      this.options.audit?.(db, principalId, 'bot.delete_begin', 'allow', { botId }, botId);
  }

  completeDeleteBotInTransaction(db: Database, principalId: string, botId: string, workspaceCleanupComplete: boolean): void {
    this.options.authorizeAdministrator(principalId);
    if (!workspaceCleanupComplete) throw new RuntimeConflictError('Bot remains deleting until Workspace cleanup is confirmed.');
    const now = this.#now();
      const bot = this.#botRow(db, botId);
      if (bot.lifecycle_status === 'deleted') return;
      if (bot.lifecycle_status !== 'deleting') throw new RuntimeConflictError('Bot must enter deleting before it can be marked deleted.');
      this.options.assertNoUnresolvedRecovery?.(db, botId);
      if (bot.active_run_id !== null || this.#hasOwnedRun(db, botId)) throw new RuntimeConflictError('Bot still has an Owned Run.');
      db.prepare('DELETE FROM provider_states WHERE bot_id=?').run(botId);
      db.prepare("UPDATE bots SET lifecycle_status = 'deleted', updated_at = ? WHERE id = ?").run(now, botId);
      this.#event(db, botId, null, 'bot.deleted', { botId, workspaceCleanupComplete: true }, now);
      this.options.audit?.(db, principalId, 'bot.delete_complete', 'allow', { botId, workspaceCleanupComplete: true }, botId);
  }

  putMemoryInTransaction(db: Database, principalId: string, input: {
    botId?: string;
    key: string;
    value: unknown;
    contentTrust?: 'trusted' | 'untrusted' | 'mixed' | 'unknown';
    provenance?: unknown[];
  }): number {
    this.options.authorizeAdministrator(principalId);
    return this.#putMemory(db, principalId, input.botId ? 'memory_entries' : 'global_memory_entries', input.botId ?? null,
      input.key, input.value, input.contentTrust ?? 'untrusted', input.provenance ?? []);
  }

  listMemory(principalId: string, botId?: string): Array<Record<string, unknown>> {
    this.options.authorizeAdministrator(principalId);
    if (botId) this.getBot(botId);
    const table = botId ? 'memory_entries' : 'global_memory_entries';
    const rows = this.store.read((db) => botId
      ? db.prepare('SELECT id AS entryId,bot_id AS botId,memory_key AS key,revision,value_json AS valueJson,content_trust AS contentTrust,provenance,status,created_at AS createdAt FROM ' + table + ' WHERE bot_id=? AND is_current=1 ORDER BY memory_key').all(botId)
      : db.prepare('SELECT id AS entryId,memory_key AS key,revision,value_json AS valueJson,content_trust AS contentTrust,provenance,status,created_at AS createdAt FROM ' + table + ' WHERE is_current=1 ORDER BY memory_key').all()) as Array<Record<string, unknown>>;
    return rows.map((row) => ({ ...row, value: JSON.parse(String(row.valueJson)), provenance: JSON.parse(String(row.provenance)) }));
  }

  listJobs(principalId: string, botId?: string): Array<Record<string, unknown>> {
    this.options.authorizeAdministrator(principalId);
    if (botId) this.getBot(botId);
    const rows = this.store.read((db) => botId
      ? db.prepare('SELECT * FROM jobs WHERE bot_id=? ORDER BY created_at,id').all(botId)
      : db.prepare('SELECT * FROM jobs ORDER BY bot_id,created_at,id').all()) as Array<Record<string, unknown>>;
    return rows.map((row) => this.#jobRecord(row));
  }

  getJob(principalId: string, jobId: string): Record<string, unknown> {
    this.options.authorizeAdministrator(principalId);
    const row = this.store.read((db) => db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId)) as Record<string, unknown> | undefined;
    if (!row) throw new RuntimeNotFoundError('Job not found.');
    return this.#jobRecord(row);
  }

  getHeartbeat(principalId: string, botId: string): Record<string, unknown> {
    this.options.authorizeAdministrator(principalId);
    return this.store.read((db) => {
      const bot = this.#botRow(db, botId);
      const row = db.prepare("SELECT id,revision,status,interval_ms,next_run_at FROM jobs WHERE bot_id=? AND job_type='heartbeat' AND status<>'deleted'").get(botId) as Record<string, unknown> | undefined;
      if (!row) return {
        botId, enabled: false, revision: 0, intervalMs: defaultHeartbeatIntervalMs, nextRunAt: null,
        instructionFile: heartbeatInstructionFile, overlapPolicy: 'coalesce', missedTriggerPolicy: 'skip', maxPendingRuns: 1,
        maxRunDurationMs: 180_000, maxModelCalls: 8, maxToolCalls: 16, approvalPolicy: 'deny',
        defaultToolset: [], noopSentinel: heartbeatNoopSentinel, persistNoopToHistory: false,
        botStatus: String(bot.lifecycle_status),
      };
      const lastRun = db.prepare(`SELECT heartbeat_outcome AS lastOutcome,heartbeat_reason AS lastReason,heartbeat_completed_at AS lastCompletedAt
        FROM job_runs WHERE job_id=? AND heartbeat_outcome IS NOT NULL ORDER BY heartbeat_completed_at DESC,id DESC LIMIT 1`).get(String(row.id)) as Record<string, unknown> | undefined;
      return {
        botId, enabled: row.status === 'enabled', revision: Number(row.revision), intervalMs: Number(row.interval_ms),
        nextRunAt: Number(row.next_run_at), instructionFile: heartbeatInstructionFile,
        overlapPolicy: 'coalesce', missedTriggerPolicy: 'skip', maxPendingRuns: 1,
        maxRunDurationMs: 180_000, maxModelCalls: 8, maxToolCalls: 16, approvalPolicy: 'deny',
        defaultToolset: [], noopSentinel: heartbeatNoopSentinel, persistNoopToHistory: false,
        botStatus: String(bot.lifecycle_status), lastRun: lastRun ? {
          outcome: String(lastRun.lastOutcome), reason: lastRun.lastReason === null ? null : String(lastRun.lastReason),
          completedAt: lastRun.lastCompletedAt === null ? null : Number(lastRun.lastCompletedAt),
        } : null,
      };
    });
  }

  updateHeartbeatInTransaction(db: Database, principalId: string, botId: string, expectedRevision: number, update: HeartbeatConfigurationUpdate): void {
    this.options.authorizeAdministrator(principalId);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !Object.keys(update).length
      || update.enabled !== undefined && typeof update.enabled !== 'boolean'
      || update.intervalMs !== undefined && (!Number.isSafeInteger(update.intervalMs) || update.intervalMs < 1_000 || update.intervalMs > 31_536_000_000)) {
      throw new TypeError('Heartbeat revision, enabled flag, or interval is invalid.');
    }
    const now = this.#now();
      const bot = this.#botRow(db, botId);
      if (bot.lifecycle_status === 'deleting' || bot.lifecycle_status === 'deleted') throw new RuntimeConflictError('Heartbeat cannot be configured for a deleting or deleted Bot.');
      const current = db.prepare("SELECT id,revision,status,interval_ms FROM jobs WHERE bot_id=? AND job_type='heartbeat' AND status<>'deleted'").get(botId) as Record<string, unknown> | undefined;
      const currentRevision = current ? Number(current.revision) : 0;
      if (currentRevision !== expectedRevision) throw new RuntimeConflictError('Heartbeat configuration revision conflict.');
      const intervalMs = update.intervalMs ?? Number(current?.interval_ms ?? defaultHeartbeatIntervalMs);
      const enabled = update.enabled ?? current?.status === 'enabled';
      const revision = currentRevision + 1;
      if (!current) {
        db.prepare(`INSERT INTO jobs(id,bot_id,name,job_type,status,revision,interval_ms,next_run_at,missed_trigger_policy,overlap_policy,max_pending_runs,trigger_policy,created_at,updated_at)
          VALUES (?,?,?,'heartbeat',?,?,?,?,'skip','coalesce',1,?,?,?)`)
          .run(randomUUID(), botId, 'Heartbeat', enabled ? 'enabled' : 'paused', revision, intervalMs, now + intervalMs,
            json({ instructionFile: heartbeatInstructionFile, noopSentinel: heartbeatNoopSentinel }), now, now);
      } else {
        const changedInterval = intervalMs !== Number(current.interval_ms);
        const changedEnabled = enabled !== (current.status === 'enabled');
        db.prepare(`UPDATE jobs SET status=?,revision=?,interval_ms=?,next_run_at=?,coalesced_occurrence=NULL,updated_at=? WHERE id=? AND revision=?`)
          .run(enabled ? 'enabled' : 'paused', revision, intervalMs, changedInterval || changedEnabled && enabled ? now + intervalMs : Number(current.next_run_at), now, String(current.id), currentRevision);
      }
      this.#event(db, botId, null, 'heartbeat.configuration_changed', { revision, enabled, intervalMs }, now);
      this.options.audit?.(db, principalId, 'heartbeat.configuration_update', 'allow', { botId, revision, enabled, intervalMs }, botId);
  }

  createIntervalJobInTransaction(db: Database, principalId: string, botId: string, input: IntervalJobInput): string {
    this.options.authorizeAdministrator(principalId);
    const id = input.id?.trim() || randomUUID();
    const name = input.name.trim();
    const content = input.content.trim();
    const missed = input.missedTriggerPolicy ?? 'skip';
    const overlap = input.overlapPolicy ?? 'skip';
    const maxPendingRuns = input.maxPendingRuns ?? 1;
    if (!id || !name || !content || content.length > 20_000) throw new TypeError('Job ID, name, and a bounded trigger prompt are required.');
    if (!Number.isSafeInteger(input.intervalMs) || input.intervalMs < 1_000) throw new TypeError('Interval Jobs require an interval of at least 1000 milliseconds.');
    if (!['skip','coalesce'].includes(missed) || !['skip','coalesce'].includes(overlap)
      || !Number.isSafeInteger(maxPendingRuns) || maxPendingRuns < 1 || maxPendingRuns > 32) throw new TypeError('Job policies or pending limit are invalid.');
    const now = this.#now();
      const bot = this.#botRow(db, botId);
      if (bot.lifecycle_status !== 'enabled') throw new RuntimeConflictError('Interval Jobs require an enabled Bot.');
      db.prepare(`INSERT INTO jobs(id,bot_id,name,job_type,status,revision,interval_ms,next_run_at,missed_trigger_policy,
        overlap_policy,max_pending_runs,trigger_policy,created_at,updated_at)
        VALUES (?,?,?,'interval','enabled',1,?,?,?,?,?,?,?,?)`)
        .run(id, botId, name, input.intervalMs, now + input.intervalMs, missed, overlap, maxPendingRuns, json({ content }), now, now);
      this.#event(db, botId, null, 'job.created', { jobId: id, revision: 1, jobType: 'interval' }, now);
      this.options.audit?.(db, principalId, 'job.create', 'allow', { jobId: id, botId, intervalMs: input.intervalMs }, botId);
    return id;
  }

  updateIntervalJobInTransaction(db: Database, principalId: string, jobId: string, expectedRevision: number, update: IntervalJobUpdate): void {
    this.options.authorizeAdministrator(principalId);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new TypeError('A positive expected Job revision is required.');
    if (Object.keys(update).length === 0) throw new TypeError('At least one Job field must be updated.');
    const now = this.#now();
      const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId) as Record<string, unknown> | undefined;
      if (!job) throw new RuntimeNotFoundError('Job not found.');
      if (String(job.job_type) !== 'interval') throw new RuntimeConflictError('Only Interval Jobs can be edited by this API.');
      if (Number(job.revision) !== expectedRevision) throw new RuntimeConflictError('Job revision conflict.');
      const name = update.name?.trim() ?? String(job.name);
      const intervalMs = update.intervalMs ?? Number(job.interval_ms);
      const missed = update.missedTriggerPolicy ?? String(job.missed_trigger_policy);
      const overlap = update.overlapPolicy ?? String(job.overlap_policy);
      const maxPendingRuns = update.maxPendingRuns ?? Number(job.max_pending_runs);
      const policy = JSON.parse(String(job.trigger_policy)) as JsonObject;
      const content = update.content?.trim() ?? String(policy.content ?? '');
      if (!name || !content || content.length > 20_000 || !Number.isSafeInteger(intervalMs) || intervalMs < 1_000
        || !['skip','coalesce'].includes(missed) || !['skip','coalesce'].includes(overlap)
        || !Number.isSafeInteger(maxPendingRuns) || maxPendingRuns < 1 || maxPendingRuns > 32) throw new TypeError('Updated Job fields are invalid.');
      const changedSchedule = intervalMs !== Number(job.interval_ms) || missed !== job.missed_trigger_policy || overlap !== job.overlap_policy || content !== policy.content;
      const revision = expectedRevision + 1;
      db.prepare(`UPDATE jobs SET name=?,revision=?,interval_ms=?,next_run_at=?,missed_trigger_policy=?,overlap_policy=?,
        max_pending_runs=?,trigger_policy=?,coalesced_occurrence=NULL,updated_at=? WHERE id=? AND revision=?`)
        .run(name, revision, intervalMs, changedSchedule ? now + intervalMs : Number(job.next_run_at), missed, overlap, maxPendingRuns, json({ ...policy, content }), now, jobId, expectedRevision);
      this.#event(db, String(job.bot_id), null, 'job.updated', { jobId, revision, fields: Object.keys(update).sort() }, now);
      this.options.audit?.(db, principalId, 'job.update', 'allow', { jobId, revision, fields: Object.keys(update).sort() }, String(job.bot_id));
  }

  setIntervalJobStatusInTransaction(db: Database, principalId: string, jobId: string, expectedRevision: number, status: 'enabled' | 'paused' | 'deleted'): void {
    this.options.authorizeAdministrator(principalId);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new TypeError('A positive expected Job revision is required.');
    const now = this.#now();
      const job = db.prepare('SELECT bot_id,job_type,revision,interval_ms,status,next_run_at FROM jobs WHERE id=?').get(jobId) as Record<string, unknown> | undefined;
      if (!job) throw new RuntimeNotFoundError('Job not found.');
      if (String(job.job_type) !== 'interval') throw new RuntimeConflictError('Only Interval Jobs can be changed by this API.');
      if (Number(job.revision) !== expectedRevision) throw new RuntimeConflictError('Job revision conflict.');
      if (job.status === 'deleted' || job.status === status) throw new RuntimeConflictError(`Cannot change Job status from ${String(job.status)} to ${status}.`);
      const revision = expectedRevision + 1;
      const nextRunAt = status === 'enabled' ? now + Number(job.interval_ms) : Number(job.next_run_at);
      db.prepare('UPDATE jobs SET status=?,revision=?,next_run_at=?,coalesced_occurrence=NULL,updated_at=? WHERE id=? AND revision=?')
        .run(status, revision, nextRunAt, now, jobId, expectedRevision);
      this.#event(db, String(job.bot_id), null, 'job.status_changed', { jobId, revision, status }, now);
      this.options.audit?.(db, principalId, 'job.status', 'allow', { jobId, revision, status }, String(job.bot_id));
  }

  reviseMemoryInTransaction(db: Database, principalId: string, input: { botId?: string; entryId: string; expectedRevision: number; value?: unknown; contentTrust?: 'trusted' | 'untrusted' | 'mixed' | 'unknown'; provenance?: unknown[]; deleted?: boolean }): Record<string, unknown> {
    this.options.authorizeAdministrator(principalId);
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) throw new TypeError('A positive expected Memory revision is required.');
    const now = this.#now();
      if (input.botId) this.#botRow(db, input.botId);
      const historical = input.botId
        ? db.prepare('SELECT id,memory_key FROM memory_entries WHERE id=? AND bot_id=?').get(input.entryId, input.botId) as Record<string, unknown> | undefined
        : db.prepare('SELECT id,memory_key FROM global_memory_entries WHERE id=?').get(input.entryId) as Record<string, unknown> | undefined;
      if (!historical) throw new RuntimeNotFoundError('Memory entry not found.');
      const current = input.botId
        ? db.prepare('SELECT id,bot_id,memory_key,revision,value_json,content_trust,provenance,status FROM memory_entries WHERE bot_id=? AND memory_key=? AND is_current=1').get(input.botId, String(historical.memory_key)) as Record<string, unknown> | undefined
        : db.prepare('SELECT id,memory_key,revision,value_json,content_trust,provenance,status FROM global_memory_entries WHERE memory_key=? AND is_current=1').get(String(historical.memory_key)) as Record<string, unknown> | undefined;
      if (!current) throw new Error('Memory key has no current revision.');
      if (String(current.id) !== input.entryId || Number(current.revision) !== input.expectedRevision) throw new RuntimeConflictError('Memory revision conflict.');
      if (current.status !== 'active') throw new RuntimeNotFoundError('Active Memory entry not found.');
      const revision = input.expectedRevision + 1;
      const value = input.value === undefined ? String(current.value_json) : json(input.value);
      const trust = input.contentTrust ?? String(current.content_trust);
      const provenance = input.provenance === undefined ? String(current.provenance) : json(input.provenance);
      const status = input.deleted ? 'deleted' : 'active';
      if (input.botId) db.prepare('UPDATE memory_entries SET is_current=0 WHERE id=?').run(String(current.id));
      else db.prepare('UPDATE global_memory_entries SET is_current=0 WHERE id=?').run(String(current.id));
      const id = randomUUID();
      if (input.botId) {
        db.prepare("INSERT INTO memory_entries(id,bot_id,memory_key,revision,value_json,content_trust,instruction_authority,provenance,status,is_current,created_at) VALUES (?,?,?,?,?,?,'data',?,?,1,?)").run(id,input.botId,String(current.memory_key),revision,value,trust,provenance,status,now);
      } else {
        db.prepare("INSERT INTO global_memory_entries(id,memory_key,revision,value_json,content_trust,instruction_authority,provenance,status,is_current,created_at) VALUES (?,?,?,?,?,'data',?,?,1,?)").run(id,String(current.memory_key),revision,value,trust,provenance,status,now);
      }
      const botId = input.botId ?? null;
      const eventType = status === 'deleted' ? (botId ? 'bot.memory_deleted' : 'global_memory.deleted') : (botId ? 'bot.memory_updated' : 'global_memory.updated');
      this.#event(db,botId,null,eventType,{key:current.memory_key,revision},now);
      this.options.audit?.(db,principalId,status === 'deleted' ? 'memory.delete' : 'memory.update','allow',{key:current.memory_key,revision,entryId:id},botId ?? undefined);
      return { entryId:id, ...(botId ? {botId} : {}), key:current.memory_key, revision, value:JSON.parse(value), contentTrust:trust, provenance:JSON.parse(provenance), status, createdAt:now };
  }

  admitMessageInTransaction(db: Database, input: AdmissionInput): RunReference {
    const key = input.idempotencyKey.trim();
    const content = input.content.trim();
    if (!input.principalId || !input.botId || !key || !content) throw new TypeError('Principal, Bot, idempotency key, and message content are required.');
    if (!Number.isSafeInteger(input.expectedHistoryRevision) || input.expectedHistoryRevision < 1) {
      throw new TypeError('A positive expected history revision is required.');
    }
    const now = this.#now();
    const runId = randomUUID();
    const adapter = input.adapter ?? 'native';
    const triggerSnapshotDigest = digest({
      version: 1,
      botId: input.botId,
      content,
      expectedHistoryRevision: input.expectedHistoryRevision,
      ...(adapter === 'native' ? {} : { adapter }),
    });
      const principal = db.prepare("SELECT status FROM principals WHERE id = ?").get(input.principalId) as { status: string } | undefined;
      if (!principal || principal.status !== 'active') throw new RuntimeConflictError('Admission requires an active authenticated Principal.');

      db.prepare("DELETE FROM idempotency_keys WHERE principal_id = ? AND resource_scope = ? AND idempotency_key = ? AND expires_at <= ?").run(input.principalId, input.botId, key, now);
      const existing = db.prepare(`
        SELECT i.request_digest AS requestDigest, i.response_reference AS runId, r.bot_id AS botId,
          r.admission_sequence AS admissionSequence, r.status
        FROM idempotency_keys i LEFT JOIN runs r ON r.id = i.response_reference
        WHERE i.principal_id = ? AND i.operation = 'run.admit' AND i.resource_scope = ?
          AND i.idempotency_key = ? AND i.expires_at > ?
      `).get(input.principalId, input.botId, key, now) as Record<string, unknown> | undefined;
      if (existing) {
        if (existing.requestDigest !== triggerSnapshotDigest) throw new RuntimeConflictError('Idempotency key was already used with a different request.');
        if (!existing.runId) throw new Error('Idempotency record references a missing Run.');
        return {
          runId: String(existing.runId),
          botId: String(existing.botId),
          admissionSequence: Number(existing.admissionSequence),
          status: String(existing.status),
          replayed: true,
        };
      }

      const bot = this.#botRow(db, input.botId);
      if (this.options.isSystemAvailable && !this.options.isSystemAvailable(String(bot.workspace_path))) throw new RuntimeConflictError('System mode or Gateway resource policy does not allow new Admission.');
      if (bot.lifecycle_status !== 'enabled') throw new RuntimeConflictError(`Bot is not accepting new Runs (state: ${bot.lifecycle_status}).`);
      if (Number(bot.history_revision) !== input.expectedHistoryRevision) {
        throw new RuntimeConflictError(`History revision conflict (expected ${input.expectedHistoryRevision}, current ${bot.history_revision}).`);
      }
      const pendingBot = Number(db.prepare("SELECT count(*) AS count FROM runs WHERE bot_id = ? AND status = 'queued'").get(input.botId)?.count);
      const pendingGlobal = Number(db.prepare("SELECT count(*) AS count FROM runs WHERE status = 'queued'").get()?.count);
      if (pendingBot >= this.#maxPendingPerBot || pendingGlobal >= this.#maxPendingGlobal) {
        throw new RuntimeConflictError('Persistent Run queue is full.');
      }

      const profile = db.prepare('SELECT id, version, profile FROM permission_profiles WHERE bot_id = ? AND id = ?')
        .get(input.botId, String(bot.current_permission_profile_id)) as { id: string; version: number; profile: string } | undefined;
      if (!profile) throw new Error('Bot current Permission Profile is missing.');
      const sequence = Number(bot.next_admission_sequence);
      const admissionHistoryRevision = Number(bot.history_revision);
      const nextHistoryRevision = admissionHistoryRevision + 1;
      const snapshot = {
        version: 1,
        request: { type: 'interactive_message', ...(adapter === 'native' ? {} : { adapter }), content },
        botConfiguration: {
          configRevision: Number(bot.config_revision),
          contextVersion: Number(bot.context_version),
          soul: String(bot.soul),
          soulRevision: Number(bot.soul_revision),
          model: String(bot.model),
          permissionProfileId: profile.id,
          permissionProfileVersion: Number(profile.version),
          permissionProfile: JSON.parse(profile.profile) as JsonObject,
        },
        admittedHistoryRevision: admissionHistoryRevision,
        historyRevisionAfterAdmission: nextHistoryRevision,
      };
      db.prepare(`
        INSERT INTO runs(id, bot_id, permission_profile_id, admission_sequence, context_version,
          status, trigger_type, trigger_snapshot, queue_deadline_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'queued', 'interactive', ?, ?, ?, ?)
      `).run(runId, input.botId, profile.id, sequence, Number(bot.context_version), json(snapshot), now + this.#queueTtlMs, now, now);
      if (!this.#tryReserveStorage(db, runId)) throw new RuntimeConflictError('Control-plane storage capacity is reserved for active work.');
      db.prepare(`
        INSERT INTO messages(id, bot_id, run_id, message_ordinal, role, source, content,
          visibility, content_trust, instruction_authority, provenance, created_at)
        VALUES (?, ?, ?, 1, 'user', 'client_input', ?, 'public', 'untrusted', 'authorized_user', '[]', ?)
      `).run(randomUUID(), input.botId, runId, content, now);
      db.prepare(`
        INSERT INTO idempotency_keys(id, principal_id, operation, resource_scope, idempotency_key,
          request_digest, response_reference, created_at, expires_at)
        VALUES (?, ?, 'run.admit', ?, ?, ?, ?, ?, ?)
      `).run(randomUUID(), input.principalId, input.botId, key, triggerSnapshotDigest, runId, now, now + 24 * 60 * 60_000);
      db.prepare('UPDATE bots SET next_admission_sequence = ?, history_revision = ?, updated_at = ? WHERE id = ?')
        .run(sequence + 1, nextHistoryRevision, now, input.botId);
      this.#event(db, input.botId, runId, 'run.admitted', { runId, admissionSequence: sequence, triggerType: 'interactive' }, now);
      return { runId, botId: input.botId, admissionSequence: sequence, status: 'queued', replayed: false };
  }

  admitScheduledOccurrenceInTransaction(db: Database, input: { jobId: string; jobRevision: number; expectedNextRunAt: number; scheduledOccurrence: number; nextRunAt: number; heartbeatInstruction?: string; now?: number }): ScheduledAdmissionResult {
    if (!input.jobId || !Number.isSafeInteger(input.jobRevision) || input.jobRevision < 1
      || !Number.isSafeInteger(input.expectedNextRunAt) || input.expectedNextRunAt < 0
      || !Number.isSafeInteger(input.scheduledOccurrence) || input.scheduledOccurrence < 0
      || !Number.isSafeInteger(input.nextRunAt) || input.nextRunAt <= input.scheduledOccurrence) {
      throw new TypeError('A Job ID, positive revision, due occurrence, and future next occurrence are required.');
    }
    const now = input.now ?? this.#now();
      const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(input.jobId) as Record<string, unknown> | undefined;
      if (!job) throw new RuntimeNotFoundError('Job not found.');
      const botId = String(job.bot_id);
      const jobType = String(job.job_type);
      if (String(job.status) !== 'enabled' || !['interval', 'heartbeat'].includes(jobType)) return { admitted: false, duplicate: false, botId, reason: 'job_disabled_or_unsupported' };
      if (jobType === 'heartbeat' && (typeof input.heartbeatInstruction !== 'string' || !input.heartbeatInstruction.trim())) {
        return { admitted: false, duplicate: false, botId, reason: 'heartbeat_instruction_missing' };
      }
      if (Number(job.revision) !== input.jobRevision || Number(job.next_run_at) !== input.expectedNextRunAt) {
        return { admitted: false, duplicate: false, botId, reason: 'job_revision_or_schedule_changed' };
      }
      const advanceSchedule = () => db.prepare('UPDATE jobs SET next_run_at=MAX(next_run_at,?),updated_at=? WHERE id=? AND revision=?')
        .run(input.nextRunAt, now, input.jobId, input.jobRevision);
      const outstanding = Number(db.prepare(`SELECT COUNT(*) AS count FROM job_runs j JOIN runs r ON r.id=j.run_id
        WHERE j.job_id=? AND r.status NOT IN ('completed','failed','aborted','abandoned')`).get(input.jobId)?.count ?? 0);
      const persistedCoalesced = job.coalesced_occurrence === null || job.coalesced_occurrence === undefined
        ? undefined : Number(job.coalesced_occurrence);
      const occurrence = persistedCoalesced !== undefined && outstanding < Number(job.max_pending_runs)
        ? Math.max(input.scheduledOccurrence, persistedCoalesced) : input.scheduledOccurrence;
      const dedupKey = `${input.jobRevision}:${occurrence}`;
      const existing = db.prepare('SELECT run_id AS runId FROM job_runs WHERE job_id=? AND dedup_key=?').get(input.jobId, dedupKey) as { runId: string } | undefined;
      if (existing) {
        db.prepare('UPDATE jobs SET next_run_at=MAX(next_run_at,?),coalesced_occurrence=NULL,updated_at=? WHERE id=? AND revision=?')
          .run(input.nextRunAt, now, input.jobId, input.jobRevision);
        return { admitted: false, duplicate: true, botId, runId: existing.runId, reason: 'occurrence_already_admitted' };
      }
      if (outstanding >= Number(job.max_pending_runs)) {
        if (String(job.overlap_policy) === 'coalesce') {
          db.prepare('UPDATE jobs SET coalesced_occurrence=MAX(COALESCE(coalesced_occurrence,0),?),next_run_at=MAX(next_run_at,?),updated_at=? WHERE id=? AND revision=?')
            .run(occurrence, input.nextRunAt, now, input.jobId, input.jobRevision);
          this.#event(db, botId, null, 'job.occurrence_coalesced', { jobId: input.jobId, revision: input.jobRevision, scheduledOccurrence: occurrence }, now);
          return { admitted: false, duplicate: false, botId, reason: 'occurrence_coalesced' };
        }
        advanceSchedule();
        this.#event(db, botId, null, 'job.occurrence_skipped', { jobId: input.jobId, revision: input.jobRevision, scheduledOccurrence: input.scheduledOccurrence, reason: 'overlap' }, now);
        return { admitted: false, duplicate: false, botId, reason: 'overlap' };
      }
      const bot = this.#botRow(db, botId);
      if (this.options.isSystemAvailable && !this.options.isSystemAvailable(String(bot.workspace_path))) {
        // Keep the occurrence due so it can be admitted once the persisted mode or resource gate reopens.
        return { admitted: false, duplicate: false, botId, reason: 'system_unavailable' };
      }
      if (bot.lifecycle_status !== 'enabled') {
        advanceSchedule();
        this.#event(db, botId, null, 'job.occurrence_skipped', { jobId: input.jobId, revision: input.jobRevision, scheduledOccurrence: input.scheduledOccurrence, reason: 'bot_unavailable' }, now);
        return { admitted: false, duplicate: false, botId, reason: 'bot_unavailable' };
      }
      const pendingBot = Number(db.prepare("SELECT count(*) AS count FROM runs WHERE bot_id=? AND status='queued'").get(botId)?.count ?? 0);
      const pendingGlobal = Number(db.prepare("SELECT count(*) AS count FROM runs WHERE status='queued'").get()?.count ?? 0);
      if (pendingBot >= this.#maxPendingPerBot || pendingGlobal >= this.#maxPendingGlobal) {
        advanceSchedule();
        this.#event(db, botId, null, 'job.occurrence_skipped', { jobId: input.jobId, revision: input.jobRevision, scheduledOccurrence: input.scheduledOccurrence, reason: 'queue_full' }, now);
        return { admitted: false, duplicate: false, botId, reason: 'queue_full' };
      }

      const policy = JSON.parse(String(job.trigger_policy)) as JsonObject;
      const content = jobType === 'heartbeat'
        ? input.heartbeatInstruction!.trim()
        : typeof policy.content === 'string' ? policy.content.trim() : '';
      if (!content) {
        advanceSchedule();
        this.#event(db, botId, null, 'job.occurrence_skipped', { jobId: input.jobId, revision: input.jobRevision, scheduledOccurrence: input.scheduledOccurrence, reason: 'missing_trigger_content' }, now);
        return { admitted: false, duplicate: false, botId, reason: 'missing_trigger_content' };
      }
      const runId = randomUUID(), jobRunId = randomUUID();
      const sequence = Number(bot.next_admission_sequence), historyRevision = Number(bot.history_revision);
      const profile = db.prepare('SELECT id,version,profile FROM permission_profiles WHERE bot_id=? AND id=?')
        .get(botId, String(bot.current_permission_profile_id)) as { id: string; version: number; profile: string } | undefined;
      if (!profile) throw new Error('Bot current Permission Profile is missing.');
      const heartbeatProfile = jobType === 'heartbeat'
        ? { ...(JSON.parse(profile.profile) as JsonObject), tools: [], askTools: [] }
        : JSON.parse(profile.profile) as JsonObject;
      const historyRevisionAfterAdmission = historyRevision + (jobType === 'heartbeat' ? 0 : 1);
      const triggerSnapshot = {
        version: 1,
        request: { type: jobType === 'heartbeat' ? 'heartbeat' : 'job_trigger', jobId: input.jobId, jobRevision: input.jobRevision, scheduledOccurrence: occurrence, content },
        job: { id: input.jobId, revision: input.jobRevision, type: jobType, missedTriggerPolicy: String(job.missed_trigger_policy), overlapPolicy: String(job.overlap_policy) },
        botConfiguration: {
          configRevision: Number(bot.config_revision), contextVersion: Number(bot.context_version), soul: String(bot.soul),
          soulRevision: Number(bot.soul_revision), model: String(bot.model), permissionProfileId: profile.id,
          permissionProfileVersion: Number(profile.version), permissionProfile: heartbeatProfile,
        },
        admittedHistoryRevision: historyRevision,
        historyRevisionAfterAdmission,
      };
      db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,queue_deadline_at,created_at,updated_at)
        VALUES (?,?,?,?,?,'queued',?,?,?,?,?)`).run(runId, botId, profile.id, sequence, Number(bot.context_version), jobType === 'heartbeat' ? 'heartbeat' : 'job', json(triggerSnapshot), now + this.#queueTtlMs, now, now);
      if (!this.#tryReserveStorage(db, runId)) {
        db.prepare('DELETE FROM runs WHERE id=?').run(runId);
        return { admitted: false, duplicate: false, botId, reason: 'storage_capacity' };
      }
      db.prepare(`INSERT INTO job_runs(id,bot_id,job_id,run_id,job_revision,dedup_key,scheduled_occurrence,created_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(jobRunId, botId, input.jobId, runId, input.jobRevision, dedupKey, occurrence, now);
      db.prepare('UPDATE runs SET job_run_id=? WHERE id=?').run(jobRunId, runId);
      if (jobType !== 'heartbeat') db.prepare(`INSERT INTO messages(id,bot_id,run_id,message_ordinal,role,source,content,visibility,content_trust,instruction_authority,provenance,created_at)
        VALUES (?,?,?,1,'user','job_trigger',?,'public','untrusted','data','[]',?)`).run(randomUUID(), botId, runId, content, now);
      db.prepare('UPDATE bots SET next_admission_sequence=?,history_revision=?,updated_at=? WHERE id=?')
        .run(sequence + 1, historyRevisionAfterAdmission, now, botId);
      db.prepare('UPDATE jobs SET next_run_at=MAX(next_run_at,?),coalesced_occurrence=NULL,updated_at=? WHERE id=? AND revision=?')
        .run(input.nextRunAt, now, input.jobId, input.jobRevision);
      this.#event(db, botId, runId, 'run.admitted', { runId, admissionSequence: sequence, triggerType: jobType, jobId: input.jobId, jobRunId, scheduledOccurrence: occurrence }, now);
      this.#event(db, botId, runId, 'job.run_admitted', { jobId: input.jobId, jobRunId, runId, revision: input.jobRevision, scheduledOccurrence: occurrence, jobType }, now);
      return { admitted: true, duplicate: false, botId, runId };
  }

  admitManualJobInTransaction(db: Database, input: { principalId: string; jobId: string; expectedJobRevision: number; idempotencyKey: string; now?: number }): RunReference {
    const key = input.idempotencyKey.trim();
    if (!input.principalId || !input.jobId || !key || key.length > 200
      || !Number.isSafeInteger(input.expectedJobRevision) || input.expectedJobRevision < 1) {
      throw new TypeError('Principal, Job, expected revision, and bounded idempotency key are required.');
    }
    const now = input.now ?? this.#now();
    const idempotencyDigest = createHash('sha256').update(key).digest('hex');
    const requestDigest = digest({ jobId: input.jobId, expectedJobRevision: input.expectedJobRevision });
      const principal = db.prepare('SELECT status FROM principals WHERE id=?').get(input.principalId) as { status: string } | undefined;
      if (!principal || principal.status !== 'active') throw new RuntimeConflictError('Manual Job admission requires an active Principal.');
      const existing = db.prepare(`SELECT j.request_digest AS requestDigest,j.run_id AS runId,r.bot_id AS botId,
        r.admission_sequence AS admissionSequence,r.status FROM job_runs j JOIN runs r ON r.id=j.run_id
        WHERE j.job_id=? AND j.manual_principal_id=? AND j.manual_idempotency_digest=?`)
        .get(input.jobId, input.principalId, idempotencyDigest) as Record<string, unknown> | undefined;
      if (existing) {
        if (existing.requestDigest !== requestDigest) throw new RuntimeConflictError('Manual Job idempotency key was reused with a different request.');
        return { runId: String(existing.runId), botId: String(existing.botId), admissionSequence: Number(existing.admissionSequence), status: String(existing.status), replayed: true };
      }

      const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(input.jobId) as Record<string, unknown> | undefined;
      if (!job) throw new RuntimeNotFoundError('Job not found.');
      if (String(job.status) !== 'enabled' || String(job.job_type) !== 'interval') throw new RuntimeConflictError('Only enabled Interval Jobs can be manually triggered.');
      if (Number(job.revision) !== input.expectedJobRevision) throw new RuntimeConflictError('Job revision conflict.');
      const botId = String(job.bot_id), bot = this.#botRow(db, String(job.bot_id));
      if (this.options.isSystemAvailable && !this.options.isSystemAvailable(String(bot.workspace_path))) throw new RuntimeConflictError('System mode or Gateway resource policy does not allow Job Admission.');
      if (bot.lifecycle_status !== 'enabled') throw new RuntimeConflictError('Job Bot is not accepting Runs.');
      const pendingForJob = Number(db.prepare(`SELECT COUNT(*) AS count FROM job_runs j JOIN runs r ON r.id=j.run_id
        WHERE j.job_id=? AND r.status NOT IN ('completed','failed','aborted','abandoned')`).get(input.jobId)?.count ?? 0);
      if (pendingForJob >= Number(job.max_pending_runs)) throw new RuntimeConflictError('Job has reached its pending Run limit.');
      const pendingBot = Number(db.prepare("SELECT count(*) AS count FROM runs WHERE bot_id=? AND status='queued'").get(botId)?.count ?? 0);
      const pendingGlobal = Number(db.prepare("SELECT count(*) AS count FROM runs WHERE status='queued'").get()?.count ?? 0);
      if (pendingBot >= this.#maxPendingPerBot || pendingGlobal >= this.#maxPendingGlobal) throw new RuntimeConflictError('Persistent Run queue is full.');
      const policy = JSON.parse(String(job.trigger_policy)) as JsonObject;
      const content = typeof policy.content === 'string' ? policy.content.trim() : '';
      if (!content) throw new RuntimeConflictError('Job has no configured trigger content.');

      const profile = db.prepare('SELECT id,version,profile FROM permission_profiles WHERE bot_id=? AND id=?')
        .get(botId, String(bot.current_permission_profile_id)) as { id: string; version: number; profile: string } | undefined;
      if (!profile) throw new Error('Bot current Permission Profile is missing.');
      const runId = randomUUID(), jobRunId = randomUUID();
      const sequence = Number(bot.next_admission_sequence), historyRevision = Number(bot.history_revision);
      const triggerSnapshot = {
        version: 1,
        request: { type: 'manual_job', jobId: input.jobId, jobRevision: input.expectedJobRevision, requestedBy: input.principalId, content },
        job: { id: input.jobId, revision: input.expectedJobRevision, type: 'interval', manual: true },
        botConfiguration: {
          configRevision: Number(bot.config_revision), contextVersion: Number(bot.context_version), soul: String(bot.soul),
          soulRevision: Number(bot.soul_revision), model: String(bot.model), permissionProfileId: profile.id,
          permissionProfileVersion: Number(profile.version), permissionProfile: JSON.parse(profile.profile) as JsonObject,
        },
        admittedHistoryRevision: historyRevision,
        historyRevisionAfterAdmission: historyRevision + 1,
      };
      db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,queue_deadline_at,created_at,updated_at)
        VALUES (?,?,?,?,?,'queued','job',?,?,?,?)`).run(runId, botId, profile.id, sequence, Number(bot.context_version), json(triggerSnapshot), now + this.#queueTtlMs, now, now);
      if (!this.#tryReserveStorage(db, runId)) throw new RuntimeConflictError('Control-plane storage capacity is reserved for active work.');
      db.prepare(`INSERT INTO job_runs(id,bot_id,job_id,run_id,job_revision,dedup_key,scheduled_occurrence,created_at,
        manual_principal_id,manual_idempotency_digest,request_digest) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(jobRunId, botId, input.jobId, runId, input.expectedJobRevision, 'manual:' + idempotencyDigest, now, now, input.principalId, idempotencyDigest, requestDigest);
      db.prepare('UPDATE runs SET job_run_id=? WHERE id=?').run(jobRunId, runId);
      db.prepare(`INSERT INTO messages(id,bot_id,run_id,message_ordinal,role,source,content,visibility,content_trust,instruction_authority,provenance,created_at)
        VALUES (?,?,?,1,'user','job_trigger',?,'public','untrusted','data','[]',?)`).run(randomUUID(), botId, runId, content, now);
      db.prepare('UPDATE bots SET next_admission_sequence=?,history_revision=?,updated_at=? WHERE id=?')
        .run(sequence + 1, historyRevision + 1, now, botId);
      this.#event(db, botId, runId, 'run.admitted', { runId, admissionSequence: sequence, triggerType: 'job', jobId: input.jobId, jobRunId, manual: true }, now);
      this.#event(db, botId, runId, 'job.run_admitted', { jobId: input.jobId, jobRunId, runId, revision: input.expectedJobRevision, manual: true }, now);
      this.options.audit?.(db, input.principalId, 'job.run_manual', 'allow', { jobId: input.jobId, jobRunId, runId, revision: input.expectedJobRevision }, botId);
      return { runId, botId, admissionSequence: sequence, status: 'queued', replayed: false };
  }

  skipMissedJobOccurrenceInTransaction(db: Database, input: { jobId: string; jobRevision: number; scheduledOccurrence: number; nextRunAt: number; now?: number }): boolean {
    const now = input.now ?? this.#now();
    const job = db.prepare("SELECT bot_id FROM jobs WHERE id=? AND revision=? AND status='enabled' AND next_run_at=?")
      .get(input.jobId, input.jobRevision, input.scheduledOccurrence) as { bot_id: string } | undefined;
    if (!job) return false;
    db.prepare('UPDATE jobs SET next_run_at=?,updated_at=? WHERE id=? AND revision=?')
      .run(input.nextRunAt, now, input.jobId, input.jobRevision);
    this.#event(db, job.bot_id, null, 'job.occurrence_skipped', {
      jobId: input.jobId, revision: input.jobRevision, scheduledOccurrence: input.scheduledOccurrence, reason: 'missed_policy_skip',
    }, now);
    return true;
  }

  tryReserveStorageInTransaction(db: Database, runId: string): boolean {
    return this.#tryReserveStorage(db, runId);
  }

  claimNextInTransaction(db: Database, botId: string): ClaimResult | undefined {
      const now = this.#now();
      const bot = this.#botRow(db, botId);
      if ((this.options.isSystemAvailable && !this.options.isSystemAvailable(String(bot.workspace_path))) || bot.lifecycle_status !== 'enabled' || bot.active_run_id !== null || this.#hasOwnedRun(db, botId)) return undefined;
      while (true) {
        const run = db.prepare(`
          SELECT id, admission_sequence, context_version, trigger_snapshot, queue_deadline_at, status, trigger_type
          FROM runs WHERE bot_id = ? AND status = 'queued'
          ORDER BY admission_sequence LIMIT 1
        `).get(botId) as Record<string, unknown> | undefined;
        if (!run) return undefined;
        const runId = String(run.id);
        if (!this.#tryReserveStorage(db, runId)) return undefined;
        const sequence = Number(run.admission_sequence);
        const trigger = JSON.parse(String(run.trigger_snapshot)) as JsonObject;
        const botConfiguration = trigger.botConfiguration as JsonObject;
        if (Number(run.queue_deadline_at) <= now) {
          this.#terminalizeQueued(db, runId, botId, sequence, 'queue_expired', now);
          continue;
        }
        const profile = db.prepare('SELECT id, version, profile FROM permission_profiles WHERE bot_id = ? AND id = ?')
          .get(botId, String(bot.current_permission_profile_id)) as { id: string; version: number; profile: string } | undefined;
        if (!profile || Number(bot.config_revision) !== Number(botConfiguration.configRevision)
          || Number(bot.context_version) !== Number(botConfiguration.contextVersion)
          || Number(bot.soul_revision) !== Number(botConfiguration.soulRevision)
          || profile.id !== botConfiguration.permissionProfileId
          || Number(profile.version) !== Number(botConfiguration.permissionProfileVersion)) {
          this.#terminalizeQueued(db, runId, botId, sequence, 'configuration_changed_before_claim', now);
          continue;
        }

        // Keep bounded Run IDs outermost so SQLite seeks messages by Run instead of rescanning the Bot history.
        const history = db.prepare(`
          WITH recent_runs AS (
            SELECT id, admission_sequence FROM runs
            WHERE bot_id=? AND context_version=? AND admission_sequence<=?
            ORDER BY admission_sequence DESC LIMIT ?
          ), run_sizes AS (
            SELECT rr.id AS runId, rr.admission_sequence AS admissionSequence,
              SUM(length(COALESCE(m.content,''))) AS characters
            FROM recent_runs rr
            CROSS JOIN messages m ON m.run_id=rr.id AND m.bot_id=? AND m.visibility='public'
            WHERE m.role<>'tool' AND NOT (m.role='assistant' AND EXISTS(
              SELECT 1 FROM tool_calls prior_tool_call WHERE prior_tool_call.invocation_id=m.model_invocation_id))
            GROUP BY rr.id,rr.admission_sequence
          ), budgeted_runs AS (
            SELECT runId,admissionSequence,
              SUM(characters) OVER (ORDER BY admissionSequence DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cumulativeCharacters
            FROM run_sizes
          )
          SELECT m.id, m.run_id AS runId, b.admissionSequence AS admissionSequence,
            m.message_ordinal AS messageOrdinal,m.role,m.source,m.content, NULL AS logicalResult, NULL AS providerToolCallId, '[]' AS toolCalls,m.content_trust AS contentTrust,
            m.instruction_authority AS instructionAuthority, m.provenance, m.tool_call_id AS toolCallId
          FROM budgeted_runs b CROSS JOIN messages m ON m.run_id=b.runId
          WHERE (b.cumulativeCharacters<=? OR b.admissionSequence=?)
            AND m.visibility='public' AND m.role<>'tool' AND NOT (m.role='assistant' AND EXISTS(
              SELECT 1 FROM tool_calls prior_tool_call WHERE prior_tool_call.invocation_id=m.model_invocation_id))
          ORDER BY b.admissionSequence, m.message_ordinal
        `).all(botId, Number(run.context_version), sequence, MAX_CONTEXT_HISTORY_RUNS, botId,
          DEFAULT_MODEL_CONTEXT_CHARACTER_LIMIT, sequence) as Array<Record<string, unknown>>;
        const memory = db.prepare(`
          SELECT memory_key AS key, value_json AS value, content_trust AS contentTrust,
            instruction_authority AS instructionAuthority, provenance, revision
          FROM memory_entries WHERE bot_id = ? AND status = 'active' AND is_current = 1 ORDER BY memory_key
        `).all(botId) as Array<Record<string, unknown>>;

        const globalMemory = db.prepare(`
          SELECT memory_key AS key, value_json AS value, content_trust AS contentTrust,
            instruction_authority AS instructionAuthority, provenance, revision
          FROM global_memory_entries WHERE status = 'active' AND is_current = 1 ORDER BY memory_key
        `).all() as Array<Record<string, unknown>>;
        const hydrateMemory = (entries: Array<Record<string, unknown>>) => entries.map((entry) => ({
          ...entry,
          value: JSON.parse(String(entry.value)) as unknown,
          provenance: JSON.parse(String(entry.provenance)) as unknown[],
        }));
        const runTriggerType = String(run.trigger_type);
        const heartbeat = runTriggerType === 'heartbeat';
        const permissionProfile = heartbeat
          ? { ...(JSON.parse(profile.profile) as JsonObject), tools: [], askTools: [] }
          : JSON.parse(profile.profile) as JsonObject;
        if (heartbeat) {
          const request = trigger.request as JsonObject;
          const content = typeof request.content === 'string' ? request.content : '';
          if (!content.trim()) {
            this.#terminalizeQueued(db, runId, botId, sequence, 'heartbeat_instruction_missing', now);
            continue;
          }
          history.push({
            id: 'heartbeat:' + runId, runId, admissionSequence: sequence, messageOrdinal: 0,
            role: 'user', source: 'heartbeat', content, contentTrust: 'untrusted',
            instructionAuthority: 'data', provenance: '[]',
          });
        }
        const inputSnapshot = {
          version: 1,
          runId,
          botId,
          admissionSequence: sequence,
          contextVersion: Number(bot.context_version),
          configRevision: Number(bot.config_revision),
          soul: String(bot.soul),
          soulRevision: Number(bot.soul_revision),
          model: String(bot.model),
          permissionProfile,
          permissionProfileId: profile.id,
          permissionProfileVersion: Number(profile.version),
          historyBoundarySequence: sequence,
          admittedHistoryRevision: Number(trigger.admittedHistoryRevision),
          messages: history,
          memory: hydrateMemory(memory),
          globalMemory: hydrateMemory(globalMemory),
        };
        const checkpoint = { version: 1, runId, step: 0, phase: 'build_context', updatedAt: now };
        const deadline = now + (heartbeat ? Math.min(this.#runTimeoutMs, 180_000) : this.#runTimeoutMs);
        db.prepare(`
          UPDATE runs SET status = 'running', permission_profile_id = ?, input_snapshot = ?,
            checkpoint = ?, deadline_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'
        `).run(profile.id, serializeRunInputSnapshot(compactRunInputSnapshotForStorage(inputSnapshot)), json(checkpoint), deadline, now, runId);
        const assigned = db.prepare('UPDATE bots SET active_run_id = ?, updated_at = ? WHERE id = ? AND active_run_id IS NULL')
          .run(runId, now, botId);
        if (assigned.changes !== 1) throw new RuntimeConflictError('Bot Ownership changed during Claim.');
        this.#event(db, botId, runId, 'run.claimed', { runId, deadlineAt: deadline, checkpointVersion: 1 }, now);
        return {
          runId,
          botId,
          admissionSequence: sequence,
          status: 'running',
          replayed: false,
          runDeadlineAt: deadline,
          inputSnapshot,
          checkpoint,
        };
      }
  }

  requestCancellationInTransaction(db: Database, runId: string, reason = 'requested', now = this.#now()): void {
    const normalizedReason = reason.trim();
    if (!normalizedReason) throw new TypeError('Cancellation reason is required.');
    const run = db.prepare('SELECT id, bot_id, status, cancellation_intent FROM runs WHERE id=?').get(runId) as Record<string, unknown> | undefined;
    if (!run) throw new RuntimeNotFoundError('Run not found: ' + runId);
    if (['completed', 'failed', 'aborted', 'abandoned'].includes(String(run.status))) return;
    if (run.status === 'queued') {
      db.prepare("UPDATE runs SET status='aborted', cancellation_intent=?, updated_at=? WHERE id=? AND status='queued'")
        .run(json({ reason: normalizedReason, requestedAt: now }), now, runId);
      this.#event(db, String(run.bot_id), runId, 'run.aborted', { runId, reason: normalizedReason }, now);
      return;
    }
    if (run.status !== 'running' && run.status !== 'awaiting_approval' && run.status !== 'cancelling' && run.status !== 'recovering') {
      throw new RuntimeConflictError('Run cannot accept cancellation from state ' + String(run.status) + '.');
    }
    const bot = this.#botRow(db, String(run.bot_id));
    if (bot.active_run_id !== runId) throw new RuntimeConflictError('Cancellation requires current Bot Ownership.');
    if (run.cancellation_intent === null) {
      db.prepare("UPDATE runs SET status='cancelling', cancellation_intent=?, updated_at=? WHERE id=?")
        .run(json({ reason: normalizedReason, requestedAt: now }), now, runId);
      this.#event(db, String(run.bot_id), runId, 'run.cancellation_requested', { runId, reason: normalizedReason }, now);
    }
  }
  settleRunInTransaction(
    db: Database,
    input: { runId: string; target: TerminalRunStatus; finalContent?: string; failureCode?: 'context_limit_exceeded'; administratorPrincipalId?: string },
    now = this.#now(),
    administratorAuthorized = false,
  ): void {
    if (input.target === 'abandoned' && !administratorAuthorized) {
      if (!input.administratorPrincipalId) throw new RuntimeConflictError('Abandoned settlement requires administrator authorization.');
      this.options.authorizeAdministrator(input.administratorPrincipalId);
    }
      const run = db.prepare('SELECT id, bot_id, status,trigger_type FROM runs WHERE id = ?').get(input.runId) as
        { id: string; bot_id: string; status: string; trigger_type: string } | undefined;
      if (!run) throw new RuntimeNotFoundError(`Run not found: ${input.runId}`);
      const current = run.status;
      const allowed = input.target === 'completed'
        ? ['running', 'recovering']
        : input.target === 'failed'
          ? ['running', 'recovering']
          : input.target === 'aborted'
            ? ['queued', 'running', 'cancelling', 'recovering']
            : ['recovering'];
      if (!allowed.includes(current)) throw new RuntimeConflictError(`Cannot settle Run from ${current} as ${input.target}.`);
      if (input.target === 'completed' && !input.finalContent?.trim()) {
        throw new RuntimeConflictError('Completed settlement requires a complete final response.');
      }
      if (ownedStatuses.includes(current as typeof ownedStatuses[number])) {
        const bot = this.#botRow(db, run.bot_id);
        if (bot.active_run_id !== run.id) throw new RuntimeConflictError('Owned Run does not match the Bot Ownership pointer.');
      }
      this.options.assertSettlementSafe?.(db, run.id);
      const isHeartbeat = run.trigger_type === 'heartbeat';
      let finalContent = input.finalContent;
      let heartbeatOutcome: 'noop' | 'action_required' | 'failed' | 'unknown' | undefined;
      let heartbeatReason: string | null = null;
      let verifiedHeartbeatNoop = false;
      if (isHeartbeat) {
        if (input.target === 'completed' && finalContent === heartbeatNoopSentinel) {
          const blockers = this.#heartbeatNoopBlockers(db, run.id, run.bot_id);
          if (blockers.length === 0) {
            heartbeatOutcome = 'noop';
            verifiedHeartbeatNoop = true;
          } else {
            heartbeatOutcome = 'action_required';
            heartbeatReason = blockers.join(',');
            finalContent = `Heartbeat requires operator review because No-op could not be verified: ${blockers.join(', ')}.`;
          }
        } else if (input.target === 'completed') {
          heartbeatOutcome = 'action_required';
          heartbeatReason = 'sentinel_not_matched';
        } else {
          heartbeatOutcome = input.target === 'aborted' ? 'unknown' : 'failed';
          heartbeatReason = input.target;
        }
      }
      if (input.target === 'completed') {
        const ordinal = Number(db.prepare('SELECT COALESCE(MAX(message_ordinal), 0) AS ordinal FROM messages WHERE run_id = ?')
          .get(run.id)?.ordinal) + 1;
        db.prepare(`
          INSERT INTO messages(id, bot_id, run_id, message_ordinal, role, source, content,
            visibility, content_trust, instruction_authority, provenance, created_at)
          VALUES (?, ?, ?, ?, 'assistant', 'provider_response', ?, ?, 'unknown', 'data', '[]', ?)
        `).run(randomUUID(), run.bot_id, run.id, ordinal, finalContent!.trim(), verifiedHeartbeatNoop ? 'internal' : 'public', now);
      }
      db.prepare("UPDATE messages SET visibility = ? WHERE run_id = ? AND visibility = ?").run("internal", run.id, "staged");
      db.prepare('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?').run(input.target, now, run.id);
      db.prepare('UPDATE bots SET active_run_id = NULL, history_revision = history_revision + ?, updated_at = ? WHERE id = ? AND active_run_id = ?')
        .run(input.target === 'completed' && !verifiedHeartbeatNoop ? 1 : 0, now, run.bot_id, run.id);
      if (isHeartbeat) {
        db.prepare(`UPDATE job_runs SET heartbeat_outcome=?,heartbeat_reason=?,heartbeat_completed_at=? WHERE run_id=?`)
          .run(heartbeatOutcome ?? 'unknown', heartbeatReason, now, run.id);
        this.#event(db, run.bot_id, run.id, 'heartbeat.completed', {
          runId: run.id, outcome: heartbeatOutcome ?? 'unknown', ...(heartbeatReason ? { reason: heartbeatReason } : {}),
        }, now);
      }
      this.#event(db, run.bot_id, run.id, 'run.settled', {
        runId: run.id, status: input.target,
        ...(input.target === 'failed' && input.failureCode ? { failureCode: input.failureCode } : {}),
      }, now);
  }

  #tryReserveStorage(db: Database, runId: string): boolean {
    return this.options.tryReserveStorage?.(db, runId) ?? true;
  }

  #heartbeatNoopBlockers(db: Database, runId: string, botId: string): string[] {
    const blockers: string[] = [];
    const finalInvocation = db.prepare(`SELECT response,status,transport_status FROM model_invocations
      WHERE run_id=? ORDER BY ordinal DESC LIMIT 1`).get(runId) as Record<string, unknown> | undefined;
    let providerSentinel = false;
    if (finalInvocation && finalInvocation.status === 'completed' && finalInvocation.transport_status === 'succeeded'
      && typeof finalInvocation.response === 'string') {
      try { providerSentinel = (JSON.parse(finalInvocation.response) as { text?: unknown }).text === heartbeatNoopSentinel; }
      catch { /* An invalid provider response cannot verify a no-op. */ }
    }
    if (!providerSentinel) blockers.push('sentinel_not_provider_response');
    const toolCalls = Number(db.prepare('SELECT COUNT(*) AS count FROM tool_calls WHERE run_id=?').get(runId)?.count ?? 0);
    if (toolCalls > 0) blockers.push('execution_present');
    const unresolvedInvocations = Number(db.prepare(`SELECT COUNT(*) AS count FROM model_invocations
      WHERE run_id=? AND (status<>'completed' OR transport_status<>'succeeded')`).get(runId)?.count ?? 0);
    if (unresolvedInvocations > 0) blockers.push('model_outcome_unresolved');
    const unknownUsage = Number(db.prepare(`SELECT COUNT(*) AS count FROM usage u JOIN model_invocations i ON i.id=u.invocation_id
      WHERE i.run_id=? AND (u.usage_status='unknown' OR u.cost_status='unknown')`).get(runId)?.count ?? 0);
    if (unknownUsage > 0) blockers.push('usage_unresolved');
    const activeAlerts = Number(db.prepare(`SELECT COUNT(*) AS count FROM alerts
      WHERE status IN ('open','acknowledged') AND (
        kind='low_storage' OR json_extract(details,'$.botId')=? OR json_extract(details,'$.runId')=?
      )`).get(botId, runId)?.count ?? 0);
    if (activeAlerts > 0) blockers.push('alert_requires_attention');
    return blockers;
  }


  updateBotConfigurationInTransaction(db: Database, principalId: string, botId: string, expectedConfigRevision: number, update: {
    name?: string;
    workspacePath?: string;
    model?: string;
    soul?: string;
    permissionProfile?: JsonObject;
  }): void {
    this.options.authorizeAdministrator(principalId);
    const now = this.#now();
      const bot = this.#botRow(db, botId);
      if (bot.lifecycle_status === 'deleting' || bot.lifecycle_status === 'deleted') {
        throw new RuntimeConflictError('A deleting or deleted Bot cannot be reconfigured.');
      }
      if (Number(bot.config_revision) !== expectedConfigRevision) {
        throw new RuntimeConflictError('Bot configuration revision conflict.');
      }
      this.options.assertNoUnresolvedRecovery?.(db, botId);
      if (bot.active_run_id !== null || this.#hasOwnedRun(db, botId)) {
        throw new RuntimeConflictError('Bot configuration cannot change while an Owned Run exists.');
      }
      this.#abortQueuedRuns(db, botId, 'bot_configuration_changed', now);
      const oldSoul = String(bot.soul);
      const soul = update.soul ?? oldSoul;
      const soulRevision = Number(bot.soul_revision) + (soul !== oldSoul ? 1 : 0);
      let profileId = String(bot.current_permission_profile_id);
      let profileVersion: number;
      if (update.permissionProfile) {
        const previous = db.prepare('SELECT version FROM permission_profiles WHERE bot_id = ? AND id = ?')
          .get(botId, profileId) as { version: number } | undefined;
        if (!previous) throw new Error('Bot current Permission Profile is missing.');
        profileId = randomUUID();
        profileVersion = Number(previous.version) + 1;
        db.prepare('INSERT INTO permission_profiles(id, bot_id, version, profile, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(profileId, botId, profileVersion, json(update.permissionProfile), now);
      } else {
        const current = db.prepare('SELECT version FROM permission_profiles WHERE bot_id = ? AND id = ?')
          .get(botId, profileId) as { version: number } | undefined;
        if (!current) throw new Error('Bot current Permission Profile is missing.');
        profileVersion = Number(current.version);
      }
      const name = update.name?.trim() ?? String(bot.name);
      const model = update.model?.trim() ?? String(bot.model);
      const workspacePath = update.workspacePath ? resolve(update.workspacePath) : String(bot.workspace_path);
      if (!name || !model || !workspacePath) throw new TypeError('Bot name, model, and workspace path cannot be empty.');
      this.#assertLogicalModel(db, model);
      const contextVersion = Number(bot.context_version) + 1;
      db.prepare('UPDATE bots SET name = ?, workspace_path = ?, model = ?, soul = ?, soul_revision = ?, config_revision = config_revision + 1, context_version = ?, history_revision = history_revision + 1, current_permission_profile_id = ?, updated_at = ? WHERE id = ?')
        .run(name, workspacePath, model, soul, soulRevision, contextVersion, profileId, now, botId);
      this.#event(db, botId, null, 'bot.configuration_changed', {
        botId,
        configRevision: expectedConfigRevision + 1,
        contextVersion,
        soulRevision,
        permissionProfileVersion: profileVersion,
      }, now);
      this.options.audit?.(db, principalId, 'bot.configuration_update', 'allow', {
        botId, configRevision: expectedConfigRevision + 1, fields: Object.keys(update).sort(),
      }, botId);
  }

  setLifecycleInTransaction(db: Database, principalId: string, botId: string, target: 'enabled' | 'paused'): void {
    this.options.authorizeAdministrator(principalId);
    const expected = target === 'paused' ? 'enabled' : 'paused';
    const now = this.#now();
      const bot = this.#botRow(db, botId);
      if (bot.lifecycle_status !== expected) throw new RuntimeConflictError(`Cannot move Bot from ${bot.lifecycle_status} to ${target}.`);
      db.prepare('UPDATE bots SET lifecycle_status = ?, updated_at = ? WHERE id = ?').run(target, now, botId);
      this.#event(db, botId, null, target === 'paused' ? 'bot.paused' : 'bot.resumed', { botId }, now);
      this.options.audit?.(db, principalId, target === 'paused' ? 'bot.pause' : 'bot.resume', 'allow', { botId }, botId);
  }

  #putMemory(db: Database, principalId: string, table: 'memory_entries' | 'global_memory_entries', botId: string | null, key: string, value: unknown, trust: string, provenance: unknown[]): number {
    const memoryKey = key.trim();
    if (!memoryKey || value === undefined) throw new TypeError('Memory key and value are required.');
    const now = this.#now();
      if (botId) this.#botRow(db, botId);
      const current = table === 'memory_entries'
        ? db.prepare('SELECT revision FROM memory_entries WHERE bot_id=? AND memory_key=? AND is_current=1').get(botId,memoryKey) as {revision:number}|undefined
        : db.prepare('SELECT revision FROM global_memory_entries WHERE memory_key=? AND is_current=1').get(memoryKey) as {revision:number}|undefined;
      const revision = (current?.revision ?? 0) + 1;
      if (current) {
        if (table === 'memory_entries') db.prepare('UPDATE memory_entries SET is_current=0 WHERE bot_id=? AND memory_key=? AND is_current=1').run(botId,memoryKey);
        else db.prepare('UPDATE global_memory_entries SET is_current=0 WHERE memory_key=? AND is_current=1').run(memoryKey);
      }
      const values = [randomUUID(), ...(botId ? [botId] : []), memoryKey, revision, json(value), trust, 'data', json(provenance), 'active', 1, now];
      const columns = botId ? 'id,bot_id,memory_key,revision,value_json,content_trust,instruction_authority,provenance,status,is_current,created_at' : 'id,memory_key,revision,value_json,content_trust,instruction_authority,provenance,status,is_current,created_at';
      db.prepare('INSERT INTO ' + table + '(' + columns + ') VALUES (' + values.map(() => '?').join(',') + ')').run(...values);
      this.#event(db,botId,null,botId ? 'bot.memory_updated' : 'global_memory.updated',{key:memoryKey,revision},now);
      this.options.audit?.(db,principalId,botId ? 'bot.memory_write' : 'global_memory.write','allow',{key:memoryKey,revision},botId ?? undefined);
      return revision;
  }

  #terminalizeQueued(db: Database, runId: string, botId: string, sequence: number, reason: string, now: number): void {
    db.prepare("UPDATE runs SET status = 'aborted', updated_at = ? WHERE id = ? AND status = 'queued'").run(now, runId);
    this.#event(db, botId, runId, 'run.aborted', { runId, admissionSequence: sequence, reason }, now);
  }

  #abortQueuedRuns(db: Database, botId: string, reason: string, now: number): void {
    const queued = db.prepare("SELECT id, admission_sequence FROM runs WHERE bot_id = ? AND status = 'queued' ORDER BY admission_sequence")
      .all(botId) as Array<{ id: string; admission_sequence: number }>;
    for (const run of queued) this.#terminalizeQueued(db, run.id, botId, Number(run.admission_sequence), reason, now);
  }

  #hasOwnedRun(db: Database, botId: string): boolean {
    return Boolean(db.prepare(`SELECT 1 FROM runs WHERE bot_id = ? AND status IN (${ownedStatuses.map(() => '?').join(',')}) LIMIT 1`)
      .get(botId, ...ownedStatuses));
  }

  #botRow(db: Database, botId: string): Record<string, unknown> {
    const row = db.prepare('SELECT * FROM bots WHERE id = ?').get(botId) as Record<string, unknown> | undefined;
    if (!row) throw new RuntimeNotFoundError(`Bot not found: ${botId}`);
    return row;
  }

  #assertLogicalModel(db: Database, modelId: string): void {
    const model = db.prepare('SELECT enabled FROM logical_models WHERE id=?').get(modelId) as { enabled: number } | undefined;
    if (!model || model.enabled !== 1) throw new RuntimeConflictError(`Bot model must reference an enabled Logical Model: ${modelId}`);
  }

  #event(db: Database, botId: string | null, runId: string | null, type: string, payload: JsonObject, now: number): void {
    db.prepare('INSERT INTO events(bot_id, run_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(botId, runId, type, json(payload), now);
  }

  #jobRecord(row: Record<string, unknown>): Record<string, unknown> {
    const { trigger_policy: triggerPolicy, missed_trigger_policy: missedTriggerPolicy, overlap_policy: overlapPolicy,
      max_pending_runs: maxPendingRuns, interval_ms: intervalMs, next_run_at: nextRunAt,
      bot_id: botId, job_type: jobType, coalesced_occurrence: coalescedOccurrence,
      created_at: createdAt, updated_at: updatedAt, ...rest } = row;
    return {
      ...rest,
      botId,
      jobType,
      intervalMs: Number(intervalMs),
      nextRunAt: Number(nextRunAt),
      missedTriggerPolicy,
      overlapPolicy,
      maxPendingRuns: Number(maxPendingRuns),
      triggerPolicy: JSON.parse(String(triggerPolicy)),
      coalescedOccurrence: coalescedOccurrence === null || coalescedOccurrence === undefined ? null : Number(coalescedOccurrence),
      createdAt: Number(createdAt),
      updatedAt: Number(updatedAt),
    };
  }
}


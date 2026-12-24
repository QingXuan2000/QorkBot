import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { GatewayStore } from '../store/sqlite-store.js';

type Row = Record<string, unknown>;
const json = (value: unknown): string => JSON.stringify(value);

export function configuredMonthlyModelLimit(): number | undefined {
  const value = process.env.MODEL_MONTHLY_RESERVATION_LIMIT_MICROS;
  if (value === undefined) return undefined;
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('MODEL_MONTHLY_RESERVATION_LIMIT_MICROS must be a non-negative safe integer.');
  }
  return Number(value);
}

export interface UsageReconciliationInput {
  invocationId: string;
  principalId: string;
  expectedRevision: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  currency: string;
  evidenceRef: string;
  reason: string;
  attempts?: Array<{ attemptId: string; inputTokens: number; outputTokens: number; costMicros: number; currency: string }>;
}

export class UsageReconciliationNotFoundError extends Error {
  constructor() { super('Model invocation was not found.'); this.name = 'UsageReconciliationNotFoundError'; }
}
export class UsageReconciliationConflictError extends Error {
  constructor(message: string) { super(message); this.name = 'UsageReconciliationConflictError'; }
}

export class BudgetReconciliationService {
  constructor(private readonly store: GatewayStore, private readonly monthlyLimitMicros?: number) {}

  reconcileInTransaction(database: DatabaseSync, input: UsageReconciliationInput): Record<string, unknown> {
    const currency = input.currency.trim().toUpperCase();
    if (!input.invocationId || !input.principalId) throw new TypeError('Invocation and Principal IDs are required.');
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new RangeError('Expected reconciliation revision must be a non-negative safe integer.');
    for (const [name, value] of Object.entries({ inputTokens: input.inputTokens, outputTokens: input.outputTokens, costMicros: input.costMicros })) {
      if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative safe integer.`);
    }
    const totalTokens = input.inputTokens + input.outputTokens;
    if (!Number.isSafeInteger(totalTokens)) throw new RangeError('Total token count exceeds the supported integer range.');
    if (!/^[A-Z]{3}$/.test(currency)) throw new TypeError('Currency must be an ISO-style three-letter code.');
    const evidenceRef = input.evidenceRef.trim();
    const reason = input.reason.trim();
    if (!evidenceRef || evidenceRef.length > 2048) throw new TypeError('Evidence reference must be 1–2048 characters.');
    if (!reason || reason.length > 1000) throw new TypeError('Reconciliation reason must be 1–1000 characters.');

    const attemptEntries = input.attempts?.map((attempt) => {
      const attemptCurrency = attempt.currency.trim().toUpperCase();
      if (!attempt.attemptId || !Number.isSafeInteger(attempt.inputTokens) || attempt.inputTokens < 0
        || !Number.isSafeInteger(attempt.outputTokens) || attempt.outputTokens < 0
        || !Number.isSafeInteger(attempt.costMicros) || attempt.costMicros < 0
        || !/^[A-Z]{3}$/.test(attemptCurrency)) {
        throw new TypeError('Each attempt reconciliation requires an ID, non-negative counts/cost, and a three-letter currency.');
      }
      const attemptTotal = attempt.inputTokens + attempt.outputTokens;
      if (!Number.isSafeInteger(attemptTotal)) throw new RangeError('Attempt token count exceeds the supported integer range.');
      return { ...attempt, currency: attemptCurrency, totalTokens: attemptTotal };
    });

      const db = database;
      const row = db.prepare(`SELECT i.id,i.status AS invocationStatus,i.transport_status AS transportStatus,i.response,
          u.usage_status AS usageStatus,u.cost_status AS costStatus,u.input_tokens AS inputTokens,u.output_tokens AS outputTokens,
          b.status AS reservationStatus
        FROM model_invocations i JOIN usage u ON u.invocation_id=i.id
        LEFT JOIN budget_reservations b ON b.invocation_id=i.id WHERE i.id=?`).get(input.invocationId) as Row | undefined;
      if (!row) throw new UsageReconciliationNotFoundError();
      if (row.invocationStatus !== 'completed' || row.transportStatus !== 'succeeded' || row.response === null) {
        throw new UsageReconciliationConflictError('Only a completed provider response with a known successful transport can be reconciled.');
      }
      const previous = db.prepare('SELECT id,revision FROM usage_reconciliations WHERE invocation_id=? ORDER BY revision DESC LIMIT 1').get(input.invocationId) as Row | undefined;
      const currentRevision = previous ? Number(previous.revision) : 0;
      if (input.expectedRevision !== currentRevision) throw new UsageReconciliationConflictError(`Expected reconciliation revision ${currentRevision}.`);
      const firstReconciliation = currentRevision === 0;
      if (firstReconciliation && (!['tokens_only', 'unknown'].includes(String(row.usageStatus)) || row.costStatus !== 'unknown')) {
        throw new UsageReconciliationConflictError('First reconciliation requires usage with unknown cost.');
      }
      if (!firstReconciliation && (row.usageStatus !== 'known' || row.costStatus !== 'reconciled')) {
        throw new UsageReconciliationConflictError('Current usage state does not match the latest reconciliation record.');
      }
      if (firstReconciliation && row.usageStatus === 'tokens_only' && (Number(row.inputTokens) !== input.inputTokens || Number(row.outputTokens) !== input.outputTokens)) {
        throw new UsageReconciliationConflictError('Submitted token counts do not match the Gateway-recorded provider usage.');
      }
      if ((firstReconciliation && row.reservationStatus !== 'unknown') || (!firstReconciliation && row.reservationStatus !== 'settled')) {
        throw new UsageReconciliationConflictError('Budget reservation state does not match the reconciliation revision.');
      }

      const persistedAttempts = db.prepare(`SELECT a.id,a.status,a.transport_status AS transportStatus,u.usage_status AS usageStatus,
          u.cost_status AS costStatus,u.input_tokens AS inputTokens,u.output_tokens AS outputTokens
        FROM model_attempts a JOIN model_attempt_usage u ON u.attempt_id=a.id WHERE a.invocation_id=? ORDER BY a.attempt_number`)
        .all(input.invocationId) as Row[];
      if (!persistedAttempts.length) throw new UsageReconciliationConflictError('Invocation has no persisted model attempts.');
      if (persistedAttempts.length > 1 && !attemptEntries) {
        throw new UsageReconciliationConflictError('Multi-attempt invocations require an explicit reconciliation entry for every attempt.');
      }
      if (attemptEntries) {
        if (attemptEntries.length !== persistedAttempts.length || new Set(attemptEntries.map((attempt) => attempt.attemptId)).size !== attemptEntries.length) {
          throw new UsageReconciliationConflictError('Attempt reconciliation must include each persisted attempt exactly once.');
        }
        const byId = new Map(attemptEntries.map((attempt) => [attempt.attemptId, attempt]));
        if (persistedAttempts.some((attempt) => !byId.has(String(attempt.id)))) {
          throw new UsageReconciliationConflictError('Attempt reconciliation contains missing or foreign attempt IDs.');
        }
        let totalInput = 0;
        let totalOutput = 0;
        let totalCost = 0;
        for (const persisted of persistedAttempts) {
          const attempt = byId.get(String(persisted.id))!;
          if (attempt.currency !== currency) throw new UsageReconciliationConflictError('All attempts must use the invocation reconciliation currency.');
          totalInput += attempt.inputTokens;
          totalOutput += attempt.outputTokens;
          totalCost += attempt.costMicros;
          if (![totalInput, totalOutput, totalCost].every(Number.isSafeInteger)) throw new RangeError('Aggregated attempt accounting exceeds the supported integer range.');
          if (!['succeeded', 'failed'].includes(String(persisted.status)) || persisted.transportStatus !== 'succeeded') {
            throw new UsageReconciliationConflictError('Every reconciled attempt must have a known completed transport outcome.');
          }
          if (firstReconciliation && ['tokens_only', 'known'].includes(String(persisted.usageStatus))
            && (Number(persisted.inputTokens) !== attempt.inputTokens || Number(persisted.outputTokens) !== attempt.outputTokens)) {
            throw new UsageReconciliationConflictError('Attempt token counts do not match Gateway-recorded provider usage.');
          }
          if (firstReconciliation && !(persisted.usageStatus === 'unknown'
            || persisted.usageStatus === 'tokens_only' && persisted.costStatus === 'unknown'
            || persisted.usageStatus === 'known' && persisted.costStatus === 'estimated')) {
            throw new UsageReconciliationConflictError('First attempt reconciliation requires unknown usage or tokens with unknown cost.');
          }
          if (!firstReconciliation && (persisted.usageStatus !== 'known' || persisted.costStatus !== 'reconciled')) {
            throw new UsageReconciliationConflictError('Every attempt must match the latest reconciliation before a correction.');
          }
        }
        if (totalInput !== input.inputTokens || totalOutput !== input.outputTokens || totalCost !== input.costMicros) {
          throw new UsageReconciliationConflictError('Invocation totals must equal the sum of its attempt entries.');
        }
      }

      const now = Date.now();
      const id = randomUUID();
      db.prepare(`INSERT INTO usage_reconciliations(id,invocation_id,revision,supersedes_reconciliation_id,principal_id,prior_usage_status,prior_cost_status,
        input_tokens,output_tokens,total_tokens,cost_micros,currency,evidence_ref,reason,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, input.invocationId, currentRevision + 1, previous ? String(previous.id) : null, input.principalId,
          String(row.usageStatus), String(row.costStatus), input.inputTokens, input.outputTokens, totalTokens,
          input.costMicros, currency, evidenceRef, reason, now);
      const updatedUsage = db.prepare(`UPDATE usage SET input_tokens=?,output_tokens=?,total_tokens=?,cost_micros=?,currency=?,
        usage_status='known',cost_status='reconciled',pricing_revision=NULL,usage_source='provider',usage_completeness='complete'
        WHERE invocation_id=? AND usage_status=? AND cost_status=?`)
        .run(input.inputTokens, input.outputTokens, totalTokens, input.costMicros, currency, input.invocationId, String(row.usageStatus), String(row.costStatus));
      if (updatedUsage.changes !== 1) throw new UsageReconciliationConflictError('Usage changed while reconciliation was being applied.');
      const updatedInvocation = db.prepare("UPDATE model_invocations SET usage_status='reported' WHERE id=? AND status='completed' AND transport_status='succeeded'")
        .run(input.invocationId);
      if (updatedInvocation.changes !== 1) throw new UsageReconciliationConflictError('Invocation changed while reconciliation was being applied.');
      if (firstReconciliation) {
        const settled = db.prepare("UPDATE budget_reservations SET status='settled',settled_at=? WHERE invocation_id=? AND status='unknown'")
          .run(now, input.invocationId);
        if (settled.changes !== 1) throw new UsageReconciliationConflictError('Budget reservation changed while reconciliation was being applied.');
      }
      if (attemptEntries) {
        for (const attempt of attemptEntries) {
          const persisted = persistedAttempts.find((item) => String(item.id) === attempt.attemptId)!;
          const updated = db.prepare(`UPDATE model_attempt_usage SET input_tokens=?,output_tokens=?,total_tokens=?,cached_input_tokens=NULL,cache_write_tokens=NULL,
            reasoning_tokens=NULL,cost_micros=?,currency=?,usage_status='known',cost_status='reconciled',pricing_revision=NULL,
            usage_source='provider',usage_completeness='complete',recorded_at=? WHERE attempt_id=? AND usage_status=? AND cost_status=?`)
            .run(attempt.inputTokens, attempt.outputTokens, attempt.totalTokens, attempt.costMicros, attempt.currency, now, attempt.attemptId,
              String(persisted.usageStatus), String(persisted.costStatus));
          if (updated.changes !== 1) throw new UsageReconciliationConflictError('Attempt usage changed while reconciliation was being applied.');
          db.prepare('UPDATE model_attempts SET input_tokens=?,output_tokens=? WHERE id=?').run(attempt.inputTokens, attempt.outputTokens, attempt.attemptId);
        }
      } else if (persistedAttempts.length===1) {
        const attemptId=String(persistedAttempts[0]!.id);
        db.prepare(`UPDATE model_attempt_usage SET input_tokens=?,output_tokens=?,total_tokens=?,cached_input_tokens=NULL,cache_write_tokens=NULL,
          reasoning_tokens=NULL,cost_micros=?,currency=?,usage_status='known',cost_status='reconciled',pricing_revision=NULL,
          usage_source='provider',usage_completeness='complete',recorded_at=? WHERE attempt_id=?`)
          .run(input.inputTokens,input.outputTokens,totalTokens,input.costMicros,currency,now,attemptId);
        db.prepare('UPDATE model_attempts SET input_tokens=?,output_tokens=? WHERE id=?').run(input.inputTokens,input.outputTokens,attemptId);
      }
      this.#audit(db, input.principalId, input.invocationId, { reconciliationId: id, revision: currentRevision + 1, supersedes: previous ? String(previous.id) : null, inputTokens: input.inputTokens,
        outputTokens: input.outputTokens, costMicros: input.costMicros, currency, evidenceRef, reason,
        ...(attemptEntries ? { attempts: attemptEntries.map(({ attemptId, inputTokens, outputTokens, costMicros, currency: attemptCurrency }) => ({ attemptId, inputTokens, outputTokens, costMicros, currency: attemptCurrency })) } : {}) }, now);
      db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) SELECT r.bot_id,r.id,'ops.usage_reconciled',?,? FROM model_invocations i JOIN runs r ON r.id=i.run_id WHERE i.id=?")
        .run(json({ invocationId: input.invocationId, reconciliationId: id, revision: currentRevision + 1, costMicros: input.costMicros, currency }), now, input.invocationId);
      return { id, revision: currentRevision + 1, invocationId: input.invocationId, inputTokens: input.inputTokens, outputTokens: input.outputTokens,
        totalTokens, costMicros: input.costMicros, currency, usageStatus: 'known', costStatus: 'reconciled', reconciledAt: now };
  }

  summary(): { reservations: Array<Record<string, unknown>>; usage: Array<Record<string, unknown>>;
    monthly: { period: string; reservedMicros: number; limitMicros: number | null; currency: 'USD' } } {
    const period = new Date().toISOString().slice(0, 7);
    return this.store.read((db) => ({
      monthly: { period, reservedMicros: Number(db.prepare('SELECT reserved_micros FROM model_budget_periods WHERE period=?').get(period)?.reserved_micros ?? 0),
        limitMicros: this.monthlyLimitMicros ?? null, currency: 'USD' },
      reservations: db.prepare(`SELECT currency,status,COUNT(*) AS invocationCount,SUM(reserved_micros) AS reservedMicros
        FROM budget_reservations GROUP BY currency,status ORDER BY currency,status`).all() as Row[],
      usage: db.prepare(`SELECT usage_status AS usageStatus,cost_status AS costStatus,currency,COUNT(*) AS invocationCount,
        SUM(cost_micros) AS costMicros FROM usage GROUP BY usage_status,cost_status,currency ORDER BY usage_status,cost_status,currency`).all() as Row[],
    }));
  }

  #audit(db: DatabaseSync, principalId: string, invocationId: string, payload: Record<string, unknown>, now: number): void {
    db.prepare('INSERT INTO audit_log(principal_id,run_id,action,decision,payload,created_at) SELECT ?,i.run_id,\'model.usage.reconcile\',\'allow\',?,? FROM model_invocations i WHERE i.id=?')
      .run(principalId, json({ invocationId, ...payload }), now, invocationId);
  }
}

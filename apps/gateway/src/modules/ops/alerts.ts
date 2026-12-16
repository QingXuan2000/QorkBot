import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { GatewayStore } from '../store/sqlite-store.js';
import type { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import type { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';
import { observeDataFilesystem, warningFreeBytes, criticalFreeBytes } from './storage-policy.js';

type Row = Record<string, unknown>;
type AlertKind = 'manual_review_run' | 'unknown_model_invocation' | 'unknown_usage' | 'low_storage';
type AlertSeverity = 'warning' | 'critical';
type AlertCondition = { key: string; kind: AlertKind; severity: AlertSeverity; title: string; details: Record<string, unknown> };

const json = (value: unknown): string => JSON.stringify(value);

export interface PersistentAlertRecord {
  id: string;
  dedupKey: string;
  kind: AlertKind;
  severity: AlertSeverity;
  status: 'open' | 'acknowledged' | 'resolved';
  title: string;
  details: Record<string, unknown>;
  firstSeenAt: number;
  lastSeenAt: number;
  occurrences: number;
  acknowledgedBy: string | null;
  acknowledgedAt: number | null;
  resolvedAt: number | null;
}

export class AlertNotFoundError extends Error { constructor() { super('Alert not found.'); this.name = 'AlertNotFoundError'; } }
export class AlertConflictError extends Error { constructor(message: string) { super(message); this.name = 'AlertConflictError'; } }

export class PersistentAlertService {
  #lastUsageScanAt = 0;
  #timer: NodeJS.Timeout | undefined;
  #scan: Promise<void> | undefined;
  #stopped = false;
  #started = false;
  #paused = false;
  #signal: AbortSignal | undefined;

  constructor(
    private readonly store: GatewayStore,
    private readonly logger: Logger,
    private readonly dataDir: string,
    private readonly storageWrites: StorageWriteCommandQueue,
    private readonly scanIntervalMs = 30_000,
    private readonly minFreeBytes = warningFreeBytes,
    private readonly usageScanIntervalMs = 300_000,
  ) {
    if (!Number.isSafeInteger(scanIntervalMs) || scanIntervalMs < 1_000
      || !Number.isSafeInteger(minFreeBytes) || minFreeBytes < 1
      || !Number.isSafeInteger(usageScanIntervalMs) || usageScanIntervalMs < scanIntervalMs) {
      throw new RangeError('Alert scan policy must contain positive bounded integers, with usage scans no more frequent than the full scan.');
    }
  }

  async start(signal?: AbortSignal, initiallyPaused = false): Promise<void> {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#signal = signal;
    this.#paused = initiallyPaused;
    signal?.addEventListener('abort', () => { void this.stop(); }, { once: true });
    if (this.#paused) return;
    await this.reconcile();
    this.#schedule();
  }

  async pause(): Promise<void> {
    if (this.#stopped) return;
    this.#paused = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#scan;
  }

  resume(): void {
    if (this.#stopped || !this.#paused) return;
    this.#paused = false;
    if (!this.#started) this.#started = true;
    void this.reconcile();
    this.#schedule();
  }

  async stop(): Promise<void> {
    if (this.#stopped) return this.#scan;
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#scan;
  }

  async reconcile(): Promise<void> {
    if (this.#stopped || this.#paused) return;
    if (this.#scan) return this.#scan;
    this.#scan = this.#reconcile().catch((error: unknown) => {
      this.logger.error({ event: 'gateway.ops.alert_scan_failed', err: error }, 'Persistent Alert scan failed');
    }).finally(() => { this.#scan = undefined; });
    return this.#scan;
  }

  #schedule(): void {
    if (this.#stopped || this.#paused || this.#timer || this.#signal?.aborted) return;
    this.#timer = setInterval(() => { void this.reconcile(); }, this.scanIntervalMs);
    this.#timer.unref();
  }

  list(limit = 100, status?: 'open' | 'acknowledged' | 'resolved'): PersistentAlertRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RangeError('Alert page size must be between 1 and 500.');
    const rows = this.store.read((db) => status
      ? db.prepare('SELECT * FROM alerts WHERE status=? ORDER BY CASE severity WHEN \'critical\' THEN 0 ELSE 1 END,last_seen_at DESC,id LIMIT ?').all(status, limit)
      : db.prepare('SELECT * FROM alerts ORDER BY CASE status WHEN \'open\' THEN 0 WHEN \'acknowledged\' THEN 1 ELSE 2 END,CASE severity WHEN \'critical\' THEN 0 ELSE 1 END,last_seen_at DESC,id LIMIT ?').all(limit)) as Row[];
    return rows.map(recordAlert);
  }

  getSummary(): { openCount: number; acknowledgedCount: number; resolvedCount: number; criticalCount: number } {
    const rows = this.store.read((db) => db.prepare('SELECT status,severity,COUNT(*) AS count FROM alerts GROUP BY status,severity').all()) as Row[];
    const summary = { openCount: 0, acknowledgedCount: 0, resolvedCount: 0, criticalCount: 0 };
    for (const row of rows) {
      const count = Number(row.count);
      if (row.status === 'open') summary.openCount += count;
      if (row.status === 'acknowledged') summary.acknowledgedCount += count;
      if (row.status === 'resolved') summary.resolvedCount += count;
      if (row.severity === 'critical' && row.status !== 'resolved') summary.criticalCount += count;
    }
    return summary;
  }

  async acknowledge(id: string, principalId: string): Promise<PersistentAlertRecord> {
    if (!id || !principalId) throw new TypeError('Alert and Principal IDs are required.');
    const command = await this.storageWrites.submitCommand('ops.alert.acknowledge', { id, principalId, now: Date.now() });
    return command.result as PersistentAlertRecord;
  }

  async #reconcile(): Promise<void> {
    if (!this.store.isHealthy) return;
    const storage = observeDataFilesystem(this.dataDir, this.minFreeBytes);
    const storageProbeSucceeded = storage.status !== 'unavailable';
    let storageCondition: AlertCondition | undefined;
    if (storage.status === 'unavailable') {
      this.logger.warn({ event: 'gateway.ops.storage_probe_failed' }, 'Filesystem free space could not be observed');
      storageCondition = { key: 'storage:probe-unavailable', kind: 'low_storage', severity: 'critical',
        title: 'Gateway data filesystem capacity could not be observed', details: { admissionBlocked: true } };
    } else if (storage.status !== 'available') storageCondition = {
      key: 'storage:low-free-space', kind: 'low_storage', severity: storage.freeBytes < criticalFreeBytes ? 'critical' : 'warning',
      title: 'Gateway data filesystem has low free space', details: { freeBytes: storage.freeBytes, warningThresholdBytes: this.minFreeBytes, criticalThresholdBytes: criticalFreeBytes },
    };

    const now = Date.now();
    const includeUnknownUsage = now - this.#lastUsageScanAt >= this.usageScanIntervalMs;
    await this.storageWrites.submitCommand('ops.alert.reconcile', {
      now, storageProbeSucceeded, includeUnknownUsage, ...(storageCondition ? { storageCondition } : {}),
    }, { priority: 'background' });
    if (includeUnknownUsage) this.#lastUsageScanAt = now;
  }

}

const alertConditionSchema = z.strictObject({
  key: z.string().min(1).max(256), kind: z.enum(['manual_review_run','unknown_model_invocation','unknown_usage','low_storage']),
  severity: z.enum(['warning','critical']), title: z.string().min(1).max(512), details: z.record(z.string(), z.unknown()),
});
const acknowledgeAlertSchema = z.strictObject({ id: z.string().min(1), principalId: z.string().min(1), now: z.number().int().nonnegative() });
const reconcileAlertsSchema = z.strictObject({
  now: z.number().int().nonnegative(), storageProbeSucceeded: z.boolean(), includeUnknownUsage: z.boolean(),
  storageCondition: alertConditionSchema.optional(),
});

export function registerAlertStorageCommands(processor: StorageWriteCommandProcessor): void {
  processor.register('ops.alert.acknowledge', (value) => acknowledgeAlertSchema.parse(value), (db, input) => {
    const alert = db.prepare('SELECT * FROM alerts WHERE id=?').get(input.id) as Row | undefined;
    if (!alert) throw new AlertNotFoundError();
    if (alert.status === 'resolved') throw new AlertConflictError('Resolved Alerts cannot be acknowledged.');
    if (alert.status === 'open') {
      db.prepare("UPDATE alerts SET status='acknowledged',acknowledged_by=?,acknowledged_at=?,updated_at=? WHERE id=? AND status='open'")
        .run(input.principalId, input.now, input.now, input.id);
      db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (NULL,NULL,'ops.alert_acknowledged',?,?)")
        .run(json({ alertId: input.id }), input.now);
      db.prepare('INSERT INTO audit_log(principal_id,action,decision,payload,created_at) VALUES (?,?,?,?,?)')
        .run(input.principalId, 'ops.alert.acknowledge', 'allow', json({ alertId: input.id }), input.now);
    }
    return recordAlert(db.prepare('SELECT * FROM alerts WHERE id=?').get(input.id) as Row);
  });
  processor.register('ops.alert.reconcile', (value) => reconcileAlertsSchema.parse(value), (db, input) => {
    const active: AlertCondition[] = [];
    const rows = {
      manualReviews: db.prepare("SELECT id,bot_id AS botId FROM runs WHERE status='manual_review' ORDER BY id").all() as Row[],
      unknownInvocations: db.prepare(`SELECT i.id,i.run_id AS runId,r.bot_id AS botId FROM model_invocations i JOIN runs r ON r.id=i.run_id
        WHERE i.status='unknown' OR i.transport_status='unknown' ORDER BY i.id`).all() as Row[],
    };
    for (const row of rows.manualReviews) active.push({ key:`run:manual-review:${String(row.id)}`, kind:'manual_review_run', severity:'critical',
      title:'Run requires manual recovery review', details:{ runId:String(row.id),botId:String(row.botId) } });
    for (const row of rows.unknownInvocations) active.push({ key:`invocation:unknown:${String(row.id)}`, kind:'unknown_model_invocation', severity:'critical',
      title:'Provider request outcome is unknown', details:{ invocationId:String(row.id),runId:String(row.runId),botId:String(row.botId) } });
    if (input.storageCondition) active.push(input.storageCondition);
    const activeKeys = new Set(active.map((condition) => condition.key));
    const findExisting = db.prepare('SELECT id,status FROM alerts WHERE dedup_key=?');
    const insertAlert = db.prepare(`INSERT INTO alerts(id,dedup_key,kind,severity,status,title,details,first_seen_at,last_seen_at,occurrences,updated_at)
      VALUES (?,?,?,?,'open',?,?,?,?,1,?)`);
    const insertOpenedEvent = db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (NULL,NULL,'ops.alert_opened',?,?)");
    const updateAlert = db.prepare(`UPDATE alerts SET severity=?,title=?,details=?,last_seen_at=?,occurrences=occurrences+?,
      status=CASE WHEN status='resolved' THEN 'open' ELSE status END,
      acknowledged_by=CASE WHEN status='resolved' THEN NULL ELSE acknowledged_by END,
      acknowledged_at=CASE WHEN status='resolved' THEN NULL ELSE acknowledged_at END,
      resolved_at=CASE WHEN status='resolved' THEN NULL ELSE resolved_at END,updated_at=? WHERE id=?`);
    const insertReopenedEvent = db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (NULL,NULL,'ops.alert_reopened',?,?)");
    for (const condition of active.filter((condition) => condition.kind !== 'unknown_usage')) {
      const existing = findExisting.get(condition.key) as { id:string;status:string } | undefined;
      if (!existing) {
        const id=randomUUID();
        insertAlert.run(id,condition.key,condition.kind,condition.severity,condition.title,json(condition.details),input.now,input.now,input.now);
        insertOpenedEvent.run(json({ alertId:id,kind:condition.kind,severity:condition.severity }),input.now);
        continue;
      }
      const reopened=existing.status==='resolved';
      updateAlert.run(condition.severity,condition.title,json(condition.details),input.now,reopened?1:0,input.now,existing.id);
      if (reopened) insertReopenedEvent.run(json({ alertId:existing.id,kind:condition.kind,severity:condition.severity }),input.now);
    }
    if (input.includeUnknownUsage) {
      const usagePredicate = "(u.usage_status='unknown' OR u.cost_status='unknown')";
      const usageJoins = `FROM usage u JOIN model_invocations i ON i.id=u.invocation_id JOIN runs r ON r.id=i.run_id
        WHERE ${usagePredicate}`;
      const reopenedUsage = db.prepare(`SELECT a.id FROM alerts a JOIN usage u ON a.dedup_key='usage:unknown:'||u.invocation_id
        JOIN model_invocations i ON i.id=u.invocation_id JOIN runs r ON r.id=i.run_id
        WHERE a.kind='unknown_usage' AND a.status='resolved' AND ${usagePredicate}`).all() as Row[];
      db.prepare(`UPDATE alerts AS a SET severity='warning',title='Provider usage or cost requires reconciliation',
        details=json_object('invocationId',u.invocation_id,'runId',i.run_id,'botId',r.bot_id),
        last_seen_at=?,occurrences=occurrences+CASE WHEN a.status='resolved' THEN 1 ELSE 0 END,
        status=CASE WHEN a.status='resolved' THEN 'open' ELSE a.status END,
        acknowledged_by=CASE WHEN a.status='resolved' THEN NULL ELSE a.acknowledged_by END,
        acknowledged_at=CASE WHEN a.status='resolved' THEN NULL ELSE a.acknowledged_at END,
        resolved_at=CASE WHEN a.status='resolved' THEN NULL ELSE a.resolved_at END,updated_at=?
        ${usageJoins} AND a.kind='unknown_usage' AND a.dedup_key='usage:unknown:'||u.invocation_id`).run(input.now, input.now);
      const missingUsage = db.prepare(`SELECT u.invocation_id AS invocationId,i.run_id AS runId,r.bot_id AS botId ${usageJoins}
        AND NOT EXISTS (SELECT 1 FROM alerts a WHERE a.dedup_key='usage:unknown:'||u.invocation_id)`).all() as Row[];
      for (const row of missingUsage) {
        const id = randomUUID();
        const details = { invocationId: String(row.invocationId), runId: String(row.runId), botId: String(row.botId) };
        insertAlert.run(id, 'usage:unknown:' + String(row.invocationId), 'unknown_usage', 'warning',
          'Provider usage or cost requires reconciliation', json(details), input.now, input.now, input.now);
        insertOpenedEvent.run(json({ alertId: id, kind: 'unknown_usage', severity: 'warning' }), input.now);
      }
      for (const row of reopenedUsage) {
        insertReopenedEvent.run(json({ alertId: String(row.id), kind: 'unknown_usage', severity: 'warning' }), input.now);
      }
    }
    const activeKeyJson = JSON.stringify([...activeKeys]);
    const storageFilter = input.storageProbeSucceeded ? '' : "AND kind<>'low_storage'";
    const unresolved = db.prepare(`SELECT id,dedup_key,kind FROM alerts WHERE status IN ('open','acknowledged')
      AND kind<>'unknown_usage' ${storageFilter} AND dedup_key NOT IN (SELECT value FROM json_each(?))`).all(activeKeyJson) as Row[];
    const resolveAlert = db.prepare("UPDATE alerts SET status='resolved',resolved_at=?,updated_at=? WHERE id=? AND status IN ('open','acknowledged')");
    const insertResolvedEvent = db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (NULL,NULL,'ops.alert_resolved',?,?)");
    for(const row of unresolved){
      if(row.kind==='low_storage'&&!input.storageProbeSucceeded)continue;
      if(row.kind==='unknown_usage'&&!input.includeUnknownUsage)continue;
      if(activeKeys.has(String(row.dedup_key)))continue;
      resolveAlert.run(input.now,input.now,String(row.id));
      insertResolvedEvent.run(json({ alertId:String(row.id),kind:String(row.kind) }),input.now);
    }
    if (input.includeUnknownUsage) {
      const staleUsage = db.prepare(`SELECT a.id FROM alerts a WHERE a.kind='unknown_usage' AND a.status IN ('open','acknowledged')
        AND NOT EXISTS (SELECT 1 FROM usage u JOIN model_invocations i ON i.id=u.invocation_id JOIN runs r ON r.id=i.run_id
          WHERE u.invocation_id=substr(a.dedup_key,15) AND (u.usage_status='unknown' OR u.cost_status='unknown'))`).all() as Row[];
      for (const row of staleUsage) {
        resolveAlert.run(input.now, input.now, String(row.id));
        insertResolvedEvent.run(json({ alertId: String(row.id), kind: 'unknown_usage' }), input.now);
      }
    }
    const unknownUsageCount = input.includeUnknownUsage
      ? Number(db.prepare("SELECT COUNT(*) AS count FROM usage WHERE usage_status='unknown' OR cost_status='unknown'").get()?.count ?? 0)
      : 0;
    return { reconciled: true, activeCount: active.length + unknownUsageCount };
  });
}

function recordAlert(row: Row): PersistentAlertRecord {
  return {
    id:String(row.id),dedupKey:String(row.dedup_key),kind:String(row.kind) as AlertKind,severity:String(row.severity) as AlertSeverity,
    status:String(row.status) as PersistentAlertRecord['status'],title:String(row.title),details:JSON.parse(String(row.details)) as Record<string,unknown>,
    firstSeenAt:Number(row.first_seen_at),lastSeenAt:Number(row.last_seen_at),occurrences:Number(row.occurrences),
    acknowledgedBy:row.acknowledged_by===null?null:String(row.acknowledged_by),acknowledgedAt:row.acknowledged_at===null?null:Number(row.acknowledged_at),
    resolvedAt:row.resolved_at===null?null:Number(row.resolved_at),
  };
}

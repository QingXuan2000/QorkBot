import { useFeedback } from '../FeedbackProvider';
import { useEffect, useState } from 'react';
import {
  Archive,
  Check,
  CirclePause,
  CirclePlay,
} from 'lucide-react';
import { adminErrorMessage, adminRequest } from '../../lib/admin';
import {
  AdminFeedback,
  SettingsEmpty,
  SettingsLoading,
  type JsonObject,
  formatBytes,
  formatEpoch,
  useAdminAction,
  valueText,
} from './shared';
import { SettingsDisclosure, SettingsSection } from './SettingsSection';

interface AlertRecord {
  id: string;
  kind: string;
  severity: string;
  status: string;
  title: string;
  details: Record<string, unknown>;
  firstSeenAt: number;
  lastSeenAt: number;
  acknowledgedBy: string | null;
}

interface AuditRecord {
  id: string;
  action: string;
  decision: string;
  botId: string | null;
  bucket?: string;
  createdAt: number;
}

function record(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : {};
}

export function SettingsOperations() {
  const { confirm } = useFeedback();
  const feedback = useAdminAction();
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<JsonObject>({});
  const [alerts, setAlerts] = useState<AlertRecord[]>([]);
  const [alertSummary, setAlertSummary] = useState<JsonObject>({});
  const [audit, setAudit] = useState<AuditRecord[]>([]);
  const [backupDestination, setBackupDestination] = useState('');
  const [backupTimeout, setBackupTimeout] = useState('30');
  const [drainTimeout, setDrainTimeout] = useState('30');
  const [lastResult, setLastResult] = useState<unknown>();

  const load = async () => {
    const [nextStatus, nextAlerts, nextAudit] = await Promise.all([
      adminRequest<JsonObject>('GET', '/api/ops/status'),
      adminRequest<{ items: AlertRecord[]; summary: JsonObject }>('GET', '/api/alerts?status=open&limit=50'),
      adminRequest<AuditRecord[]>('GET', '/api/audit'),
    ]);
    setStatus(nextStatus);
    setAlerts(nextAlerts.items);
    setAlertSummary(nextAlerts.summary);
    setAudit(nextAudit);
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    load()
      .catch((error) => {
        if (!cancelled) feedback.reportError(adminErrorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const readiness = record(status.readiness);
  const maintenance = record(status.maintenanceMode);
  const storage = record(status.storage);
  const recovery = record(status.recovery ?? record(status.recovery));
  const capability = record(status.capability);
  const mode = valueText(maintenance.mode, 'unknown');

  return (
    <div className="settings-panel-stack">
      <AdminFeedback state={feedback} />
      {loading ? <SettingsLoading /> : null}

      <SettingsSection
        title="Gateway 状态"
        description={<>观测时间 {formatEpoch(status.observedAt)}</>}
        meta={(
          <span className="settings-status-pill" data-tone={mode === 'ready' ? 'ok' : 'warn'}>
            {mode === 'ready' ? '就绪' : mode === 'paused' ? '已暂停' : mode}
          </span>
        )}
      >
        <div className="settings-metric-grid">
          <div className="settings-metric">
            <span>Liveness</span>
            <strong>{valueText(status.liveness)}</strong>
          </div>
          <div className="settings-metric">
            <span>Readiness</span>
            <strong>{valueText(readiness.state ?? readiness.status ?? readiness.ready)}</strong>
          </div>
          <div className="settings-metric">
            <span>能力状态</span>
            <strong>{valueText(capability.status ?? capability.capabilityStatus)}</strong>
          </div>
          <div className="settings-metric">
            <span>未解决 Runs</span>
            <strong>{valueText(recovery.unresolvedRunCount, '0')}</strong>
          </div>
          <div className="settings-metric">
            <span>数据库 / WAL</span>
            <strong>{formatBytes(storage.databaseBytes)} / {formatBytes(storage.walBytes)}</strong>
          </div>
          <div className="settings-metric">
            <span>可用磁盘</span>
            <strong>{formatBytes(storage.filesystemFreeBytes)}</strong>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection
        title="开放告警"
        description={<>总数 {valueText(alertSummary.openCount, '0')} · 严重 {valueText(alertSummary.criticalCount, '0')}</>}
      >
        {alerts.length ? (
          <div className="settings-resource-list">
            {alerts.map((alert) => (
              <div className="settings-resource-row" key={alert.id}>
                <div>
                  <strong>{alert.title}</strong>
                  <small>{alert.kind} · {alert.severity} · 最近出现 {formatEpoch(alert.lastSeenAt)}</small>
                </div>
                <button
                  className="button button-quiet button-sm"
                  type="button"
                  disabled={feedback.busy}
                  onClick={async () => {
                    void feedback.run('告警已确认。', async () => {
                      await adminRequest('POST', `/api/alerts/${encodeURIComponent(alert.id)}/acknowledge`, {});
                      await load();
                    });
                  }}
                >
                  <Check size={14} />确认
                </button>
              </div>
            ))}
          </div>
        ) : !loading ? <SettingsEmpty>没有开放告警。</SettingsEmpty> : null}
      </SettingsSection>

      <SettingsDisclosure
        title="维护模式"
        description="控制暂停、排空与恢复。"
      >
        <div className="settings-maintenance-actions">
          <button
            className="button button-secondary"
            type="button"
            disabled={feedback.busy || mode === 'paused'}
            onClick={async () => {
              if (!await confirm('暂停整个 Gateway？现有 Run 继续运行，但不会接收新工作。')) return;
              void feedback.run('Gateway 已暂停。', async () => {
                await adminRequest('POST', '/api/ops/pause', {});
                await load();
              });
            }}
          >
            <CirclePause size={16} />暂停
          </button>
          <button
            className="button button-secondary"
            type="button"
            disabled={feedback.busy}
            onClick={async () => {
              const seconds = Number(drainTimeout);
              if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 120) {
                feedback.reportError('排空超时必须是 1–120 秒的整数。');
                return;
              }
              if (!await confirm(`暂停并等待正在运行的 Run 收敛，最多 ${seconds} 秒？`)) return;
              void feedback.run('已执行排空请求。', async () => {
                const result = await adminRequest('POST', '/api/ops/drain', { timeoutMs: seconds * 1000 });
                setLastResult(result);
                await load();
              });
            }}
          >
            <CirclePause size={16} />排空
          </button>
          <button
            className="button button-primary"
            type="button"
            disabled={feedback.busy || mode === 'ready'}
            onClick={async () => {
              void feedback.run('Gateway 已恢复运行。', async () => {
                await adminRequest('POST', '/api/ops/resume', {});
                await load();
              });
            }}
          >
            <CirclePlay size={16} />恢复
          </button>
        </div>
        <div className="form-grid form-grid-two settings-inline-field">
          <label className="field">
            <span className="field-label">排空超时（秒）</span>
            <input type="number" min="1" max="120" value={drainTimeout} onChange={(event) => setDrainTimeout(event.target.value)} />
          </label>
          <p className="field-help">超时后系统保持 paused，由你决定稍后恢复还是继续处理。</p>
        </div>
      </SettingsDisclosure>

      <SettingsDisclosure title="验证备份" description="创建并验证一致性备份。">
        <form
          className="settings-form-grid"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!await confirm('创建备份期间 Gateway 会短暂进入维护流程，确认继续？')) return;
            void feedback.run('备份已创建并通过验证。', async () => {
              if (!backupDestination.trim()) throw new Error('请填写 Gateway 所在 Linux 环境中的备份目标路径。');
              const seconds = Number(backupTimeout);
              if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 120) {
                throw new Error('备份等待超时必须是 1–120 秒的整数。');
              }
              const result = await adminRequest<JsonObject>('POST', '/api/ops/backup', {
                destination: backupDestination.trim(),
                quiesceTimeoutMs: seconds * 1000,
              });
              setLastResult(result);
              await load();
            });
          }}
        >
          <div className="form-grid form-grid-two">
            <label className="field">
              <span className="field-label">目标路径</span>
              <input
                value={backupDestination}
                onChange={(event) => setBackupDestination(event.target.value)}
                placeholder="/var/backups/qorkbot"
                spellCheck={false}
              />
            </label>
            <label className="field">
              <span className="field-label">等待超时（秒）</span>
              <input type="number" min="1" max="120" value={backupTimeout} onChange={(event) => setBackupTimeout(event.target.value)} />
            </label>
          </div>
          <div className="settings-form-actions">
            <span />
            <button className="button button-primary button-sm" type="submit" disabled={feedback.busy}>
              <Archive size={14} />创建验证备份
            </button>
          </div>
        </form>
        {lastResult ? (
          <details className="settings-disclosure">
            <summary>上次维护操作结果</summary>
            <pre className="settings-json-view">{JSON.stringify(lastResult, null, 2)}</pre>
          </details>
        ) : null}
      </SettingsDisclosure>

      

      <SettingsDisclosure
        title="最近审计"
        description="最近 30 条管理操作。"
        meta={<span className="settings-count">{Math.min(audit.length, 30)}</span>}
      >
        {audit.length ? (
          <div className="settings-resource-list">
            {audit.slice(0, 30).map((entry) => (
              <div className="settings-resource-row" key={entry.id}>
                <div>
                  <strong>{entry.action} · {entry.decision}</strong>
                  <small>{formatEpoch(entry.createdAt)}{entry.botId ? ` · Bot ${entry.botId}` : ''}</small>
                </div>
              </div>
            ))}
          </div>
        ) : !loading ? <SettingsEmpty>还没有审计记录。</SettingsEmpty> : null}
      </SettingsDisclosure>
    </div>
  );
}

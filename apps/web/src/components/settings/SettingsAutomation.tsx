import { useFeedback } from '../FeedbackProvider';
import { useEffect, useMemo, useState } from 'react';
import {
  Pause,
  Play,
  Plus,
  Save,
  Trash2,
} from 'lucide-react';
import { adminErrorMessage, adminRequest } from '../../lib/admin';
import {
  AdminFeedback,
  SettingsEmpty,
  SettingsLoading,
  formatEpoch,
  useAdminAction,
  valueText,
} from './shared';
import { SettingsDisclosure, SettingsSection } from './SettingsSection';

interface AdminBot {
  id: string;
  name: string;
}

interface MemoryEntry {
  entryId: string;
  key: string;
  revision: number;
  valueJson: string;
  value?: unknown;
  contentTrust: string;
  status: string;
  createdAt: number;
}

interface Job {
  id: string;
  name: string;
  status: string;
  revision: number;
  botId: string;
  jobType: string;
  intervalMs: number;
  cron?: string | null;
  timezone?: string | null;
  nextRunAt: number | null;
  missedTriggerPolicy: string;
  overlapPolicy: string;
  maxPendingRuns: number;
  triggerPolicy: Record<string, unknown>;
  updatedAt: number;
}

function parseMemoryValue(value: string): unknown {
  if (!value.trim()) throw new Error('记忆值不能为空。');
  try {
    return JSON.parse(value);
  } catch {
    throw new Error('记忆值必须是有效 JSON，例如 "一段文字"、42 或 {"key":"value"}。');
  }
}

function positiveInteger(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${label}必须是正整数。`);
  return parsed;
}

export function SettingsAutomation({ initialBotId }: { initialBotId?: string }) {
  const { confirm } = useFeedback();
  const feedback = useAdminAction();
  const [loading, setLoading] = useState(true);
  const [bots, setBots] = useState<AdminBot[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [globalMemory, setGlobalMemory] = useState<MemoryEntry[]>([]);
  const [botMemory, setBotMemory] = useState<MemoryEntry[]>([]);
  const [memoryBotId, setMemoryBotId] = useState(initialBotId ?? '');
  const [memoryScope, setMemoryScope] = useState<'global' | 'bot'>(initialBotId ? 'bot' : 'global');
  const [editingMemory, setEditingMemory] = useState<MemoryEntry>();
  const [memoryKey, setMemoryKey] = useState('');
  const [memoryValue, setMemoryValue] = useState('""');
  const [memoryTrust, setMemoryTrust] = useState('untrusted');
  const [editingJob, setEditingJob] = useState<Job>();
  const [jobBotId, setJobBotId] = useState(initialBotId ?? '');
  const [jobName, setJobName] = useState('');
  const [jobCron, setJobCron] = useState('0 9 * * *');
  const [jobTimezone, setJobTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const [jobContent, setJobContent] = useState('');
  const [jobMissed, setJobMissed] = useState('skip');
  const [jobOverlap, setJobOverlap] = useState('skip');
  const [jobMaxPending, setJobMaxPending] = useState('1');

  const visibleJobs = useMemo(
    () => jobs.filter((job) => job.jobType !== 'heartbeat'),
    [jobs],
  );
  const visibleMemory = memoryScope === 'global' ? globalMemory : botMemory;

  const loadCore = async () => {
    const [nextBots, nextJobs, nextGlobalMemory] = await Promise.all([
      adminRequest<AdminBot[]>('GET', '/api/bots'),
      adminRequest<Job[]>('GET', '/api/jobs'),
      adminRequest<MemoryEntry[]>('GET', '/api/global/memory'),
    ]);
    setBots(nextBots);
    setJobs(nextJobs);
    setGlobalMemory(nextGlobalMemory);
    setMemoryBotId((current) => (
      nextBots.some((bot) => bot.id === current) ? current : nextBots[0]?.id ?? ''
    ));
    setJobBotId((current) => (
      nextBots.some((bot) => bot.id === current) ? current : nextBots[0]?.id ?? ''
    ));
  };

  const loadBotMemory = async (botId: string) => {
    if (!botId) {
      setBotMemory([]);
      return;
    }
    const entries = await adminRequest<MemoryEntry[]>(
      'GET',
      `/api/bots/${encodeURIComponent(botId)}/memory`,
    );
    setBotMemory(entries);
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    loadCore()
      .catch((error) => {
        if (!cancelled) feedback.reportError(adminErrorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!memoryBotId) {
      setBotMemory([]);
      return;
    }
    let cancelled = false;
    loadBotMemory(memoryBotId).catch((error) => {
      if (!cancelled) feedback.reportError(adminErrorMessage(error));
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memoryBotId]);

  const resetMemoryEditor = () => {
    setEditingMemory(undefined);
    setMemoryKey('');
    setMemoryValue('""');
    setMemoryTrust('untrusted');
  };

  const resetJobEditor = () => {
    setEditingJob(undefined);
    setJobName('');
    setJobContent('');
    setJobCron('0 9 * * *');
    setJobTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    setJobMissed('skip');
    setJobOverlap('skip');
    setJobMaxPending('1');
  };

  const refreshData = async () => {
    await loadCore();
    if (memoryBotId) await loadBotMemory(memoryBotId);
  };

  return (
    <div className="settings-panel-stack">
      <AdminFeedback state={feedback} />
      {loading ? <SettingsLoading /> : null}

      

      <SettingsSection
        title="Cron 定时任务"
        description="定时向 Bot 提交任务。"
        meta={<span className="settings-count">{visibleJobs.length}</span>}
      >
        {visibleJobs.length ? (
          <div className="settings-resource-list">
            {visibleJobs.map((job) => (
              <div className="settings-resource-row" key={job.id}>
                <div>
                  <strong>{job.name}</strong>
                  <small>
                    {job.id} · Bot {job.botId} · {job.cron ? (job.cron + " · " + (job.timezone ?? "UTC")) : ("旧间隔 " + Math.round(job.intervalMs / 1000) + " 秒")} · 下次 {formatEpoch(job.nextRunAt)} · 修订 {job.revision}
                  </small>
                </div>
                <span className="settings-status-pill" data-tone={job.status === 'enabled' ? 'ok' : 'muted'}>
                  {job.status}
                </span>
                <div className="settings-row-actions">
                  <button
                    className="settings-icon-action"
                    type="button"
                    aria-label={`编辑任务 ${job.name}`}
                    onClick={async () => {
                      setEditingJob(job);
                      setJobBotId(job.botId);
                      setJobName(job.name);
                      setJobCron(job.cron ?? '0 9 * * *');
                      setJobTimezone(job.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'));
                      setJobContent(valueText(job.triggerPolicy.content, ''));
                      setJobMissed(job.missedTriggerPolicy);
                      setJobOverlap(job.overlapPolicy);
                      setJobMaxPending(String(job.maxPendingRuns));
                    }}
                  >
                    <Save size={14} />
                  </button>
                  <button
                    className="settings-icon-action"
                    type="button"
                    aria-label={`${job.status === 'enabled' ? '暂停' : '恢复'}任务 ${job.name}`}
                    disabled={feedback.busy}
                    onClick={async () => {
                      const action = job.status === 'enabled' ? 'pause' : 'resume';
                      void feedback.run(action === 'pause' ? '任务已暂停。' : '任务已恢复。', async () => {
                        await adminRequest(
                          'POST',
                          `/api/jobs/${encodeURIComponent(job.id)}/${action}`,
                          { expectedRevision: job.revision },
                        );
                        await refreshData();
                      });
                    }}
                  >
                    {job.status === 'enabled' ? <Pause size={14} /> : <Play size={14} />}
                  </button>
                  <button
                    className="settings-icon-action"
                    type="button"
                    aria-label={`立即运行任务 ${job.name}`}
                    disabled={feedback.busy || job.status !== 'enabled'}
                    onClick={async () => {
                      void feedback.run('任务已手动触发。', async () => {
                        await adminRequest('POST', `/api/jobs/${encodeURIComponent(job.id)}/run`, {
                          expectedRevision: job.revision,
                          idempotencyKey: `web-settings-${crypto.randomUUID()}`,
                        });
                        await refreshData();
                      });
                    }}
                  >
                    <Play size={14} />
                  </button>
                  <button
                    className="settings-icon-action danger-text"
                    type="button"
                    aria-label={`删除任务 ${job.name}`}
                    disabled={feedback.busy}
                    onClick={async () => {
                      if (!await confirm(`删除任务“${job.name}”？`)) return;
                      void feedback.run('任务已删除。', async () => {
                        await adminRequest(
                          'POST',
                          `/api/jobs/${encodeURIComponent(job.id)}/delete`,
                          { expectedRevision: job.revision },
                        );
                        resetJobEditor();
                        await refreshData();
                      });
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : !loading ? <SettingsEmpty>还没有定时任务。</SettingsEmpty> : null}

        <details className="settings-disclosure" open={Boolean(editingJob) || undefined}>
          <summary>{editingJob ? `编辑任务：${editingJob.name}` : <><Plus size={14} />新增 Cron 任务</>}</summary>
          <form
            className="settings-form-grid"
            onSubmit={async (event) => {
              event.preventDefault();
              void feedback.run(editingJob ? '任务已更新。' : '任务已创建。', async () => {
                if (!jobBotId) throw new Error('请选择 Bot。');
                if (!jobName.trim() || !jobContent.trim()) throw new Error('任务名称和指令不能为空。');
                if (!jobCron.trim() || !jobTimezone.trim()) throw new Error('请填写 Cron 表达式和时区。');
                const maxPendingRuns = positiveInteger(jobMaxPending, '最大待处理数');
                if (editingJob) {
                  await adminRequest('PATCH', `/api/jobs/${encodeURIComponent(editingJob.id)}`, {
                    expectedRevision: editingJob.revision,
                    update: {
                      name: jobName.trim(),
                      cron: jobCron.trim(), timezone: jobTimezone.trim(),
                      content: jobContent,
                      missedTriggerPolicy: jobMissed,
                      overlapPolicy: jobOverlap,
                      maxPendingRuns,
                    },
                  });
                } else {
                  await adminRequest('POST', `/api/bots/${encodeURIComponent(jobBotId)}/jobs`, {
                    name: jobName.trim(),
                    cron: jobCron.trim(), timezone: jobTimezone.trim(),
                    content: jobContent,
                    missedTriggerPolicy: jobMissed,
                    overlapPolicy: jobOverlap,
                    maxPendingRuns,
                  });
                }
                resetJobEditor();
                await refreshData();
              });
            }}
          >
            <div className="form-grid form-grid-two">
              <label className="field">
                <span className="field-label">Bot</span>
                <select value={jobBotId} onChange={(event) => setJobBotId(event.target.value)} disabled={Boolean(editingJob)}>
                  <option value="">请选择 Bot</option>
                  {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name} ({bot.id})</option>)}
                </select>
              </label>
              <label className="field">
                <span className="field-label">名称</span>
                <input value={jobName} onChange={(event) => setJobName(event.target.value)} placeholder="每日汇总" />
              </label>
            </div>
            <label className="field">
              <span className="field-label">任务指令</span>
              <textarea rows={5} value={jobContent} onChange={(event) => setJobContent(event.target.value)} placeholder="总结当前任务并记录需要继续处理的事项。" />
            </label>
            {editingJob && !editingJob.cron ? <p className="settings-hint">此任务使用旧间隔；保存后将改用下面的 Cron 时间表。</p> : null}
            <div className="settings-number-grid">
              <label className="field">
                <span className="field-label">Cron 表达式</span>
                <input value={jobCron} onChange={(event) => setJobCron(event.target.value)} placeholder="0 9 * * *" />
                <small>分 时 日 月 星期，例如 0 9 * * * 表示每天 9 点。</small>
              </label>
              <label className="field">
                <span className="field-label">时区</span>
                <input value={jobTimezone} onChange={(event) => setJobTimezone(event.target.value)} placeholder="Asia/Shanghai" />
              </label>
              <label className="field">
                <span className="field-label">最大待处理数</span>
                <input type="number" min="1" value={jobMaxPending} onChange={(event) => setJobMaxPending(event.target.value)} />
              </label>
              <label className="field">
                <span className="field-label">错过触发</span>
                <select value={jobMissed} onChange={(event) => setJobMissed(event.target.value)}>
                  <option value="skip">跳过</option>
                  <option value="coalesce">合并</option>
                </select>
              </label>
              <label className="field">
                <span className="field-label">运行重叠</span>
                <select value={jobOverlap} onChange={(event) => setJobOverlap(event.target.value)}>
                  <option value="skip">跳过</option>
                  <option value="coalesce">合并</option>
                </select>
              </label>
            </div>
            <div className="settings-form-actions">
              {editingJob ? (
                <button className="button button-quiet button-sm" type="button" onClick={resetJobEditor}>取消编辑</button>
              ) : <span />}
              <button className="button button-primary button-sm" type="submit" disabled={feedback.busy}>
                {editingJob ? <Save size={14} /> : <Plus size={14} />}
                {editingJob ? '保存任务' : '创建任务'}
              </button>
            </div>
          </form>
        </details>
      </SettingsSection>
      <SettingsDisclosure
        title="记忆管理"
        description="按全局或 Bot 保存 JSON 记忆。"
        meta={<span className="settings-count">{visibleMemory.length}</span>}
      >

        <div className="settings-segmented" role="group" aria-label="记忆范围">
          <button
            type="button"
            className={memoryScope === 'global' ? 'is-active' : ''}
            aria-pressed={memoryScope === 'global'}
            onClick={async () => { setMemoryScope('global'); resetMemoryEditor(); }}
          >
            全局记忆
          </button>
          <button
            type="button"
            className={memoryScope === 'bot' ? 'is-active' : ''}
            aria-pressed={memoryScope === 'bot'}
            onClick={async () => { setMemoryScope('bot'); resetMemoryEditor(); }}
          >
            Bot 记忆
          </button>
        </div>

        {memoryScope === 'bot' ? (
          <label className="field settings-memory-bot-field">
            <span className="field-label">Bot</span>
            <select value={memoryBotId} onChange={(event) => { setMemoryBotId(event.target.value); resetMemoryEditor(); }}>
              {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name} ({bot.id})</option>)}
            </select>
          </label>
        ) : null}

        {visibleMemory.length ? (
          <div className="settings-resource-list">
            {visibleMemory.map((entry) => (
              <div className="settings-resource-row" key={`${entry.entryId}-${entry.revision}`}>
                <div>
                  <strong>{entry.key} <small>v{entry.revision} · {entry.contentTrust}</small></strong>
                  <small><code>{entry.valueJson}</code></small>
                </div>
                <span className="settings-status-pill" data-tone="ok">生效</span>
                <div className="settings-row-actions">
                  <button
                    className="settings-icon-action"
                    type="button"
                    aria-label={`编辑记忆 ${entry.key}`}
                    onClick={async () => {
                      setEditingMemory(entry);
                      setMemoryKey(entry.key);
                      setMemoryValue(entry.valueJson);
                      setMemoryTrust(entry.contentTrust);
                    }}
                  >
                    <Save size={14} />
                  </button>
                  <button
                    className="settings-icon-action danger-text"
                    type="button"
                    aria-label={`删除记忆 ${entry.key}`}
                    disabled={feedback.busy}
                    onClick={async () => {
                      if (!await confirm(`删除记忆“${entry.key}”？`)) return;
                      void feedback.run('记忆已删除。', async () => {
                        const path = memoryScope === 'global'
                          ? `/api/global/memory/${encodeURIComponent(entry.entryId)}`
                          : `/api/bots/${encodeURIComponent(memoryBotId)}/memory/${encodeURIComponent(entry.entryId)}`;
                        await adminRequest('DELETE', path, { expectedRevision: entry.revision });
                        resetMemoryEditor();
                        await refreshData();
                      });
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : <SettingsEmpty>这个范围还没有记忆条目。</SettingsEmpty>}

        {(memoryScope === 'global' || memoryBotId) ? (
          <details className="settings-disclosure" open={Boolean(editingMemory) || undefined}>
            <summary>{editingMemory ? `编辑记忆：${editingMemory.key}` : <><Plus size={14} />新增记忆</>}</summary>
            <form
              className="settings-form-grid"
              onSubmit={async (event) => {
                event.preventDefault();
                void feedback.run(editingMemory ? '记忆修订已保存。' : '记忆已创建。', async () => {
                  const value = parseMemoryValue(memoryValue);
                  if (editingMemory) {
                    const path = memoryScope === 'global'
                      ? `/api/global/memory/${encodeURIComponent(editingMemory.entryId)}`
                      : `/api/bots/${encodeURIComponent(memoryBotId)}/memory/${encodeURIComponent(editingMemory.entryId)}`;
                    await adminRequest('PATCH', path, {
                      expectedRevision: editingMemory.revision,
                      value,
                      contentTrust: memoryTrust,
                    });
                  } else {
                    if (!memoryKey.trim()) throw new Error('记忆键不能为空。');
                    const path = memoryScope === 'global'
                      ? '/api/global/memory'
                      : `/api/bots/${encodeURIComponent(memoryBotId)}/memory`;
                    await adminRequest('POST', path, {
                      key: memoryKey.trim(),
                      value,
                      contentTrust: memoryTrust,
                    });
                  }
                  resetMemoryEditor();
                  await refreshData();
                });
              }}
            >
              <div className="form-grid form-grid-two">
                <label className="field">
                  <span className="field-label">键</span>
                  <input
                    value={memoryKey}
                    onChange={(event) => setMemoryKey(event.target.value)}
                    disabled={Boolean(editingMemory)}
                    placeholder="偏好设置"
                  />
                </label>
                <label className="field">
                  <span className="field-label">内容信任级别</span>
                  <select value={memoryTrust} onChange={(event) => setMemoryTrust(event.target.value)}>
                    <option value="trusted">trusted</option>
                    <option value="untrusted">untrusted</option>
                    <option value="mixed">mixed</option>
                    <option value="unknown">unknown</option>
                  </select>
                </label>
              </div>
              <label className="field">
                <span className="field-label">JSON 值</span>
                <textarea
                  className="settings-code-input"
                  rows={5}
                  value={memoryValue}
                  onChange={(event) => setMemoryValue(event.target.value)}
                  spellCheck={false}
                />
                <span className="field-help">字符串需要引号，例如 <code>"中文回答"</code>。</span>
              </label>
              <div className="settings-form-actions">
                {editingMemory ? (
                  <button className="button button-quiet button-sm" type="button" onClick={resetMemoryEditor}>取消编辑</button>
                ) : <span />}
                <button className="button button-primary button-sm" type="submit" disabled={feedback.busy}>
                  {editingMemory ? <Save size={14} /> : <Plus size={14} />}
                  {editingMemory ? '保存修订' : '创建记忆'}
                </button>
              </div>
            </form>
          </details>
        ) : null}
      </SettingsDisclosure>
    </div>
  );
}

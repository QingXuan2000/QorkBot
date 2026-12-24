import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Clock3,
  Coins,
  Database,
  Sigma,
} from 'lucide-react';
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { adminErrorMessage, adminRequest } from '../../lib/admin';
import {
  aggregateUsageSummary,
  formatCostMicros,
  formatDurationBetween,
  numericValue,
  type UsageAttempt,
  type UsageResponse,
} from '../../lib/usage-statistics';
import { formatTokenCount } from '../../lib/format';
import { AdminFeedback, SettingsEmpty, SettingsLoading } from './shared';
import { SettingsSection } from './SettingsSection';
import '../../styles/usage.css';
import { Spotlight } from '../Spotlight';

interface BotOption {
  id: string;
  name: string;
}

interface LogicalModelOption {
  id: string;
  displayName: string;
}

interface ChannelOption {
  id: string;
  name: string;
}

type TimeRange = '24h' | '7d' | '30d' | 'all';

const rangeLabels: Array<{ value: TimeRange; label: string }> = [
  { value: '24h', label: '最近 24 小时' },
  { value: '7d', label: '最近 7 天' },
  { value: '30d', label: '最近 30 天' },
  { value: 'all', label: '全部时间' },
];

const usageLabels: Record<string, string> = {
  known: '完整',
  tokens_only: '仅 Token',
  unknown: '未知',
  estimated: '预估',
  reconciled: '已对账',
};

const detailLabels: Record<string, string> = {
  invocationId: 'Invocation ID',
  runId: 'Run ID',
  botId: 'Bot ID',
  botName: 'Bot',
  ordinal: '调用序号',
  protocol: '协议',
  upstreamModelId: '上游模型',
  invocationStatus: '调用状态',
  transportStatus: '传输状态',
  requestDigest: '请求摘要',
  createdAt: '创建时间',
  dispatchedAt: '派发时间',
  settledAt: '结算时间',
  channelId: '渠道 ID',
  channelName: '渠道',
  channelRevision: '渠道修订',
  channelModelId: '渠道模型 ID',
  logicalModelId: '逻辑模型 ID',
  logicalModelName: '逻辑模型',
  channelProtocol: '渠道协议',
  attemptPricingRevision: '定价修订',
  attemptId: 'Attempt ID',
  attemptNumber: '尝试序号',
  startedAt: '开始时间',
  reservedMicros: '预留金额（micros）',
  inputTokens: '输入 Token',
  outputTokens: '输出 Token',
  totalTokens: '总 Token',
  cachedInputTokens: '缓存读取 Token',
  cacheWriteTokens: '缓存写入 Token',
  reasoningTokens: '推理 Token',
  usageStatus: '用量状态',
  usageSource: '用量来源',
  usageCompleteness: '用量完整度',
  costMicros: '费用（micros）',
  currency: '币种',
  costStatus: '费用状态',
  pricingRevision: '定价修订',
  reconciliationRevision: '对账修订',
  reconciledBy: '对账人',
  reconciledAt: '对账时间',
  reconciliationEvidenceRef: '对账凭据',
  reconciliationReason: '对账原因',
  upstreamRequestId: '上游请求 ID',
  status: '状态',
};

function rangeFrom(range: TimeRange, now = Date.now()): number | undefined {
  if (range === 'all') return undefined;
  const duration = range === '24h' ? 86_400_000 : range === '7d' ? 7 * 86_400_000 : 30 * 86_400_000;
  return now - duration;
}

function dateTime(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

function detailValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function detailEntries(value: object): Array<[string, unknown]> {
  return Object.entries(value).filter(([key]) => key !== 'attempts');
}

function detailLabel(key: string): string {
  if (detailLabels[key]) return detailLabels[key];
  return key.replace(/([A-Z])/g, ' $1').replace(/^./, (letter) => letter.toUpperCase());
}

function isTimeField(key: string): boolean {
  return key.endsWith('At');
}

function statusTone(status: string | null | undefined): 'ok' | 'warn' | 'muted' | 'brand' {
  if (!status) return 'muted';
  if (['completed', 'succeeded', 'known', 'reconciled'].includes(status)) return 'ok';
  if (['failed', 'unknown', 'tokens_only'].includes(status)) return 'warn';
  if (['invoking', 'dispatched', 'prepared'].includes(status)) return 'brand';
  return 'muted';
}

function chartNumber(value: unknown): string {
  return Number.isFinite(Number(value)) ? formatTokenCount(Number(value)) : '—';
}

function DetailGrid({ value }: { value: object }) {
  return (
    <dl className="settings-usage-detail-grid">
      {detailEntries(value).map(([key, fieldValue]) => (
        <div key={key}>
          <dt>{detailLabel(key)}</dt>
          <dd className={key.toLowerCase().includes('id') || key.includes('digest') ? 'is-code' : undefined}>
            {isTimeField(key) ? dateTime(fieldValue) : detailValue(fieldValue)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function AttemptDetails({ attempt }: { attempt: UsageAttempt }) {
  const start = attempt.startedAt ?? attempt.createdAt;
  return (
    <article className="settings-usage-attempt">
      <div className="settings-usage-attempt-heading">
        <strong>Attempt #{attempt.attemptNumber}</strong>
        <span>{attempt.channelName ?? attempt.channelId} · {attempt.upstreamModelId}</span>
        <span className="settings-status-pill" data-tone={statusTone(attempt.status)}>
          {attempt.status}
        </span>
        <span>{formatDurationBetween(start, attempt.settledAt)}</span>
      </div>
      <DetailGrid value={attempt} />
    </article>
  );
}

export function SettingsUsage() {
  const [data, setData] = useState<UsageResponse>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [bots, setBots] = useState<BotOption[]>([]);
  const [logicalModels, setLogicalModels] = useState<LogicalModelOption[]>([]);
  const [channels, setChannels] = useState<ChannelOption[]>([]);
  const [range, setRange] = useState<TimeRange>('7d');
  const [botId, setBotId] = useState('');
  const [logicalModelId, setLogicalModelId] = useState('');
  const [channelId, setChannelId] = useState('');
  const [usageStatus, setUsageStatus] = useState('');
  const [costStatus, setCostStatus] = useState('');
  const [limit, setLimit] = useState(25);
  const [offset, setOffset] = useState(0);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      adminRequest<BotOption[]>('GET', '/api/bots'),
      adminRequest<LogicalModelOption[]>('GET', '/api/model-gateway/logical-models'),
      adminRequest<ChannelOption[]>('GET', '/api/model-gateway/channels'),
    ]).then(([nextBots, nextModels, nextChannels]) => {
      if (cancelled) return;
      setBots(nextBots);
      setLogicalModels(nextModels);
      setChannels(nextChannels);
    }).catch((caught: unknown) => {
      if (!cancelled) setError(adminErrorMessage(caught));
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const query = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
    });
    const from = rangeFrom(range);
    if (from !== undefined) query.set('from', String(from));
    if (from !== undefined) query.set('to', String(Date.now()));
    if (botId) query.set('botId', botId);
    if (logicalModelId) query.set('logicalModelId', logicalModelId);
    if (channelId) query.set('channelId', channelId);
    if (usageStatus) query.set('usageStatus', usageStatus);
    if (costStatus) query.set('costStatus', costStatus);
    setLoading(true);
    setError(undefined);
    void adminRequest<UsageResponse>('GET', `/api/model-gateway/usage?${query.toString()}`)
      .then((next) => {
        if (!cancelled) setData(next);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(adminErrorMessage(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [range, botId, logicalModelId, channelId, usageStatus, costStatus, limit, offset]);

  const totals = useMemo(() => aggregateUsageSummary(data?.summary ?? []), [data?.summary]);
  const dailyRows = useMemo(() => {
    const rows = new Map<string, {
      day: string;
      invocationCount: number;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      costs: Record<string, number>;
    }>();
    for (const row of data?.series ?? []) {
      const current = rows.get(row.day) ?? {
        day: row.day,
        invocationCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costs: {},
      };
      current.invocationCount += numericValue(row.invocationCount);
      current.inputTokens += numericValue(row.inputTokens);
      current.outputTokens += numericValue(row.outputTokens);
      current.totalTokens += numericValue(row.totalTokens);
      if (row.currency && row.costMicros !== null) {
        current.costs[row.currency] = (current.costs[row.currency] ?? 0) + numericValue(row.costMicros) / 1_000_000;
      }
      rows.set(row.day, current);
    }
    return [...rows.values()].sort((left, right) => left.day.localeCompare(right.day));
  }, [data?.series]);
  const currencies = useMemo(
    () => [...new Set(dailyRows.flatMap((row) => Object.keys(row.costs)))].sort(),
    [dailyRows],
  );
  const costRows = useMemo(
    () => dailyRows.map((row) => ({ day: row.day, ...row.costs })),
    [dailyRows],
  );
  const costText = totals.costs.length
    ? totals.costs.map((cost) => formatCostMicros(cost.costMicros, cost.currency)).join(' · ')
    : '—';
  const page = Math.floor(offset / limit) + 1;
  const pageCount = Math.max(1, Math.ceil((data?.total ?? 0) / limit));

  const updateFilter = (update: () => void) => {
    update();
    setOffset(0);
  };

  const toggleExpanded = (invocationId: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(invocationId)) next.delete(invocationId);
      else next.add(invocationId);
      return next;
    });
  };

  return (
    <div className="settings-panel-stack usage-page">
      {error ? <AdminFeedback state={{ busy: false, error }} /> : null}

      <SettingsSection
        title="筛选"
        actions={(
          <button
            className="button button-quiet button-sm"
            type="button"
            onClick={() => updateFilter(() => {
              setRange('7d');
              setBotId('');
              setLogicalModelId('');
              setChannelId('');
              setUsageStatus('');
              setCostStatus('');
            })}
          >
            清空筛选
          </button>
        )}
      >
        <div className="settings-usage-filters">
          <label className="field">
            <span className="field-label">时间范围</span>
            <select value={range} onChange={(event) => updateFilter(() => setRange(event.target.value as TimeRange))}>
              {rangeLabels.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">Bot</span>
            <select value={botId} onChange={(event) => updateFilter(() => setBotId(event.target.value))}>
              <option value="">全部 Bot</option>
              {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">逻辑模型</span>
            <select value={logicalModelId} onChange={(event) => updateFilter(() => setLogicalModelId(event.target.value))}>
              <option value="">全部模型</option>
              {logicalModels.map((model) => <option key={model.id} value={model.id}>{model.displayName}</option>)}
            </select>
          </label>
        </div>
        <details className="usage-extra-filters" open={Boolean(channelId || usageStatus || costStatus) || undefined}>
          <summary>更多筛选 <ChevronDown size={14} /></summary>
          <div className="settings-usage-filters">
          <label className="field">
            <span className="field-label">渠道</span>
            <select value={channelId} onChange={(event) => updateFilter(() => setChannelId(event.target.value))}>
              <option value="">全部渠道</option>
              {channels.map((channel) => <option key={channel.id} value={channel.id}>{channel.name}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">用量状态</span>
            <select value={usageStatus} onChange={(event) => updateFilter(() => setUsageStatus(event.target.value))}>
              <option value="">全部状态</option>
              <option value="known">完整</option>
              <option value="tokens_only">仅 Token</option>
              <option value="unknown">未知</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">费用状态</span>
            <select value={costStatus} onChange={(event) => updateFilter(() => setCostStatus(event.target.value))}>
              <option value="">全部状态</option>
              <option value="estimated">预估</option>
              <option value="reconciled">已对账</option>
              <option value="unknown">未知</option>
            </select>
          </label>
          </div>
        </details>
      </SettingsSection>

      <div className="settings-usage-metrics">
        <div className="settings-metric spotlight-surface">
          <Spotlight />
          <span><Activity size={13} />请求次数</span>
          <strong>{formatTokenCount(totals.invocationCount)}</strong>
          <small>{data?.total ?? 0} 条匹配记录</small>
        </div>
        <div className="settings-metric spotlight-surface">
          <Spotlight />
          <span><Sigma size={13} />Token 用量</span>
          <strong>{formatTokenCount(totals.totalTokens)}</strong>
          <small>输入 {formatTokenCount(totals.inputTokens)} · 输出 {formatTokenCount(totals.outputTokens)}</small>
        </div>
        <div className="settings-metric spotlight-surface">
          <Spotlight />
          <span><Database size={13} />缓存与推理</span>
          <strong>{formatTokenCount(totals.cachedInputTokens + totals.cacheWriteTokens)}</strong>
          <small>缓存写入 {formatTokenCount(totals.cacheWriteTokens)} · 推理 {formatTokenCount(totals.reasoningTokens)}</small>
        </div>
        <div className="settings-metric spotlight-surface">
          <Spotlight />
          <span><Coins size={13} />记录费用</span>
          <strong className="settings-usage-cost">{costText}</strong>
          <small>按币种汇总，预估与对账明细分别记录</small>
        </div>
      </div>

      {(data?.summary.length ?? 0) > 0 ? (
        <div className="settings-usage-breakdowns">
          {data?.summary.map((row) => (
            <span
              className="settings-usage-breakdown"
              key={`${row.usageStatus}-${row.costStatus}-${row.currency ?? 'none'}`}
            >
              <i data-tone={statusTone(row.usageStatus)} />
              {usageLabels[row.usageStatus] ?? row.usageStatus} / {usageLabels[row.costStatus] ?? row.costStatus} / {row.currency ?? '无币种'} · {row.invocationCount} 次
            </span>
          ))}
        </div>
      ) : null}

      <div className="settings-usage-chart-grid">
        <SettingsSection title="请求与 Token 趋势" description="Token 柱形与请求数折线。">
          {dailyRows.length ? (
            <div className="settings-usage-chart">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={dailyRows} margin={{ top: 8, right: 0, bottom: 0, left: -12 }}>
                  <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="day" tick={{ fill: 'var(--muted-foreground)', fontSize: 9 }} tickLine={false} axisLine={false} />
                  <YAxis yAxisId="tokens" tick={{ fill: 'var(--muted-foreground)', fontSize: 9 }} tickLine={false} axisLine={false} tickFormatter={chartNumber} />
                  <YAxis yAxisId="requests" orientation="right" allowDecimals={false} tick={{ fill: 'var(--muted-foreground)', fontSize: 9 }} tickLine={false} axisLine={false} />
                  <Tooltip
                    contentStyle={{ background: 'var(--elevated)', border: '1px solid var(--border)', borderRadius: 'var(--radius-md)', fontSize: 11 }}
                    labelStyle={{ color: 'var(--foreground-strong)' }}
                    formatter={(value: unknown) => chartNumber(value)}
                  />
                  <Legend wrapperStyle={{ fontSize: 10 }} />
                  <Area yAxisId="tokens" type="monotone" stackId="tokens" dataKey="inputTokens" name="输入 Token" stroke="var(--chart-1)" fill="var(--chart-1)" fillOpacity={0.22} strokeWidth={2} />
                  <Area yAxisId="tokens" type="monotone" stackId="tokens" dataKey="outputTokens" name="输出 Token" stroke="var(--chart-2)" fill="var(--chart-2)" fillOpacity={0.22} strokeWidth={2} />
                  <Line yAxisId="requests" type="monotone" dataKey="invocationCount" name="请求数" stroke="var(--chart-3)" strokeWidth={2} dot={false} />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          ) : <SettingsEmpty>当前筛选范围内没有趋势数据。</SettingsEmpty>}
        </SettingsSection>

        <SettingsSection title="每日费用" description="按币种分开展示，不做汇率换算。">
          {currencies.length ? (
            <div className="settings-usage-chart">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={costRows} margin={{ top: 8, right: 0, bottom: 0, left: -12 }}>
                  <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="day" tick={{ fill: 'var(--muted-foreground)', fontSize: 9 }} tickLine={false} axisLine={false} />
                  <YAxis tick={{ fill: 'var(--muted-foreground)', fontSize: 9 }} tickLine={false} axisLine={false} />
                  <Tooltip
                    contentStyle={{ background: 'var(--elevated)', border: '1px solid var(--border)', borderRadius: 'var(--radius-md)', fontSize: 11 }}
                    labelStyle={{ color: 'var(--foreground-strong)' }}
                  />
                  <Legend wrapperStyle={{ fontSize: 10 }} />
                  {currencies.map((currency, index) => (
                    <Line
                      key={currency}
                      type="monotone"
                      dataKey={currency}
                      name={currency}
                      stroke={`var(--chart-${(index % 5) + 1})`}
                      strokeWidth={2}
                      dot={false}
                      connectNulls
                    />
                  ))}
                </LineChart>
              </ResponsiveContainer>
            </div>
          ) : <SettingsEmpty>当前筛选范围内没有费用数据。</SettingsEmpty>}
        </SettingsSection>
      </div>

      <SettingsSection
        title="请求明细"
        description="展开请求查看 Attempt、计时、Token 与费用。"
        meta={<span className="settings-count">{data?.total ?? 0}</span>}
      >
        {loading && !data ? <SettingsLoading /> : null}
        {data?.items.length ? (
          <div className="usage-request-list">
            {data.items.map((item) => {
              const open = expanded.has(item.invocationId);
              const start = item.dispatchedAt ?? item.createdAt;
              return (
                <article className="usage-request" key={item.invocationId}>
                  <button type="button" className="usage-request-summary" aria-expanded={open}
                    onClick={() => toggleExpanded(item.invocationId)}>
                    <span className="usage-request-main">
                      <strong>{item.logicalModelName ?? item.logicalModelId ?? '—'}</strong>
                      <small>{item.botName ?? item.botId} · {item.channelName ?? item.channelId ?? '—'} · {dateTime(item.createdAt)}</small>
                    </span>
                    <span className="usage-request-numbers">
                      <strong>{formatTokenCount(item.totalTokens)} <small>Token</small></strong>
                      <small><Clock3 size={12} /> {formatDurationBetween(start, item.settledAt)}</small>
                    </span>
                    <span className="settings-status-pill" data-tone={statusTone(item.invocationStatus)}>{item.invocationStatus}</span>
                    {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                  </button>
                  {open ? <div className="settings-usage-detail">
                    <div className="settings-usage-detail-heading">
                      <div><h4>调用详情</h4><p>{item.invocationId}</p></div>
                      <span>{item.protocol} · #{item.ordinal}</span>
                    </div>
                    <p className="field-help">费用 {formatCostMicros(item.costMicros, item.currency)} · 输入 {formatTokenCount(item.inputTokens)} · 输出 {formatTokenCount(item.outputTokens)}</p>
                    <DetailGrid value={item} />
                    <div className="settings-usage-attempts">
                      <h4>请求尝试</h4>
                      {item.attempts.length
                        ? item.attempts.map((attempt) => <AttemptDetails key={attempt.attemptId} attempt={attempt} />)
                        : <SettingsEmpty>没有请求尝试记录。</SettingsEmpty>}
                    </div>
                    <details className="settings-usage-raw">
                      <summary>原始 JSON</summary>
                      <pre className="settings-json-view">{JSON.stringify(item, null, 2)}</pre>
                    </details>
                  </div> : null}
                </article>
              );
            })}
          </div>
        ) : !loading ? <SettingsEmpty>当前筛选范围内没有请求记录。</SettingsEmpty> : null}
        <div className="settings-usage-pagination">
          <label className="field settings-usage-page-size">
            <span className="field-label">每页</span>
            <select value={limit} onChange={(event) => updateFilter(() => setLimit(Number(event.target.value)))}>
              <option value="25">25</option>
              <option value="50">50</option>
              <option value="100">100</option>
            </select>
          </label>
          <span>第 {page} / {pageCount} 页</span>
          <div className="settings-inline-actions">
            <button
              className="button button-quiet button-sm"
              type="button"
              disabled={loading || offset === 0}
              onClick={() => setOffset(Math.max(0, offset - limit))}
            >
              上一页
            </button>
            <button
              className="button button-quiet button-sm"
              type="button"
              disabled={loading || offset + limit >= (data?.total ?? 0)}
              onClick={() => setOffset(offset + limit)}
            >
              下一页
            </button>
          </div>
        </div>
      </SettingsSection>
    </div>
  );
}

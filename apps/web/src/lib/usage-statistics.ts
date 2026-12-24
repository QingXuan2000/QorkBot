export interface UsageSummaryRow {
  usageStatus: string;
  costStatus: string;
  currency: string | null;
  invocationCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  costMicros: number | null;
}

export interface UsageSeriesRow extends UsageSummaryRow {
  day: string;
}

export interface UsageAttempt {
  attemptId: string;
  attemptNumber: number;
  channelId: string;
  channelName?: string | null;
  channelRevision: number;
  channelModelId: string;
  logicalModelId?: string | null;
  logicalModelName?: string | null;
  channelProtocol?: string | null;
  upstreamModelId: string;
  status: string;
  transportStatus: string;
  upstreamRequestId: string | null;
  requestDigest: string;
  createdAt: number | null;
  startedAt: number | null;
  settledAt: number | null;
  reservedMicros: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  usageStatus: string | null;
  costMicros: number | null;
  currency: string | null;
  costStatus: string | null;
  pricingRevision: number | null;
  usageSource: string | null;
  usageCompleteness: string | null;
}

export interface UsageItem {
  invocationId: string;
  runId: string;
  botId: string;
  botName?: string | null;
  ordinal: number;
  protocol: string;
  upstreamModelId: string;
  invocationStatus: string;
  transportStatus: string;
  requestDigest: string;
  createdAt: number;
  dispatchedAt: number | null;
  settledAt: number | null;
  channelId: string | null;
  channelName?: string | null;
  channelRevision: number | null;
  channelModelId: string | null;
  logicalModelId: string | null;
  logicalModelName?: string | null;
  channelProtocol?: string | null;
  attemptPricingRevision: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  usageStatus: string;
  usageSource: string | null;
  usageCompleteness: string | null;
  costMicros: number | null;
  currency: string | null;
  costStatus: string;
  pricingRevision: number | null;
  reconciliationRevision: number | null;
  reconciledBy: string | null;
  reconciledAt: number | null;
  reconciliationEvidenceRef: string | null;
  reconciliationReason: string | null;
  attempts: UsageAttempt[];
}

export interface UsageResponse {
  items: UsageItem[];
  summary: UsageSummaryRow[];
  series: UsageSeriesRow[];
  total: number;
  limit: number;
  offset: number;
}

export interface UsageTotals {
  invocationCount: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costs: Array<{ currency: string; costMicros: number }>;
}

export function numericValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function aggregateUsageSummary(rows: UsageSummaryRow[]): UsageTotals {
  const costs = new Map<string, number>();
  const totals: UsageTotals = {
    invocationCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costs: [],
  };
  for (const row of rows) {
    const inputTokens = numericValue(row.inputTokens);
    const outputTokens = numericValue(row.outputTokens);
    totals.invocationCount += numericValue(row.invocationCount);
    totals.inputTokens += inputTokens;
    totals.outputTokens += outputTokens;
    totals.totalTokens += row.totalTokens === null ? inputTokens + outputTokens : numericValue(row.totalTokens);
    totals.cachedInputTokens += numericValue(row.cachedInputTokens);
    totals.cacheWriteTokens += numericValue(row.cacheWriteTokens);
    totals.reasoningTokens += numericValue(row.reasoningTokens);
    if (row.currency && row.costMicros !== null) {
      costs.set(row.currency, (costs.get(row.currency) ?? 0) + numericValue(row.costMicros));
    }
  }
  totals.costs = [...costs.entries()]
    .map(([currency, costMicros]) => ({ currency, costMicros }))
    .sort((left, right) => left.currency.localeCompare(right.currency));
  return totals;
}

export function formatDurationMs(durationMs: number | null | undefined): string {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) return '—';
  const value = Math.max(0, durationMs);
  if (value < 1_000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${(value / 1_000).toFixed(value < 10_000 ? 2 : 1)} s`;
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.round((value % 60_000) / 1_000);
  return seconds ? `${minutes} min ${seconds} s` : `${minutes} min`;
}

export function formatDurationBetween(startAt: number | null | undefined, settledAt: number | null | undefined): string {
  if (typeof startAt !== 'number' || !Number.isFinite(startAt)) return '—';
  if (typeof settledAt !== 'number' || !Number.isFinite(settledAt)) return '进行中';
  return formatDurationMs(settledAt - startAt);
}

export function formatCostMicros(costMicros: number | null | undefined, currency: string | null | undefined): string {
  if (costMicros === null || costMicros === undefined || !Number.isFinite(costMicros)) return '—';
  const amount = Math.max(0, costMicros) / 1_000_000;
  const digits = amount > 0 && amount < 0.01 ? 6 : amount < 1 ? 4 : 2;
  const value = amount.toLocaleString('zh-CN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return `${currency ?? '—'} ${value}`;
}

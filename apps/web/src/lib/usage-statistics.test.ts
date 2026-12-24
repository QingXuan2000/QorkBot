import { describe, expect, it } from 'vitest';
import {
  aggregateUsageSummary,
  formatCostMicros,
  formatDurationBetween,
  formatDurationMs,
} from './usage-statistics';

describe('usage statistics helpers', () => {
  it('aggregates invocation, token, and per-currency costs without mixing currencies', () => {
    const totals = aggregateUsageSummary([
      {
        usageStatus: 'known',
        costStatus: 'reconciled',
        currency: 'USD',
        invocationCount: 2,
        inputTokens: 100,
        outputTokens: 40,
        totalTokens: 140,
        cachedInputTokens: 20,
        cacheWriteTokens: 0,
        reasoningTokens: 8,
        costMicros: 125,
      },
      {
        usageStatus: 'unknown',
        costStatus: 'unknown',
        currency: 'CNY',
        invocationCount: 1,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        cachedInputTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        costMicros: 300,
      },
    ]);
    expect(totals).toMatchObject({
      invocationCount: 3,
      inputTokens: 100,
      outputTokens: 40,
      totalTokens: 140,
      cachedInputTokens: 20,
    });
    expect(totals.costs).toEqual([
      { currency: 'CNY', costMicros: 300 },
      { currency: 'USD', costMicros: 125 },
    ]);
  });

  it('formats request durations and high-precision costs', () => {
    expect(formatDurationMs(840)).toBe('840 ms');
    expect(formatDurationMs(1_520)).toBe('1.52 s');
    expect(formatDurationBetween(1_000, 63_500)).toBe('1 min 3 s');
    expect(formatDurationBetween(1_000, null)).toBe('进行中');
    expect(formatCostMicros(125, 'USD')).toBe('USD 0.000125');
  });
});

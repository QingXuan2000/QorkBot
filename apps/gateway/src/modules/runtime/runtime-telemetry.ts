import type { Logger } from 'pino';
import { performance } from 'node:perf_hooks';

type Operation = 'run' | 'invocation' | 'tool';
type Correlation = { runId: string; invocationId?: string; toolCallId?: string };

/** Bounded aggregates; identifiers belong in logs, never metric labels. */
export class RuntimeTelemetry {
  private readonly totals: Record<Operation, { count: number; durationMs: number; failures: number }> = {
    run: { count: 0, durationMs: 0, failures: 0 },
    invocation: { count: 0, durationMs: 0, failures: 0 },
    tool: { count: 0, durationMs: 0, failures: 0 },
  };
  constructor(private readonly logger?: Logger) {}
  start(operation: Operation, correlation: Correlation) {
    const start = performance.now();
    return (failed = false, extra: Partial<Correlation> = {}) => {
      const durationMs = performance.now() - start;
      const total = this.totals[operation];
      total.count++;
      total.durationMs += durationMs;
      if (failed) total.failures++;
      this.logger?.debug({ event: 'gateway.runtime.operation', operation, ...correlation, ...extra, durationMs, failed }, 'Runtime operation finished');
    };
  }
  snapshot() {
    return Object.fromEntries(Object.entries(this.totals).map(([key, value]) => [key, { ...value }]));
  }
}

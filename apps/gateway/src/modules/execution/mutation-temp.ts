import { createHash } from 'node:crypto';

/** Stable per-execution name so recovery can clean a killed mutation after Supervisor restart. */
export function mutationTempNamespace(executionId: string): string {
  return createHash('sha256').update(executionId).digest('hex').slice(0, 32);
}

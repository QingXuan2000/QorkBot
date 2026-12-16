import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import type { StorageWriteCommandProcessor } from './storage-write-processor.js';

const transitionSchema = z.strictObject({
  mode: z.enum(['ready', 'paused']),
  audit: z.strictObject({
    principalId: z.string().min(1),
    action: z.string().min(1),
    decision: z.string().min(1),
    payload: z.record(z.string(), z.unknown()),
    botId: z.string().min(1).optional(),
  }).optional(),
});

export type SystemModeTransition = { previous: 'ready' | 'paused'; current: 'ready' | 'paused'; changed: boolean };

export function registerSystemStorageCommands(processor: StorageWriteCommandProcessor): void {
  processor.register('system.mode.transition', (value) => transitionSchema.parse(value), (database, input) =>
    transitionSystemModeInTransaction(database, input.mode, input.audit));
}

export function transitionSystemModeInTransaction(
  database: DatabaseSync,
  mode: 'ready' | 'paused',
  audit?: z.infer<typeof transitionSchema>['audit'],
): SystemModeTransition {
  const row = database.prepare("SELECT value FROM system_state WHERE state_key='system_mode'").get() as { value?: unknown } | undefined;
  let value: unknown;
  try { value = JSON.parse(String(row?.value)); } catch { throw new Error('Gateway persistent system mode is invalid.'); }
  const previous = value && typeof value === 'object' ? String((value as { mode?: unknown }).mode) : '';
  if (previous !== 'ready' && previous !== 'paused') throw new Error('Gateway persistent system mode is invalid.');
  if (previous === mode) return { previous, current: mode, changed: false };

  const now = Date.now();
  database.prepare("UPDATE system_state SET value=?,updated_at=? WHERE state_key='system_mode'")
    .run(JSON.stringify({ mode }), now);
  database.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (NULL,NULL,'system.mode_changed',?,?)")
    .run(JSON.stringify({ previous, current: mode }), now);
  if (audit) {
    database.prepare('INSERT INTO audit_log(principal_id,bot_id,action,decision,payload,created_at) VALUES (?,?,?,?,?,?)')
      .run(audit.principalId, audit.botId ?? null, audit.action, audit.decision, JSON.stringify(audit.payload), now);
  }
  return { previous: previous as 'ready' | 'paused', current: mode, changed: true };
}

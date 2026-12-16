import type { Migration } from '../migration-runner.js';

export const s7ContextHistoryIndexMigration: Migration = {
  version: 36,
  name: 's7-context-history-window-index',
  sql: 'CREATE INDEX ix_runs_bot_context_sequence ON runs(bot_id,context_version,admission_sequence DESC);',
};

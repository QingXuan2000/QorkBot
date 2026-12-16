import type { Migration } from '../migration-runner.js';

export const s7RunStatusIndexMigration: Migration = {
  version: 33,
  name: 's7-run-status-index',
  sql: 'CREATE INDEX ix_runs_status_created_id ON runs(status, created_at, id);',
};

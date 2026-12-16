import type { Migration } from '../migration-runner.js';

export const s7EventRetentionIndexMigration: Migration = {
  version: 32,
  name: 's7-retention-time-indexes',
  sql: String.raw`
CREATE INDEX ix_events_created_at_id ON events(created_at, id);
CREATE INDEX ix_job_runs_created_at_id ON job_runs(created_at, id);
CREATE INDEX ix_tool_calls_updated_at_id ON tool_calls(updated_at, id);
`,
};

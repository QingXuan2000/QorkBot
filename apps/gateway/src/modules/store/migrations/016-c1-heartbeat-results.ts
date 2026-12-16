import type { Migration } from '../migration-runner.js';

export const c1HeartbeatResultsMigration: Migration = {
  version: 16,
  name: 'c1-heartbeat-outcome-classification',
  sql: String.raw`
ALTER TABLE job_runs ADD COLUMN heartbeat_outcome TEXT CHECK (heartbeat_outcome IS NULL OR heartbeat_outcome IN ('noop','action_required','failed','unknown'));
ALTER TABLE job_runs ADD COLUMN heartbeat_reason TEXT;
ALTER TABLE job_runs ADD COLUMN heartbeat_completed_at INTEGER;
CREATE INDEX idx_job_runs_heartbeat_outcome ON job_runs(bot_id,heartbeat_outcome,heartbeat_completed_at DESC) WHERE heartbeat_outcome IS NOT NULL;
`,
};

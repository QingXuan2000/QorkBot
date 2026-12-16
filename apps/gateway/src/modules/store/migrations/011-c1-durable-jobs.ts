import type { Migration } from '../migration-runner.js';

export const c1DurableJobsMigration: Migration = {
  version: 11,
  name: 'c1-durable-interval-jobs',
  sql: String.raw`
CREATE TABLE jobs (
  id TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  job_type TEXT NOT NULL CHECK (job_type IN ('interval','heartbeat')),
  status TEXT NOT NULL CHECK (status IN ('enabled','paused','deleted')),
  revision INTEGER NOT NULL CHECK (revision > 0),
  interval_ms INTEGER NOT NULL CHECK (interval_ms > 0),
  next_run_at INTEGER NOT NULL,
  missed_trigger_policy TEXT NOT NULL CHECK (missed_trigger_policy IN ('skip','coalesce')),
  overlap_policy TEXT NOT NULL CHECK (overlap_policy IN ('skip','coalesce')),
  max_pending_runs INTEGER NOT NULL DEFAULT 1 CHECK (max_pending_runs > 0),
  trigger_policy TEXT NOT NULL CHECK (json_valid(trigger_policy) AND json_type(trigger_policy)='object'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  UNIQUE (bot_id,id),
  FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX idx_jobs_due ON jobs(status,next_run_at,id);

CREATE TABLE job_runs (
  id TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE,
  job_revision INTEGER NOT NULL CHECK (job_revision > 0),
  dedup_key TEXT NOT NULL CHECK (length(trim(dedup_key)) > 0),
  scheduled_occurrence INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (job_id,dedup_key),
  UNIQUE (bot_id,id),
  FOREIGN KEY (bot_id,job_id) REFERENCES jobs(bot_id,id) ON DELETE RESTRICT,
  FOREIGN KEY (bot_id,run_id) REFERENCES runs(bot_id,id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX idx_job_runs_bot_job ON job_runs(bot_id,job_id,created_at,id);

ALTER TABLE runs ADD COLUMN job_run_id TEXT REFERENCES job_runs(id) DEFERRABLE INITIALLY DEFERRED;
CREATE UNIQUE INDEX uq_runs_job_run ON runs(job_run_id) WHERE job_run_id IS NOT NULL;
CREATE TRIGGER trg_runs_job_run_owner_insert
BEFORE INSERT ON runs WHEN NEW.job_run_id IS NOT NULL
AND NOT EXISTS (SELECT 1 FROM job_runs j WHERE j.id=NEW.job_run_id AND j.bot_id=NEW.bot_id)
BEGIN SELECT RAISE(ABORT,'Run Job ownership mismatch'); END;
CREATE TRIGGER trg_runs_job_run_owner_update
BEFORE UPDATE OF bot_id,job_run_id ON runs WHEN NEW.job_run_id IS NOT NULL
AND NOT EXISTS (SELECT 1 FROM job_runs j WHERE j.id=NEW.job_run_id AND j.bot_id=NEW.bot_id)
BEGIN SELECT RAISE(ABORT,'Run Job ownership mismatch'); END;
`,
};

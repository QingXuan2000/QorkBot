import type { Migration } from '../migration-runner.js';

export const b3RecoveryReviewsMigration: Migration = {
  version: 17,
  name: 'b3-persistent-recovery-reviews',
  sql: String.raw`
CREATE TABLE recovery_reviews (
  id TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','investigating','resolved','abandoned')),
  reason_code TEXT NOT NULL CHECK (length(trim(reason_code)) > 0),
  execution_id TEXT,
  details_json TEXT NOT NULL CHECK (json_valid(details_json) AND json_type(details_json) = 'object'),
  opened_at INTEGER NOT NULL CHECK (opened_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= opened_at),
  resolved_at INTEGER,
  CHECK ((status IN ('resolved','abandoned')) = (resolved_at IS NOT NULL)),
  UNIQUE (bot_id,id),
  FOREIGN KEY (bot_id,run_id) REFERENCES runs(bot_id,id) ON DELETE RESTRICT
) STRICT;
CREATE UNIQUE INDEX uq_recovery_review_active_run ON recovery_reviews(run_id)
  WHERE status IN ('open','investigating');
CREATE INDEX ix_recovery_reviews_status ON recovery_reviews(status,updated_at,run_id);
`,
};

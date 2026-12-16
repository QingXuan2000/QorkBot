import type { Migration } from '../migration-runner.js';

export const c3PersistentAlertsMigration: Migration = {
  version: 14,
  name: 'c3-persistent-operational-alerts',
  sql: String.raw`
CREATE TABLE alerts (
  id TEXT PRIMARY KEY NOT NULL,
  dedup_key TEXT NOT NULL UNIQUE CHECK (length(trim(dedup_key)) > 0),
  kind TEXT NOT NULL CHECK (kind IN ('manual_review_run','unknown_model_invocation','unknown_usage','low_storage')),
  severity TEXT NOT NULL CHECK (severity IN ('warning','critical')),
  status TEXT NOT NULL CHECK (status IN ('open','acknowledged','resolved')),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  details TEXT NOT NULL CHECK (json_valid(details) AND json_type(details)='object'),
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL CHECK (last_seen_at >= first_seen_at),
  occurrences INTEGER NOT NULL DEFAULT 1 CHECK (occurrences > 0),
  acknowledged_by TEXT REFERENCES principals(id) ON DELETE RESTRICT,
  acknowledged_at INTEGER,
  resolved_at INTEGER,
  updated_at INTEGER NOT NULL CHECK (updated_at >= first_seen_at),
  CHECK ((status='open' AND acknowledged_by IS NULL AND acknowledged_at IS NULL AND resolved_at IS NULL)
    OR (status='acknowledged' AND acknowledged_by IS NOT NULL AND acknowledged_at IS NOT NULL AND resolved_at IS NULL)
    OR (status='resolved' AND resolved_at IS NOT NULL))
) STRICT;
CREATE INDEX idx_alerts_active ON alerts(status,severity,last_seen_at DESC,id);
CREATE INDEX idx_alerts_kind ON alerts(kind,status,last_seen_at DESC);
`,
};

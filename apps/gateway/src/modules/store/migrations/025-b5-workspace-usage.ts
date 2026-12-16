import type { Migration } from '../migration-runner.js';

export const b5WorkspaceUsageMigration: Migration = {
  version: 25,
  name: 'b5-best-effort-workspace-usage',
  sql: String.raw`
CREATE TABLE workspace_usage (
  bot_id TEXT PRIMARY KEY NOT NULL,
  scanned_at INTEGER NOT NULL CHECK (scanned_at >= 0),
  scan_status TEXT NOT NULL CHECK (scan_status IN ('complete','soft_limit','stop_threshold','over_limit','incomplete','unavailable')),
  total_bytes INTEGER NOT NULL CHECK (total_bytes >= 0),
  file_count INTEGER NOT NULL CHECK (file_count >= 0),
  directory_count INTEGER NOT NULL CHECK (directory_count >= 0),
  scanned_entries INTEGER NOT NULL CHECK (scanned_entries >= 0),
  largest_file_bytes INTEGER NOT NULL CHECK (largest_file_bytes >= 0),
  error_code TEXT,
  FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX workspace_usage_status_scanned ON workspace_usage(scan_status,scanned_at);
`,
};

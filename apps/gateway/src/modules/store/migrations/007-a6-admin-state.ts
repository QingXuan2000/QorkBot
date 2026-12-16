import type { Migration } from '../migration-runner.js';

export const a6AdminStateMigration: Migration = {
  version: 7,
  name: 'a6-admin-socket-audit-and-secret-refs',
  sql: String.raw`
CREATE TABLE secret_refs (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
  provider TEXT NOT NULL CHECK (length(trim(provider)) > 0),
  external_ref TEXT NOT NULL CHECK (length(trim(external_ref)) > 0),
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (updated_at >= created_at)
) STRICT;

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  principal_id TEXT,
  bot_id TEXT,
  run_id TEXT,
  action TEXT NOT NULL CHECK (length(trim(action)) > 0),
  decision TEXT NOT NULL CHECK (length(trim(decision)) > 0),
  payload TEXT NOT NULL CHECK (json_valid(payload) AND json_type(payload) = 'object'),
  created_at INTEGER NOT NULL,
  FOREIGN KEY (principal_id) REFERENCES principals(id) ON DELETE RESTRICT,
  FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE RESTRICT,
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX idx_audit_log_created_at ON audit_log(created_at,id);
CREATE INDEX idx_audit_log_principal ON audit_log(principal_id,created_at,id);
CREATE INDEX idx_audit_log_bot ON audit_log(bot_id,created_at,id);

CREATE TABLE system_state (
  state_key TEXT PRIMARY KEY NOT NULL CHECK (length(trim(state_key)) > 0),
  value TEXT NOT NULL CHECK (json_valid(value)),
  updated_at INTEGER NOT NULL
) STRICT;
`,
};

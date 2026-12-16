import type { Migration } from '../migration-runner.js';

export const coreMigration: Migration = {
  version: 1,
  name: 'core-domain-and-identity',
  sql: String.raw`
CREATE TABLE bots (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  lifecycle_status TEXT NOT NULL CHECK (lifecycle_status IN ('enabled', 'paused', 'deleting', 'deleted')),
  workspace_path TEXT NOT NULL UNIQUE CHECK (length(trim(workspace_path)) > 0),
  model TEXT NOT NULL CHECK (length(trim(model)) > 0),
  active_run_id TEXT,
  current_permission_profile_id TEXT,
  context_version INTEGER NOT NULL DEFAULT 1 CHECK (context_version > 0),
  history_revision INTEGER NOT NULL DEFAULT 1 CHECK (history_revision > 0),
  next_admission_sequence INTEGER NOT NULL DEFAULT 1 CHECK (next_admission_sequence > 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (updated_at >= created_at),
  FOREIGN KEY (id, active_run_id) REFERENCES runs(bot_id, id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (id, current_permission_profile_id) REFERENCES permission_profiles(bot_id, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TABLE permission_profiles (
  id TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  profile TEXT NOT NULL CHECK (json_valid(profile) AND json_type(profile) = 'object'),
  created_at INTEGER NOT NULL,
  UNIQUE (bot_id, id),
  UNIQUE (bot_id, version),
  FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE runs (
  id TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL,
  permission_profile_id TEXT,
  admission_sequence INTEGER NOT NULL CHECK (admission_sequence > 0),
  context_version INTEGER NOT NULL CHECK (context_version > 0),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'awaiting_approval', 'cancelling', 'recovering', 'manual_review', 'completed', 'failed', 'aborted', 'abandoned')),
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('interactive', 'job', 'heartbeat')),
  trigger_snapshot TEXT NOT NULL CHECK (json_valid(trigger_snapshot)),
  input_snapshot TEXT CHECK (input_snapshot IS NULL OR json_valid(input_snapshot)),
  checkpoint TEXT CHECK (checkpoint IS NULL OR json_valid(checkpoint)),
  cancellation_intent TEXT CHECK (cancellation_intent IS NULL OR json_valid(cancellation_intent)),
  queue_deadline_at INTEGER,
  deadline_at INTEGER,
  tainted INTEGER NOT NULL DEFAULT 0 CHECK (tainted IN (0, 1)),
  taint_sources TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(taint_sources) AND json_type(taint_sources) = 'array'),
  model_call_count INTEGER NOT NULL DEFAULT 0 CHECK (model_call_count >= 0),
  tool_call_count INTEGER NOT NULL DEFAULT 0 CHECK (tool_call_count >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (updated_at >= created_at),
  UNIQUE (bot_id, id),
  UNIQUE (bot_id, admission_sequence),
  FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE RESTRICT,
  FOREIGN KEY (bot_id, permission_profile_id) REFERENCES permission_profiles(bot_id, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TABLE model_invocations (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  provider TEXT NOT NULL CHECK (length(trim(provider)) > 0),
  model TEXT NOT NULL CHECK (length(trim(model)) > 0),
  status TEXT NOT NULL CHECK (status IN ('prepared', 'invoking', 'completed', 'failed', 'cancelled', 'unknown', 'reconciled')),
  transport_status TEXT NOT NULL CHECK (transport_status IN ('not_dispatched', 'dispatched', 'succeeded', 'failed', 'unknown')),
  usage_status TEXT NOT NULL CHECK (usage_status IN ('not_reported', 'reported', 'unknown')),
  request_digest TEXT NOT NULL CHECK (length(request_digest) > 0),
  request_snapshot TEXT NOT NULL CHECK (json_valid(request_snapshot)),
  response TEXT,
  created_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  settled_at INTEGER,
  CHECK (dispatched_at IS NULL OR dispatched_at >= created_at),
  CHECK (settled_at IS NULL OR settled_at >= created_at),
  UNIQUE (run_id, id),
  UNIQUE (run_id, ordinal),
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE messages (
  id TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  tool_call_id TEXT,
  model_invocation_id TEXT,
  message_ordinal INTEGER NOT NULL CHECK (message_ordinal > 0),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
  source TEXT NOT NULL CHECK (source IN ('client_input', 'provider_response', 'system_instruction', 'tool_reference', 'job_trigger', 'heartbeat')),
  content TEXT,
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'staged', 'internal')),
  content_trust TEXT NOT NULL CHECK (content_trust IN ('trusted', 'untrusted', 'mixed', 'unknown')),
  instruction_authority TEXT NOT NULL CHECK (instruction_authority IN ('system', 'authorized_user', 'data')),
  provenance TEXT NOT NULL CHECK (json_valid(provenance) AND json_type(provenance) = 'array'),
  created_at INTEGER NOT NULL,
  CHECK (
    (role = 'tool' AND source = 'tool_reference' AND content IS NULL AND tool_call_id IS NOT NULL)
    OR
    (role IN ('user', 'assistant', 'system') AND source <> 'tool_reference' AND content IS NOT NULL AND tool_call_id IS NULL)
  ),
  UNIQUE (run_id, message_ordinal),
  FOREIGN KEY (bot_id, run_id) REFERENCES runs(bot_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (run_id, model_invocation_id) REFERENCES model_invocations(run_id, id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (run_id, tool_call_id) REFERENCES tool_calls(run_id, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE UNIQUE INDEX uq_message_tool_reference ON messages(tool_call_id) WHERE tool_call_id IS NOT NULL;

CREATE TABLE principals (
  id TEXT PRIMARY KEY NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('user', 'agent', 'service')),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  scope TEXT NOT NULL CHECK (json_valid(scope) AND json_type(scope) = 'object'),
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY NOT NULL,
  principal_id TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE CHECK (length(key_hash) >= 32),
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  expires_at INTEGER,
  revoked_at INTEGER,
  CHECK ((status = 'active' AND revoked_at IS NULL) OR (status = 'revoked' AND revoked_at IS NOT NULL)),
  FOREIGN KEY (principal_id) REFERENCES principals(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE idempotency_keys (
  id TEXT PRIMARY KEY NOT NULL,
  principal_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (length(trim(operation)) > 0),
  resource_scope TEXT NOT NULL CHECK (length(trim(resource_scope)) > 0),
  idempotency_key TEXT NOT NULL CHECK (length(trim(idempotency_key)) > 0),
  request_digest TEXT NOT NULL CHECK (length(request_digest) > 0),
  response_reference TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  UNIQUE (principal_id, operation, resource_scope, idempotency_key),
  FOREIGN KEY (principal_id) REFERENCES principals(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE budget_reservations (
  id TEXT PRIMARY KEY NOT NULL,
  invocation_id TEXT NOT NULL UNIQUE,
  reserved_micros INTEGER NOT NULL CHECK (reserved_micros >= 0),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'unknown')),
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  CHECK ((status = 'reserved' AND settled_at IS NULL) OR (status IN ('settled', 'unknown') AND settled_at IS NOT NULL)),
  FOREIGN KEY (invocation_id) REFERENCES model_invocations(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE usage (
  id TEXT PRIMARY KEY NOT NULL,
  invocation_id TEXT NOT NULL UNIQUE,
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  cost_micros INTEGER CHECK (cost_micros IS NULL OR cost_micros >= 0),
  currency TEXT,
  usage_status TEXT NOT NULL CHECK (usage_status IN ('known', 'unknown')),
  CHECK (
    (usage_status = 'known' AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND cost_micros IS NOT NULL AND currency IS NOT NULL AND length(currency) = 3)
    OR
    (usage_status = 'unknown' AND input_tokens IS NULL AND output_tokens IS NULL AND cost_micros IS NULL AND currency IS NULL)
  ),
  FOREIGN KEY (invocation_id) REFERENCES model_invocations(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT,
  run_id TEXT,
  type TEXT NOT NULL CHECK (length(trim(type)) > 0),
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  created_at INTEGER NOT NULL,
  CHECK (bot_id IS NOT NULL OR run_id IS NULL),
  FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE RESTRICT,
  FOREIGN KEY (bot_id, run_id) REFERENCES runs(bot_id, id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX ix_runs_bot_status_sequence ON runs(bot_id, status, admission_sequence);
CREATE UNIQUE INDEX uq_runs_owned_bot ON runs(bot_id) WHERE status IN ('running', 'awaiting_approval', 'cancelling', 'recovering', 'manual_review');
CREATE INDEX ix_messages_bot_logical_order ON messages(bot_id, run_id, message_ordinal);
CREATE INDEX ix_model_invocations_run_created ON model_invocations(run_id, created_at);
CREATE INDEX ix_events_bot_id ON events(bot_id, id) WHERE bot_id IS NOT NULL;
CREATE INDEX ix_events_run_id ON events(run_id, id) WHERE run_id IS NOT NULL;

CREATE TRIGGER trg_runs_terminal_immutable
BEFORE UPDATE OF status ON runs
WHEN OLD.status IN ('completed', 'failed', 'aborted', 'abandoned') AND NEW.status <> OLD.status
BEGIN
  SELECT RAISE(ABORT, 'terminal run status is immutable');
END;
`,
};

import type { Migration } from '../migration-runner.js';

export const a4ToolInvocationMigration: Migration = {
  version: 4,
  name: 'a4-logical-tool-calls',
  sql: String.raw`
CREATE TABLE tool_calls (
  id TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  invocation_id TEXT NOT NULL,
  provider_tool_call_id TEXT,
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  tool_name TEXT NOT NULL CHECK (length(trim(tool_name)) > 0),
  arguments TEXT NOT NULL CHECK (json_valid(arguments) AND json_type(arguments) = 'object'),
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 64),
  status TEXT NOT NULL CHECK (status IN ('proposed', 'evaluating', 'denied', 'awaiting_approval', 'authorized', 'intent_committed', 'executing', 'succeeded', 'failed', 'cancelling', 'cancelled', 'unknown', 'reconciling', 'manual_review', 'not_started', 'abandoned')),
  idempotency_class TEXT NOT NULL CHECK (idempotency_class IN ('read_only', 'conditional_idempotent', 'unknown')),
  logical_result TEXT CHECK (logical_result IS NULL OR json_valid(logical_result)),
  current_execution_id TEXT,
  selected_execution_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  UNIQUE (bot_id, id),
  UNIQUE (run_id, id),
  UNIQUE (invocation_id, ordinal),
  UNIQUE (invocation_id, provider_tool_call_id),
  FOREIGN KEY (bot_id, run_id) REFERENCES runs(bot_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (run_id, invocation_id) REFERENCES model_invocations(run_id, id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX ix_tool_calls_run_status ON tool_calls(run_id, status, ordinal);

CREATE TABLE messages_v4 (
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
INSERT INTO messages_v4 SELECT * FROM messages;
DROP TABLE messages;
ALTER TABLE messages_v4 RENAME TO messages;
CREATE UNIQUE INDEX uq_message_tool_reference ON messages(tool_call_id) WHERE tool_call_id IS NOT NULL;
CREATE INDEX ix_messages_bot_logical_order ON messages(bot_id, run_id, message_ordinal);
`,
};


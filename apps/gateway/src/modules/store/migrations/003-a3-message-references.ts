import type { Migration } from '../migration-runner.js';

export const a3MessageReferenceMigration: Migration = {
  version: 3,
  name: 'defer-tool-reference-constraint-to-tool-call-stage',
  sql: String.raw`CREATE TABLE messages_v3 (id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL, run_id TEXT NOT NULL, tool_call_id TEXT, model_invocation_id TEXT, message_ordinal INTEGER NOT NULL CHECK (message_ordinal > 0), role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')), source TEXT NOT NULL CHECK (source IN ('client_input', 'provider_response', 'system_instruction', 'tool_reference', 'job_trigger', 'heartbeat')), content TEXT, visibility TEXT NOT NULL CHECK (visibility IN ('public', 'staged', 'internal')), content_trust TEXT NOT NULL CHECK (content_trust IN ('trusted', 'untrusted', 'mixed', 'unknown')), instruction_authority TEXT NOT NULL CHECK (instruction_authority IN ('system', 'authorized_user', 'data')), provenance TEXT NOT NULL CHECK (json_valid(provenance) AND json_type(provenance) = 'array'), created_at INTEGER NOT NULL, CHECK ((role = 'tool' AND source = 'tool_reference' AND content IS NULL AND tool_call_id IS NOT NULL) OR (role IN ('user', 'assistant', 'system') AND source <> 'tool_reference' AND content IS NOT NULL AND tool_call_id IS NULL)), UNIQUE (run_id, message_ordinal), FOREIGN KEY (bot_id, run_id) REFERENCES runs(bot_id, id) ON DELETE RESTRICT, FOREIGN KEY (run_id, model_invocation_id) REFERENCES model_invocations(run_id, id) DEFERRABLE INITIALLY DEFERRED) STRICT;
INSERT INTO messages_v3 SELECT * FROM messages;
DROP TABLE messages;
ALTER TABLE messages_v3 RENAME TO messages;
CREATE UNIQUE INDEX uq_message_tool_reference ON messages(tool_call_id) WHERE tool_call_id IS NOT NULL;
CREATE INDEX ix_messages_bot_logical_order ON messages(bot_id, run_id, message_ordinal);`,
};


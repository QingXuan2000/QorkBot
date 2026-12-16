import type { Migration } from '../migration-runner.js';

export const providerStateMigration: Migration = {
  version: 9,
  name: 'encrypted-provider-continuation-state',
  sql: String.raw`
CREATE TABLE provider_states (
  id TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL,
  invocation_id TEXT NOT NULL,
  context_version INTEGER NOT NULL CHECK (context_version > 0),
  channel_id TEXT NOT NULL,
  channel_revision INTEGER NOT NULL,
  protocol TEXT NOT NULL CHECK (protocol IN ('mock','openai-responses','openai-chat','anthropic-messages','google-generate-content')),
  upstream_model_id TEXT NOT NULL CHECK (length(trim(upstream_model_id)) > 0),
  upstream_response_id TEXT,
  history_digest TEXT CHECK (history_digest IS NULL OR length(history_digest)=64),
  nonce BLOB NOT NULL CHECK (length(nonce)=12),
  ciphertext BLOB NOT NULL,
  auth_tag BLOB NOT NULL CHECK (length(auth_tag)=16),
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  CHECK (expires_at IS NULL OR expires_at > created_at),
  FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE RESTRICT,
  FOREIGN KEY (invocation_id) REFERENCES model_invocations(id) ON DELETE RESTRICT,
  FOREIGN KEY (channel_id,channel_revision) REFERENCES channel_revisions(channel_id,revision) ON DELETE RESTRICT
) STRICT;
CREATE INDEX idx_provider_states_compatible ON provider_states(bot_id,context_version,channel_id,channel_revision,protocol,upstream_model_id,created_at DESC);
`
};

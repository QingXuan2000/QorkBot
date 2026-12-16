import type { Migration } from '../migration-runner.js';

export const s7ModelResponseStagingMigration: Migration = {
  version: 28,
  name: 's7-model-response-staging',
  sql: String.raw`
CREATE TABLE model_invocation_response_staging (
  invocation_id TEXT NOT NULL REFERENCES model_invocations(id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  chunk_count INTEGER NOT NULL CHECK (chunk_count > 0 AND chunk_index < chunk_count),
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64 AND payload_sha256 NOT GLOB '*[^a-f0-9]*'),
  chunk_base64 TEXT NOT NULL CHECK (length(CAST(chunk_base64 AS BLOB)) BETWEEN 1 AND 220000),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (invocation_id, attempt_number, chunk_index)
) STRICT;
CREATE INDEX model_invocation_response_staging_age ON model_invocation_response_staging(created_at);
`,
};

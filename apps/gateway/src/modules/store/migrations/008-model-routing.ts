import type { Migration } from '../migration-runner.js';

export const modelRoutingMigration: Migration = {
  version: 8,
  name: 'model-routing-catalog-and-attempts',
  sql: String.raw`
CREATE TABLE logical_models (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  required_capabilities TEXT NOT NULL CHECK (json_valid(required_capabilities) AND json_type(required_capabilities)='array'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
) STRICT;

CREATE TABLE channels (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  protocol TEXT NOT NULL CHECK (protocol IN ('mock','openai-responses','openai-chat','anthropic-messages','google-generate-content')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  priority INTEGER NOT NULL DEFAULT 100 CHECK (priority >= 0),
  weight INTEGER NOT NULL DEFAULT 1 CHECK (weight > 0),
  timeout_ms INTEGER NOT NULL DEFAULT 60000 CHECK (timeout_ms > 0),
  max_concurrent_requests INTEGER CHECK (max_concurrent_requests IS NULL OR max_concurrent_requests > 0),
  retry_policy TEXT NOT NULL CHECK (json_valid(retry_policy) AND json_type(retry_policy)='object'),
  current_revision INTEGER NOT NULL CHECK (current_revision > 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
) STRICT;

CREATE TABLE channel_revisions (
  channel_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  protocol TEXT NOT NULL CHECK (protocol IN ('mock','openai-responses','openai-chat','anthropic-messages','google-generate-content')),
  base_url TEXT NOT NULL CHECK (length(trim(base_url)) > 0),
  credential_ref TEXT,
  adapter_config TEXT NOT NULL CHECK (json_valid(adapter_config) AND json_type(adapter_config)='object'),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, revision),
  FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE RESTRICT
) STRICT;

CREATE TRIGGER channel_revision_immutable_update BEFORE UPDATE ON channel_revisions BEGIN SELECT RAISE(ABORT,'Channel revisions are immutable'); END;
CREATE TRIGGER channel_revision_immutable_delete BEFORE DELETE ON channel_revisions BEGIN SELECT RAISE(ABORT,'Channel revisions are immutable'); END;

CREATE TABLE channel_models (
  id TEXT PRIMARY KEY NOT NULL,
  channel_id TEXT NOT NULL,
  channel_revision INTEGER NOT NULL,
  logical_model_id TEXT NOT NULL,
  upstream_model_id TEXT NOT NULL CHECK (length(trim(upstream_model_id)) > 0),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  priority INTEGER NOT NULL DEFAULT 100 CHECK (priority >= 0),
  weight INTEGER NOT NULL DEFAULT 1 CHECK (weight > 0),
  capabilities TEXT NOT NULL CHECK (json_valid(capabilities) AND json_type(capabilities)='object'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  UNIQUE (channel_id, channel_revision, logical_model_id),
  FOREIGN KEY (channel_id, channel_revision) REFERENCES channel_revisions(channel_id, revision) ON DELETE RESTRICT,
  FOREIGN KEY (logical_model_id) REFERENCES logical_models(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE routing_policies (
  logical_model_id TEXT PRIMARY KEY NOT NULL,
  strategy TEXT NOT NULL CHECK (strategy IN ('fixed','priority','weighted')),
  max_attempts INTEGER NOT NULL DEFAULT 1 CHECK (max_attempts > 0),
  preserve_affinity INTEGER NOT NULL DEFAULT 1 CHECK (preserve_affinity IN (0,1)),
  policy TEXT NOT NULL CHECK (json_valid(policy) AND json_type(policy)='object'),
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (logical_model_id) REFERENCES logical_models(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE channel_health (
  channel_id TEXT PRIMARY KEY NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('healthy','degraded','unhealthy','unknown')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  cooldown_until INTEGER,
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE model_attempts (
  id TEXT PRIMARY KEY NOT NULL,
  invocation_id TEXT NOT NULL,
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  channel_id TEXT NOT NULL,
  channel_revision INTEGER NOT NULL,
  channel_model_id TEXT NOT NULL,
  upstream_model_id TEXT NOT NULL CHECK (length(trim(upstream_model_id)) > 0),
  status TEXT NOT NULL CHECK (status IN ('prepared','dispatched','succeeded','failed','unknown','cancelled')),
  transport_status TEXT NOT NULL CHECK (transport_status IN ('not_dispatched','dispatched','succeeded','failed','unknown')),
  upstream_request_id TEXT,
  request_digest TEXT NOT NULL CHECK (length(request_digest)=64),
  request_snapshot TEXT NOT NULL CHECK (json_valid(request_snapshot)),
  response_snapshot TEXT CHECK (response_snapshot IS NULL OR json_valid(response_snapshot)),
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  started_at INTEGER,
  settled_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (invocation_id, attempt_number),
  FOREIGN KEY (invocation_id) REFERENCES model_invocations(id) ON DELETE RESTRICT,
  FOREIGN KEY (channel_id, channel_revision) REFERENCES channel_revisions(channel_id, revision) ON DELETE RESTRICT,
  FOREIGN KEY (channel_model_id) REFERENCES channel_models(id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_channel_models_route ON channel_models(logical_model_id, enabled, priority, channel_id);
CREATE INDEX idx_model_attempts_invocation ON model_attempts(invocation_id, attempt_number);
`
};

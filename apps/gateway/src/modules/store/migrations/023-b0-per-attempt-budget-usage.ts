import type { Migration } from '../migration-runner.js';

export const b0PerAttemptBudgetUsageMigration: Migration = {
  version: 23,
  name: 'model-attempt-budget-and-usage-ledger',
  sql: String.raw`
ALTER TABLE model_attempts ADD COLUMN reserved_micros INTEGER NOT NULL DEFAULT 0 CHECK (reserved_micros >= 0);
UPDATE model_attempts SET reserved_micros=COALESCE((
  SELECT b.reserved_micros FROM budget_reservations b WHERE b.invocation_id=model_attempts.invocation_id
),0) WHERE attempt_number=1;

CREATE TABLE model_attempt_usage (
  attempt_id TEXT PRIMARY KEY NOT NULL,
  logical_model_id TEXT NOT NULL CHECK (length(trim(logical_model_id)) > 0),
  channel_id TEXT NOT NULL,
  channel_revision INTEGER NOT NULL CHECK (channel_revision > 0),
  channel_model_id TEXT NOT NULL,
  upstream_model_id TEXT NOT NULL CHECK (length(trim(upstream_model_id)) > 0),
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  total_tokens INTEGER CHECK (total_tokens IS NULL OR total_tokens >= 0),
  cached_input_tokens INTEGER CHECK (cached_input_tokens IS NULL OR cached_input_tokens >= 0),
  cache_write_tokens INTEGER CHECK (cache_write_tokens IS NULL OR cache_write_tokens >= 0),
  reasoning_tokens INTEGER CHECK (reasoning_tokens IS NULL OR reasoning_tokens >= 0),
  cost_micros INTEGER CHECK (cost_micros IS NULL OR cost_micros >= 0),
  currency TEXT,
  usage_status TEXT NOT NULL CHECK (usage_status IN ('known','tokens_only','unknown')),
  cost_status TEXT NOT NULL CHECK (cost_status IN ('unknown','estimated','reconciled')),
  pricing_revision INTEGER CHECK (pricing_revision IS NULL OR pricing_revision > 0),
  usage_source TEXT CHECK (usage_source IS NULL OR usage_source IN ('provider','estimated')),
  usage_completeness TEXT NOT NULL CHECK (usage_completeness IN ('complete','partial','unknown')),
  recorded_at INTEGER NOT NULL CHECK (recorded_at >= 0),
  CHECK (
    (usage_status='known' AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND cost_micros IS NOT NULL
      AND currency IS NOT NULL AND length(currency)=3 AND cost_status IN ('estimated','reconciled')
      AND usage_source IS NOT NULL AND usage_completeness IN ('complete','partial'))
    OR (usage_status='tokens_only' AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND cost_micros IS NULL
      AND currency IS NULL AND cost_status='unknown' AND pricing_revision IS NULL AND usage_source IS NOT NULL
      AND usage_completeness IN ('complete','partial','unknown'))
    OR (usage_status='unknown' AND input_tokens IS NULL AND output_tokens IS NULL AND total_tokens IS NULL
      AND cached_input_tokens IS NULL AND cache_write_tokens IS NULL AND reasoning_tokens IS NULL AND cost_micros IS NULL
      AND currency IS NULL AND cost_status='unknown' AND pricing_revision IS NULL AND usage_source IS NULL
      AND usage_completeness='unknown')
  ),
  FOREIGN KEY (attempt_id) REFERENCES model_attempts(id) ON DELETE RESTRICT,
  FOREIGN KEY (channel_id,channel_revision) REFERENCES channel_revisions(channel_id,revision) ON DELETE RESTRICT,
  FOREIGN KEY (channel_model_id) REFERENCES channel_models(id) ON DELETE RESTRICT,
  FOREIGN KEY (channel_model_id,pricing_revision) REFERENCES model_pricings(channel_model_id,revision) ON DELETE RESTRICT
) STRICT;
CREATE INDEX ix_model_attempt_usage_route ON model_attempt_usage(logical_model_id,channel_id,recorded_at DESC);

INSERT INTO model_attempt_usage(attempt_id,logical_model_id,channel_id,channel_revision,channel_model_id,upstream_model_id,
  input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_write_tokens,reasoning_tokens,cost_micros,currency,
  usage_status,cost_status,pricing_revision,usage_source,usage_completeness,recorded_at)
SELECT a.id,cm.logical_model_id,a.channel_id,a.channel_revision,a.channel_model_id,a.upstream_model_id,
  u.input_tokens,u.output_tokens,u.total_tokens,u.cached_input_tokens,u.cache_write_tokens,u.reasoning_tokens,u.cost_micros,u.currency,
  u.usage_status,u.cost_status,u.pricing_revision,u.usage_source,u.usage_completeness,COALESCE(a.settled_at,a.created_at)
FROM model_attempts a
JOIN channel_models cm ON cm.id=a.channel_model_id
JOIN usage u ON u.invocation_id=a.invocation_id;
`,
};

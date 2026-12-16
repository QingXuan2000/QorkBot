import type { Migration } from '../migration-runner.js';

export const modelPricingMigration: Migration = {
  version: 10,
  name: 'revisioned-model-pricing-and-cost-provenance',
  sql: String.raw`
CREATE TABLE model_pricings (
  channel_model_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  currency TEXT NOT NULL CHECK (length(currency)=3 AND currency=upper(currency)),
  input_micros_per_million INTEGER NOT NULL CHECK (input_micros_per_million >= 0),
  output_micros_per_million INTEGER NOT NULL CHECK (output_micros_per_million >= 0),
  cached_input_micros_per_million INTEGER CHECK (cached_input_micros_per_million IS NULL OR cached_input_micros_per_million >= 0),
  effective_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (channel_model_id,revision),
  FOREIGN KEY (channel_model_id) REFERENCES channel_models(id) ON DELETE RESTRICT
) STRICT;
CREATE TRIGGER model_pricings_immutable_update BEFORE UPDATE ON model_pricings BEGIN SELECT RAISE(ABORT,'Pricing revisions are immutable'); END;
CREATE TRIGGER model_pricings_immutable_delete BEFORE DELETE ON model_pricings BEGIN SELECT RAISE(ABORT,'Pricing revisions are immutable'); END;
ALTER TABLE model_attempts ADD COLUMN pricing_revision INTEGER;

CREATE TABLE usage_v10 (
  id TEXT PRIMARY KEY NOT NULL,
  invocation_id TEXT NOT NULL UNIQUE,
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  total_tokens INTEGER CHECK (total_tokens IS NULL OR total_tokens >= 0),
  cached_input_tokens INTEGER CHECK (cached_input_tokens IS NULL OR cached_input_tokens >= 0),
  cache_write_tokens INTEGER CHECK (cache_write_tokens IS NULL OR cache_write_tokens >= 0),
  reasoning_tokens INTEGER CHECK (reasoning_tokens IS NULL OR reasoning_tokens >= 0),
  cost_micros INTEGER CHECK (cost_micros IS NULL OR cost_micros >= 0),
  currency TEXT,
  usage_status TEXT NOT NULL CHECK (usage_status IN ('known','tokens_only','unknown')),
  cost_status TEXT NOT NULL DEFAULT 'unknown' CHECK (cost_status IN ('unknown','estimated','reconciled')),
  pricing_revision INTEGER CHECK (pricing_revision IS NULL OR pricing_revision > 0),
  usage_source TEXT CHECK (usage_source IS NULL OR usage_source IN ('provider','estimated')),
  usage_completeness TEXT NOT NULL DEFAULT 'unknown' CHECK (usage_completeness IN ('complete','partial','unknown')),
  CHECK (
    (usage_status='known' AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND cost_micros IS NOT NULL AND currency IS NOT NULL AND length(currency)=3 AND cost_status IN ('estimated','reconciled') AND usage_source IS NOT NULL AND usage_completeness IN ('complete','partial'))
    OR (usage_status='tokens_only' AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND cost_micros IS NULL AND currency IS NULL AND cost_status='unknown' AND pricing_revision IS NULL AND usage_source IS NOT NULL AND usage_completeness IN ('complete','partial','unknown'))
    OR (usage_status='unknown' AND input_tokens IS NULL AND output_tokens IS NULL AND total_tokens IS NULL AND cached_input_tokens IS NULL AND cache_write_tokens IS NULL AND reasoning_tokens IS NULL AND cost_micros IS NULL AND currency IS NULL AND cost_status='unknown' AND pricing_revision IS NULL AND usage_source IS NULL AND usage_completeness='unknown')
  ),
  FOREIGN KEY (invocation_id) REFERENCES model_invocations(id) ON DELETE RESTRICT
) STRICT;
INSERT INTO usage_v10(id,invocation_id,input_tokens,output_tokens,total_tokens,cost_micros,currency,usage_status,cost_status,usage_source,usage_completeness)
SELECT id,invocation_id,input_tokens,output_tokens,CASE WHEN input_tokens IS NOT NULL AND output_tokens IS NOT NULL THEN input_tokens+output_tokens ELSE NULL END,
  cost_micros,currency,usage_status,CASE WHEN usage_status='known' THEN 'reconciled' ELSE 'unknown' END,
  CASE WHEN usage_status='unknown' THEN NULL ELSE 'provider' END,
  CASE WHEN usage_status='unknown' THEN 'unknown' WHEN usage_status='known' THEN 'complete' ELSE 'partial' END FROM usage;
DROP TABLE usage;
ALTER TABLE usage_v10 RENAME TO usage;
CREATE INDEX idx_model_pricings_effective ON model_pricings(channel_model_id,effective_at DESC,revision DESC);
`
};

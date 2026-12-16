import type { Migration } from '../migration-runner.js';

export const a4UsageCostMigration: Migration = {
  version: 5,
  name: 'a4-partial-provider-usage',
  sql: String.raw`
CREATE TABLE usage_v5 (
  id TEXT PRIMARY KEY NOT NULL,
  invocation_id TEXT NOT NULL UNIQUE,
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  cost_micros INTEGER CHECK (cost_micros IS NULL OR cost_micros >= 0),
  currency TEXT,
  usage_status TEXT NOT NULL CHECK (usage_status IN ('known', 'tokens_only', 'unknown')),
  CHECK (
    (usage_status = 'known' AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND cost_micros IS NOT NULL AND currency IS NOT NULL AND length(currency) = 3)
    OR
    (usage_status = 'tokens_only' AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND cost_micros IS NULL AND currency IS NULL)
    OR
    (usage_status = 'unknown' AND input_tokens IS NULL AND output_tokens IS NULL AND cost_micros IS NULL AND currency IS NULL)
  ),
  FOREIGN KEY (invocation_id) REFERENCES model_invocations(id) ON DELETE RESTRICT
) STRICT;
INSERT INTO usage_v5(id, invocation_id, input_tokens, output_tokens, cost_micros, currency, usage_status)
SELECT id, invocation_id, input_tokens, output_tokens, cost_micros, currency, usage_status FROM usage;
DROP TABLE usage;
ALTER TABLE usage_v5 RENAME TO usage;
`,
};

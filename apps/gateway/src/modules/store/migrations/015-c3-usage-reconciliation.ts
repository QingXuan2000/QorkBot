import type { Migration } from '../migration-runner.js';

export const c3UsageReconciliationMigration: Migration = {
  version: 15,
  name: 'c3-audited-provider-usage-reconciliation',
  sql: String.raw`
CREATE TABLE usage_reconciliations (
  id TEXT PRIMARY KEY NOT NULL,
  invocation_id TEXT NOT NULL REFERENCES model_invocations(id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK (revision > 0),
  supersedes_reconciliation_id TEXT REFERENCES usage_reconciliations(id) ON DELETE RESTRICT,
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  prior_usage_status TEXT NOT NULL CHECK (prior_usage_status IN ('tokens_only','unknown','known')),
  prior_cost_status TEXT NOT NULL CHECK (prior_cost_status IN ('unknown','reconciled')),
  input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
  total_tokens INTEGER NOT NULL CHECK (total_tokens >= 0),
  cost_micros INTEGER NOT NULL CHECK (cost_micros >= 0),
  currency TEXT NOT NULL CHECK (length(currency)=3 AND currency=upper(currency)),
  evidence_ref TEXT NOT NULL CHECK (length(trim(evidence_ref)) BETWEEN 1 AND 2048),
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 1000),
  created_at INTEGER NOT NULL,
  UNIQUE (invocation_id,revision),
  CHECK ((revision=1 AND supersedes_reconciliation_id IS NULL) OR (revision>1 AND supersedes_reconciliation_id IS NOT NULL))
) STRICT;
CREATE INDEX idx_usage_reconciliations_created ON usage_reconciliations(created_at DESC,id);
CREATE TRIGGER usage_reconciliations_immutable_update BEFORE UPDATE ON usage_reconciliations BEGIN SELECT RAISE(ABORT,'Usage reconciliation records are immutable'); END;
CREATE TRIGGER usage_reconciliations_immutable_delete BEFORE DELETE ON usage_reconciliations BEGIN SELECT RAISE(ABORT,'Usage reconciliation records are immutable'); END;
`,
};

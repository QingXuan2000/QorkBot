import type { Migration } from '../migration-runner.js';

export const s7RetentionLookupIndexesMigration: Migration = {
  version: 37,
  name: 's7-retention-lookup-indexes',
  sql: String.raw`
CREATE INDEX ix_idempotency_keys_expires_at ON idempotency_keys(expires_at);
CREATE INDEX ix_provider_states_expires_at ON provider_states(expires_at) WHERE expires_at IS NOT NULL;
`,
};

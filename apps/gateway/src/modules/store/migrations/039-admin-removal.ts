import type { Migration } from '../migration-runner.js';

// Keep immutable references resolvable for receipts, historical pricing and audits.
export const adminRemovalMigration: Migration = {
  version: 39,
  name: 'admin-resource-removal',
  sql: `
    ALTER TABLE logical_models ADD COLUMN deleted_at INTEGER;
    ALTER TABLE channels ADD COLUMN deleted_at INTEGER;
    ALTER TABLE channel_models ADD COLUMN deleted_at INTEGER;
    ALTER TABLE api_keys ADD COLUMN deleted_at INTEGER;
    ALTER TABLE secret_refs ADD COLUMN deleted_at INTEGER;
  `,
};

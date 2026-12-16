import type { Migration } from '../migration-runner.js';

export const c1JobCoalescingMigration: Migration = {
  version: 12,
  name: 'c1-persist-coalesced-occurrences',
  sql: String.raw`
ALTER TABLE jobs ADD COLUMN coalesced_occurrence INTEGER CHECK (coalesced_occurrence IS NULL OR coalesced_occurrence >= 0);
`,
};

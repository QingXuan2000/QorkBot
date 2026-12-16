import type { Migration } from '../migration-runner.js';

export const a5ModelDeadlineMigration: Migration = {
  version: 6,
  name: 'a5-persist-model-deadline',
  sql: String.raw`
ALTER TABLE model_invocations ADD COLUMN deadline_at INTEGER;
`,
};

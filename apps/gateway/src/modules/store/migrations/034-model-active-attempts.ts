import type { Migration } from '../migration-runner.js';

export const activeModelAttemptsMigration: Migration = {
  version: 34,
  name: 'model-active-attempts-by-channel',
  sql: String.raw`
CREATE INDEX ix_model_attempts_active_channel ON model_attempts(channel_id, status)
WHERE status IN ('prepared','dispatched');
`,
};

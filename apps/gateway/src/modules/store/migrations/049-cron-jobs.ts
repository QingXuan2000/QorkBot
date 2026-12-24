import type { Migration } from '../migration-runner.js';

export const cronJobsMigration: Migration = {
  version: 49,
  name: 'cron-job-schedules',
  sql: String.raw`
ALTER TABLE jobs ADD COLUMN cron_expression TEXT;
ALTER TABLE jobs ADD COLUMN cron_timezone TEXT;
`,
};

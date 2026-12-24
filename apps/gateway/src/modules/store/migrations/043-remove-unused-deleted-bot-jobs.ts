import type { Migration } from '../migration-runner.js';

export const removeUnusedDeletedBotJobsMigration: Migration = {
  version: 43,
  name: 'remove-unused-deleted-bot-jobs',
  sql: `
    DELETE FROM jobs WHERE bot_id IN (SELECT id FROM bots WHERE lifecycle_status='deleted')
      AND NOT EXISTS (SELECT 1 FROM job_runs WHERE job_id=jobs.id);
  `,
};

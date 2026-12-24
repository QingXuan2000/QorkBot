import type { Migration } from '../migration-runner.js';

// Keep the original path for audit and recovery while releasing its unique claim.
export const releaseDeletedWorkspacesMigration: Migration = {
  version: 48,
  name: 'release-deleted-workspaces',
  sql: `
    ALTER TABLE bots ADD COLUMN retained_workspace_path TEXT;
    UPDATE bots SET retained_workspace_path=workspace_path, workspace_path='deleted-bot:' || id
      WHERE lifecycle_status='deleted';
    DELETE FROM workspace_usage WHERE bot_id IN (SELECT id FROM bots WHERE lifecycle_status='deleted');
  `,
};

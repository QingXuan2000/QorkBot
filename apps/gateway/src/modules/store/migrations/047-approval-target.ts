import type { Migration } from '../migration-runner.js';

export const approvalTargetMigration: Migration = {
  version: 47,
  name: 'approval-target',
  sql: `ALTER TABLE approvals ADD COLUMN resolved_target_path TEXT;
    ALTER TABLE tool_permission_grants ADD COLUMN resolved_target_path TEXT;`,
};

import type { Migration } from '../migration-runner.js';

export const agentDelegationMigration: Migration = {
  version: 46,
  name: 'agent-delegation',
  sql: `ALTER TABLE model_invocations ADD COLUMN delegation_call_id TEXT REFERENCES tool_calls(id) ON DELETE RESTRICT;
    CREATE INDEX ix_model_invocations_delegation ON model_invocations(delegation_call_id,ordinal);`,
};

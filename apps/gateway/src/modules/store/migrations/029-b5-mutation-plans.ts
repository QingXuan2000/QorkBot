import type { Migration } from '../migration-runner.js';

export const b5MutationPlansMigration: Migration = {
  version: 29,
  name: 'b5-durable-mutation-plans',
  sql: String.raw`
CREATE TABLE execution_mutation_plans (
  execution_id TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  request_id TEXT NOT NULL CHECK (length(trim(request_id)) BETWEEN 1 AND 256),
  tool TEXT NOT NULL CHECK (tool IN ('write','edit')),
  relative_path TEXT NOT NULL CHECK (length(trim(relative_path)) BETWEEN 1 AND 4096
    AND substr(relative_path,1,1)<>'/' AND instr(relative_path,char(0))=0),
  target_identity_digest TEXT NOT NULL CHECK (length(target_identity_digest)=64 AND target_identity_digest NOT GLOB '*[^a-f0-9]*'),
  before_content_digest TEXT NOT NULL CHECK (before_content_digest='absent'
    OR (length(before_content_digest)=64 AND before_content_digest NOT GLOB '*[^a-f0-9]*')),
  before_metadata_digest TEXT CHECK (before_metadata_digest IS NULL
    OR (length(before_metadata_digest)=64 AND before_metadata_digest NOT GLOB '*[^a-f0-9]*')),
  after_content_digest TEXT NOT NULL CHECK (length(after_content_digest)=64 AND after_content_digest NOT GLOB '*[^a-f0-9]*'),
  after_metadata_digest TEXT CHECK (after_metadata_digest IS NULL
    OR (length(after_metadata_digest)=64 AND after_metadata_digest NOT GLOB '*[^a-f0-9]*')),
  protocol_version INTEGER NOT NULL CHECK (protocol_version > 0),
  plan_digest TEXT NOT NULL CHECK (length(plan_digest)=64 AND plan_digest NOT GLOB '*[^a-f0-9]*'),
  acknowledged_at INTEGER NOT NULL CHECK (acknowledged_at >= 0),
  UNIQUE (execution_id,tool_call_id),
  FOREIGN KEY (bot_id,tool_call_id) REFERENCES tool_calls(bot_id,id) ON DELETE RESTRICT,
  FOREIGN KEY (tool_call_id,execution_id) REFERENCES execution_instances(tool_call_id,id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX ix_execution_mutation_plans_tool_call ON execution_mutation_plans(tool_call_id,acknowledged_at);
CREATE TRIGGER trg_execution_mutation_plans_immutable_update
BEFORE UPDATE ON execution_mutation_plans
BEGIN
  SELECT RAISE(ABORT,'Execution Mutation Plan is immutable');
END;
CREATE TRIGGER trg_execution_mutation_plans_immutable_delete
BEFORE DELETE ON execution_mutation_plans
BEGIN
  SELECT RAISE(ABORT,'Execution Mutation Plan is retained');
END;
`,
};

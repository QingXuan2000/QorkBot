import type { Migration } from '../migration-runner.js';

export const toolPermissionGrantsMigration: Migration = {
  version: 45,
  name: 'tool-permission-grants',
  sql: String.raw`
CREATE TABLE tool_permission_grants (
  id TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE RESTRICT,
  context_version INTEGER NOT NULL,
  permission_profile_id TEXT NOT NULL REFERENCES permission_profiles(id) ON DELETE RESTRICT,
  tool_name TEXT NOT NULL,
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  scope TEXT NOT NULL CHECK(scope IN ('session','always')),
  approval_id TEXT NOT NULL REFERENCES approvals(id) ON DELETE RESTRICT,
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  created_at INTEGER NOT NULL,
  UNIQUE(bot_id,permission_profile_id,tool_name,request_digest,scope,context_version)
) STRICT;
CREATE INDEX ix_tool_permission_grants_lookup ON tool_permission_grants
  (bot_id,permission_profile_id,tool_name,request_digest,scope,context_version);
`,
};

import type { Migration } from '../migration-runner.js';

export const b2ApprovalsMigration: Migration = {
  version: 18,
  name: 'b2-durable-approvals',
  sql: String.raw`
CREATE TABLE approvals (
  id TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  requester_principal_id TEXT,
  approver_principal_id TEXT,
  permission_profile_id TEXT NOT NULL,
  permission_profile_version INTEGER NOT NULL CHECK (permission_profile_version > 0),
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 64),
  status TEXT NOT NULL CHECK (status IN ('pending','consumed','denied','expired','cancelled')),
  decision TEXT CHECK (decision IS NULL OR decision IN ('approved','denied','expired','cancelled')),
  decision_reason TEXT,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  deadline_at INTEGER NOT NULL CHECK (deadline_at > created_at),
  decided_at INTEGER,
  consumed_at INTEGER,
  CHECK (
    (status = 'pending' AND decision IS NULL AND approver_principal_id IS NULL AND decided_at IS NULL AND consumed_at IS NULL)
    OR (status = 'consumed' AND decision = 'approved' AND approver_principal_id IS NOT NULL AND decided_at IS NOT NULL AND consumed_at IS NOT NULL)
    OR (status = 'denied' AND decision = 'denied' AND approver_principal_id IS NOT NULL AND decided_at IS NOT NULL AND consumed_at IS NULL)
    OR (status = 'expired' AND decision = 'expired' AND approver_principal_id IS NULL AND decided_at IS NOT NULL AND consumed_at IS NULL)
    OR (status = 'cancelled' AND decision = 'cancelled' AND approver_principal_id IS NULL AND decided_at IS NOT NULL AND consumed_at IS NULL)
  ),
  CHECK ((decided_at IS NULL OR decided_at >= created_at) AND (consumed_at IS NULL OR consumed_at >= decided_at)),
  UNIQUE (bot_id,id),
  UNIQUE (tool_call_id),
  FOREIGN KEY (bot_id,run_id) REFERENCES runs(bot_id,id) ON DELETE RESTRICT,
  FOREIGN KEY (run_id,tool_call_id) REFERENCES tool_calls(run_id,id) ON DELETE RESTRICT,
  FOREIGN KEY (requester_principal_id) REFERENCES principals(id) ON DELETE RESTRICT,
  FOREIGN KEY (approver_principal_id) REFERENCES principals(id) ON DELETE RESTRICT,
  FOREIGN KEY (bot_id,permission_profile_id) REFERENCES permission_profiles(bot_id,id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX ix_approvals_bot_status_deadline ON approvals(bot_id,status,deadline_at,id);
CREATE INDEX ix_approvals_run_status ON approvals(run_id,status,created_at);
INSERT INTO approvals(id,bot_id,run_id,tool_call_id,requester_principal_id,permission_profile_id,permission_profile_version,
    request_digest,status,created_at,deadline_at)
  SELECT lower(hex(randomblob(16))),r.bot_id,r.id,t.id,
    (SELECT i.principal_id FROM idempotency_keys i WHERE i.operation='run.admit' AND i.response_reference=r.id ORDER BY i.created_at LIMIT 1),
    r.permission_profile_id,p.version,t.request_digest,'pending',
    CAST(json_extract(r.checkpoint,'$.updatedAt') AS INTEGER),CAST(json_extract(r.checkpoint,'$.approvalDeadlineAt') AS INTEGER)
  FROM runs r JOIN tool_calls t ON t.run_id=r.id AND t.status='awaiting_approval'
    JOIN permission_profiles p ON p.bot_id=r.bot_id AND p.id=r.permission_profile_id
  WHERE r.status='awaiting_approval' AND json_valid(r.checkpoint)
    AND CAST(json_extract(r.checkpoint,'$.approvalDeadlineAt') AS INTEGER) > CAST(json_extract(r.checkpoint,'$.updatedAt') AS INTEGER);
`,
};

import type { Migration } from '../migration-runner.js';

export const b1ExecutionInstancesMigration: Migration = {
  version: 19,
  name: 'b1-durable-execution-instances',
  sql: String.raw`
CREATE TABLE execution_instances (
  id TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL CHECK (purpose IN ('tool_attempt','reconciliation')),
  attempt_ordinal INTEGER NOT NULL CHECK (attempt_ordinal > 0),
  permission_profile_id TEXT NOT NULL,
  effective_profile TEXT NOT NULL CHECK (json_valid(effective_profile) AND json_type(effective_profile) = 'object'),
  effective_profile_digest TEXT NOT NULL CHECK (length(effective_profile_digest) = 64),
  anchor_identity TEXT NOT NULL CHECK (json_valid(anchor_identity) AND json_type(anchor_identity) = 'object'),
  anchor_key TEXT NOT NULL UNIQUE CHECK (length(trim(anchor_key)) > 0),
  launch_status TEXT NOT NULL CHECK (launch_status IN ('pending','issued','consumed','revoking','closed')),
  launch_authorization TEXT NOT NULL CHECK (json_valid(launch_authorization) AND json_type(launch_authorization) = 'object'
    AND json_extract(launch_authorization,'$.version') = 1
    AND json_extract(launch_authorization,'$.executionId') = id
    AND json_extract(launch_authorization,'$.requestId') = request_id
    AND json_extract(launch_authorization,'$.status') = launch_status
    AND length(json_extract(launch_authorization,'$.requestDigest')) = 64
    AND length(json_extract(launch_authorization,'$.permissionDigest')) = 64
    AND length(json_extract(launch_authorization,'$.sandboxProfileDigest')) = 64
    AND json_type(launch_authorization,'$.latestStartAt') = 'integer'
    AND json_type(launch_authorization,'$.executionDeadlineAt') = 'integer'
    AND json_extract(launch_authorization,'$.latestStartAt') < json_extract(launch_authorization,'$.executionDeadlineAt')
    AND json_extract(launch_authorization,'$.workerIdentity') = json_extract(anchor_identity,'$.workerIdentity')
    AND ((launch_status = 'pending' AND json_type(launch_authorization,'$.issuedAt') IS NULL
          AND json_type(launch_authorization,'$.consumedAt') IS NULL AND json_type(launch_authorization,'$.closedAt') IS NULL)
      OR (launch_status = 'issued' AND json_type(launch_authorization,'$.issuedAt') = 'integer'
          AND json_type(launch_authorization,'$.consumedAt') IS NULL AND json_type(launch_authorization,'$.closedAt') IS NULL)
      OR (launch_status = 'revoking' AND json_type(launch_authorization,'$.closedAt') IS NULL
          AND ((json_type(launch_authorization,'$.issuedAt') IS NULL AND json_type(launch_authorization,'$.consumedAt') IS NULL)
            OR (json_type(launch_authorization,'$.issuedAt') = 'integer'
              AND (json_type(launch_authorization,'$.consumedAt') IS NULL OR json_type(launch_authorization,'$.consumedAt') = 'integer'))))
      OR (launch_status = 'consumed' AND json_type(launch_authorization,'$.issuedAt') = 'integer'
          AND json_type(launch_authorization,'$.consumedAt') = 'integer' AND json_type(launch_authorization,'$.closedAt') IS NULL)
      OR (launch_status = 'closed' AND json_type(launch_authorization,'$.closedAt') = 'integer'))),
  lifecycle_status TEXT NOT NULL CHECK (lifecycle_status IN ('registered','preparing','prepared','launching','active','stopping','stopped','not_started','unknown','manual_review')),
  start_status TEXT NOT NULL CHECK (start_status IN ('not_started','started','unknown')),
  process_status TEXT NOT NULL CHECK (process_status IN ('not_applicable','active','stopped','unknown')),
  outcome TEXT NOT NULL CHECK (outcome IN ('pending','not_started','succeeded','failed','cancelled','unknown')),
  effect_status TEXT NOT NULL CHECK (effect_status IN ('none','confirmed','possible','unknown')),
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  content_trust TEXT NOT NULL CHECK (content_trust IN ('trusted','untrusted','mixed','unknown')),
  provenance TEXT NOT NULL CHECK (json_valid(provenance) AND json_type(provenance) = 'array'),
  registered_at INTEGER NOT NULL CHECK (registered_at >= 0),
  dispatched_at INTEGER,
  started_at INTEGER,
  stopped_at INTEGER,
  CHECK (dispatched_at IS NULL OR dispatched_at >= registered_at),
  CHECK (started_at IS NULL OR started_at >= registered_at),
  CHECK (stopped_at IS NULL OR stopped_at >= registered_at),
  CHECK (outcome <> 'not_started' OR (start_status = 'not_started' AND effect_status = 'none' AND launch_status = 'closed')),
  CHECK (outcome NOT IN ('succeeded','failed','cancelled') OR start_status = 'started'),
  CHECK (lifecycle_status <> 'stopped' OR (process_status = 'stopped' AND start_status IN ('started','unknown') AND outcome NOT IN ('pending','not_started') AND launch_status = 'closed')),
  CHECK (lifecycle_status <> 'not_started' OR (start_status = 'not_started' AND process_status IN ('not_applicable','stopped') AND outcome = 'not_started' AND effect_status = 'none' AND launch_status = 'closed')),
  UNIQUE (tool_call_id,id),
  UNIQUE (tool_call_id,purpose,attempt_ordinal),
  FOREIGN KEY (bot_id,tool_call_id) REFERENCES tool_calls(bot_id,id) ON DELETE RESTRICT,
  FOREIGN KEY (bot_id,permission_profile_id) REFERENCES permission_profiles(bot_id,id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX ix_execution_instances_bot_lifecycle ON execution_instances(bot_id,lifecycle_status,registered_at,id);
CREATE INDEX ix_execution_instances_launch_status ON execution_instances(launch_status,registered_at,id);

CREATE TRIGGER trg_execution_request_binding
BEFORE INSERT ON execution_instances
WHEN NOT EXISTS (
  SELECT 1 FROM tool_calls t
  WHERE t.id=NEW.tool_call_id AND t.bot_id=NEW.bot_id
    AND t.request_digest=json_extract(NEW.launch_authorization,'$.requestDigest')
)
BEGIN
  SELECT RAISE(ABORT,'Execution request digest must match its Tool Call');
END;

CREATE TABLE execution_evidence (
  id TEXT PRIMARY KEY NOT NULL,
  execution_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('gateway','worker','supervisor','engine','recovery')),
  evidence_type TEXT NOT NULL CHECK (length(trim(evidence_type)) > 0),
  payload TEXT NOT NULL CHECK (json_valid(payload) AND json_type(payload) = 'object'),
  digest TEXT NOT NULL CHECK (length(digest) = 64),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  FOREIGN KEY (execution_id) REFERENCES execution_instances(id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX ix_execution_evidence_execution ON execution_evidence(execution_id,created_at,id);

CREATE TRIGGER trg_tool_current_execution_owned
BEFORE UPDATE OF current_execution_id ON tool_calls
WHEN NEW.current_execution_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM execution_instances e
  WHERE e.id=NEW.current_execution_id AND e.bot_id=NEW.bot_id AND e.tool_call_id=NEW.id
)
BEGIN
  SELECT RAISE(ABORT,'current execution must belong to the same Tool Call');
END;
CREATE TRIGGER trg_tool_selected_execution_owned
BEFORE UPDATE OF selected_execution_id ON tool_calls
WHEN NEW.selected_execution_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM execution_instances e
  WHERE e.id=NEW.selected_execution_id AND e.bot_id=NEW.bot_id AND e.tool_call_id=NEW.id
)
BEGIN
  SELECT RAISE(ABORT,'selected execution must belong to the same Tool Call');
END;

CREATE TRIGGER trg_execution_launch_transition
BEFORE UPDATE OF launch_status ON execution_instances
WHEN NOT (
  NEW.launch_status = OLD.launch_status
  OR (OLD.launch_status = 'pending' AND NEW.launch_status IN ('issued','revoking','closed'))
  OR (OLD.launch_status = 'issued' AND NEW.launch_status IN ('consumed','revoking','closed'))
  OR (OLD.launch_status = 'consumed' AND NEW.launch_status IN ('revoking','closed'))
  OR (OLD.launch_status = 'revoking' AND NEW.launch_status = 'closed')
)
BEGIN
  SELECT RAISE(ABORT,'invalid Launch Authorization state transition');
END;

CREATE TRIGGER trg_execution_lifecycle_transition
BEFORE UPDATE OF lifecycle_status ON execution_instances
WHEN NOT (
  NEW.lifecycle_status = OLD.lifecycle_status
  OR (OLD.lifecycle_status = 'registered' AND NEW.lifecycle_status IN ('preparing','not_started','unknown','manual_review'))
  OR (OLD.lifecycle_status = 'preparing' AND NEW.lifecycle_status IN ('prepared','not_started','unknown','manual_review'))
  OR (OLD.lifecycle_status = 'prepared' AND NEW.lifecycle_status IN ('launching','not_started','unknown','manual_review'))
  OR (OLD.lifecycle_status = 'launching' AND NEW.lifecycle_status IN ('active','stopped','not_started','unknown','manual_review'))
  OR (OLD.lifecycle_status = 'active' AND NEW.lifecycle_status IN ('stopping','stopped','unknown','manual_review'))
  OR (OLD.lifecycle_status = 'stopping' AND NEW.lifecycle_status IN ('stopped','unknown','manual_review'))
  OR (OLD.lifecycle_status = 'unknown' AND NEW.lifecycle_status IN ('stopped','not_started','manual_review'))
  OR (OLD.lifecycle_status = 'manual_review' AND NEW.lifecycle_status IN ('unknown','stopped','not_started'))
)
BEGIN
  SELECT RAISE(ABORT,'invalid Execution lifecycle transition');
END;

CREATE TRIGGER trg_execution_launch_payload_immutable
BEFORE UPDATE OF launch_authorization ON execution_instances
WHEN json_extract(NEW.launch_authorization,'$.version') <> json_extract(OLD.launch_authorization,'$.version')
  OR json_extract(NEW.launch_authorization,'$.executionId') <> OLD.id
  OR json_extract(NEW.launch_authorization,'$.requestId') <> OLD.request_id
  OR json_extract(NEW.launch_authorization,'$.workerIdentity') <> json_extract(OLD.launch_authorization,'$.workerIdentity')
  OR json_extract(NEW.launch_authorization,'$.requestDigest') <> json_extract(OLD.launch_authorization,'$.requestDigest')
  OR json_extract(NEW.launch_authorization,'$.permissionDigest') <> json_extract(OLD.launch_authorization,'$.permissionDigest')
  OR json_extract(NEW.launch_authorization,'$.sandboxProfileDigest') <> json_extract(OLD.launch_authorization,'$.sandboxProfileDigest')
  OR json_extract(NEW.launch_authorization,'$.latestStartAt') <> json_extract(OLD.launch_authorization,'$.latestStartAt')
  OR json_extract(NEW.launch_authorization,'$.executionDeadlineAt') <> json_extract(OLD.launch_authorization,'$.executionDeadlineAt')
  OR json_extract(NEW.launch_authorization,'$.status') <> NEW.launch_status
BEGIN
  SELECT RAISE(ABORT,'Launch Authorization claims are immutable');
END;

CREATE TRIGGER trg_execution_anchor_immutable
BEFORE UPDATE OF id,bot_id,tool_call_id,request_id,purpose,attempt_ordinal,permission_profile_id,effective_profile,
  effective_profile_digest,anchor_identity,anchor_key,registered_at ON execution_instances
BEGIN
  SELECT RAISE(ABORT,'Execution Anchor identity is immutable');
END;

CREATE TRIGGER trg_execution_evidence_immutable_update
BEFORE UPDATE ON execution_evidence
BEGIN
  SELECT RAISE(ABORT,'Execution evidence is immutable');
END;
CREATE TRIGGER trg_execution_evidence_immutable_delete
BEFORE DELETE ON execution_evidence
BEGIN
  SELECT RAISE(ABORT,'Execution evidence is retained');
END;
`,
};

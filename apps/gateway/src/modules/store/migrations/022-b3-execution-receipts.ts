import type { Migration } from '../migration-runner.js';

export const b3ExecutionReceiptsMigration: Migration = {
  version: 22,
  name: 'b3-signed-execution-receipts',
  sql: String.raw`
CREATE TABLE execution_receipts (
  execution_id TEXT PRIMARY KEY NOT NULL,
  receipt_digest TEXT NOT NULL UNIQUE CHECK (length(receipt_digest) = 64),
  payload TEXT NOT NULL CHECK (json_valid(payload) AND json_type(payload) = 'object'),
  signature TEXT NOT NULL CHECK (length(trim(signature)) > 0),
  imported_at INTEGER NOT NULL CHECK (imported_at >= 0),
  adopted_at INTEGER,
  spool_deleted_at INTEGER,
  CHECK (adopted_at IS NULL OR adopted_at >= imported_at),
  CHECK (spool_deleted_at IS NULL OR (adopted_at IS NOT NULL AND spool_deleted_at >= adopted_at)),
  FOREIGN KEY (execution_id) REFERENCES execution_instances(id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX ix_execution_receipts_pending_adoption ON execution_receipts(adopted_at,imported_at,execution_id);
CREATE TRIGGER trg_execution_receipts_immutable
BEFORE UPDATE OF execution_id,receipt_digest,payload,signature,imported_at ON execution_receipts
BEGIN
  SELECT RAISE(ABORT,'Execution Receipt contents are immutable');
END;
CREATE TRIGGER trg_execution_receipts_no_delete
BEFORE DELETE ON execution_receipts
BEGIN
  SELECT RAISE(ABORT,'Execution Receipt audit record is retained');
END;
CREATE TRIGGER trg_execution_receipts_adoption_order
BEFORE UPDATE OF adopted_at,spool_deleted_at ON execution_receipts
WHEN (OLD.adopted_at IS NOT NULL AND NEW.adopted_at IS NOT OLD.adopted_at)
  OR (OLD.spool_deleted_at IS NOT NULL AND NEW.spool_deleted_at IS NOT OLD.spool_deleted_at)
  OR (NEW.spool_deleted_at IS NOT NULL AND NEW.adopted_at IS NULL)
BEGIN
  SELECT RAISE(ABORT,'Execution Receipt adoption and spool deletion are monotonic');
END;
CREATE TRIGGER trg_execution_receipts_adoption_requires_selection
BEFORE UPDATE OF adopted_at ON execution_receipts
WHEN OLD.adopted_at IS NULL AND NEW.adopted_at IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM execution_instances e
  JOIN tool_calls t ON t.id=e.tool_call_id AND t.bot_id=e.bot_id
  JOIN runs r ON r.id=t.run_id AND r.bot_id=t.bot_id
  WHERE e.id=NEW.execution_id AND e.lifecycle_status='stopped' AND e.launch_status='closed'
    AND e.start_status='started' AND e.process_status='stopped' AND e.outcome='succeeded' AND e.effect_status='none'
    AND t.current_execution_id IS NULL AND t.selected_execution_id=e.id AND t.status='succeeded'
    AND r.status='running' AND r.cancellation_intent IS NULL
)
BEGIN
  SELECT RAISE(ABORT,'Execution Receipt may be adopted only after safe result selection');
END;
`,
};

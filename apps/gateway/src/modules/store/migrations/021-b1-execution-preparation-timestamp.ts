import type { Migration } from '../migration-runner.js';

export const b1ExecutionPreparationTimestampMigration: Migration = {
  version: 21,
  name: 'b1-execution-preparation-timestamp',
  sql: String.raw`
ALTER TABLE execution_instances ADD COLUMN preparation_started_at INTEGER
  CHECK (preparation_started_at IS NULL OR preparation_started_at >= registered_at);

UPDATE execution_instances SET preparation_started_at=registered_at
  WHERE lifecycle_status IN ('preparing','prepared','launching','active','stopping','stopped');

CREATE TRIGGER trg_execution_preparation_timestamp
BEFORE UPDATE OF lifecycle_status,preparation_started_at ON execution_instances
WHEN (NEW.lifecycle_status IN ('preparing','prepared','launching','active','stopping','stopped')
      AND NEW.preparation_started_at IS NULL)
  OR (OLD.preparation_started_at IS NOT NULL AND NEW.preparation_started_at IS NOT OLD.preparation_started_at)
  OR (OLD.preparation_started_at IS NULL AND NEW.preparation_started_at IS NOT NULL
      AND (OLD.lifecycle_status <> 'registered' OR NEW.lifecycle_status <> 'preparing'))
BEGIN
  SELECT RAISE(ABORT,'Execution preparation timestamp is required and immutable');
END;
`,
};

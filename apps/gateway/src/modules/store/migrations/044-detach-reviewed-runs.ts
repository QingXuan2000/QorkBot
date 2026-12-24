import type { Migration } from '../migration-runner.js';

export const detachReviewedRunsMigration: Migration = {
  version: 44,
  name: 'detach-reviewed-runs',
  sql: String.raw`
    DROP INDEX uq_runs_owned_bot;
    CREATE UNIQUE INDEX uq_runs_owned_bot ON runs(bot_id)
      WHERE status IN ('running','awaiting_approval','cancelling','recovering');
    INSERT INTO events(bot_id,run_id,type,payload,created_at)
      SELECT id,active_run_id,'run.ownership_released', '{"reason":"manual_review_detached"}',unixepoch()*1000
      FROM bots WHERE active_run_id IN (SELECT id FROM runs WHERE status='manual_review');
    UPDATE bots SET active_run_id=NULL,updated_at=max(updated_at,unixepoch()*1000)
      WHERE active_run_id IN (SELECT id FROM runs WHERE status='manual_review');
    DELETE FROM run_storage_reservations WHERE run_id IN (SELECT id FROM runs WHERE status='manual_review');
    DELETE FROM workspace_storage_reservations WHERE run_id IN (SELECT id FROM runs WHERE status='manual_review');

    DROP TRIGGER trg_execution_receipts_adoption_requires_selection;
    CREATE TRIGGER trg_execution_receipts_adoption_requires_selection
    BEFORE UPDATE OF adopted_at ON execution_receipts
    WHEN OLD.adopted_at IS NULL AND NEW.adopted_at IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM execution_instances e
      JOIN tool_calls t ON t.id=e.tool_call_id AND t.bot_id=e.bot_id
      JOIN runs r ON r.id=t.run_id AND r.bot_id=t.bot_id
      JOIN execution_receipts receipt ON receipt.execution_id=e.id
      WHERE e.id=NEW.execution_id AND e.lifecycle_status='stopped' AND e.launch_status='closed'
        AND e.start_status='started' AND e.process_status='stopped'
        AND t.current_execution_id IS NULL AND t.selected_execution_id=e.id
        AND r.status='running' AND r.cancellation_intent IS NULL
        AND (
          (e.outcome='failed' AND e.effect_status='none' AND t.status='failed'
            AND t.idempotency_class='read_only' AND t.tool_name IN ('read','stat','list','glob','grep','bash'))
          OR (e.outcome='succeeded' AND t.status='succeeded' AND (
            (e.effect_status='none' AND t.idempotency_class='read_only')
            OR (e.effect_status='none' AND t.idempotency_class='conditional_idempotent'
              AND t.tool_name IN ('write','edit')
              AND json_extract(receipt.payload,'$.effectStatus')='none'
              AND json_extract(receipt.payload,'$.result.noOp')=1
              AND json_extract(receipt.payload,'$.result.path')=json_extract(t.arguments,'$.path'))
            OR (e.effect_status='confirmed' AND t.idempotency_class='conditional_idempotent'
              AND t.tool_name IN ('write','edit') AND EXISTS (
                SELECT 1 FROM execution_mutation_plans plan
                WHERE plan.execution_id=e.id AND plan.bot_id=e.bot_id AND plan.tool_call_id=t.id
                  AND json_extract(receipt.payload,'$.result.planDigest')=plan.plan_digest
                  AND json_extract(receipt.payload,'$.result.receipt.appliedMarker')=1
              ))
          ))
        )
    )
    BEGIN
      SELECT RAISE(ABORT,'Execution Receipt may be adopted only after safe result selection');
    END;
  `,
};

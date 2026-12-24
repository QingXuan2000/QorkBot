import type { Migration } from '../migration-runner.js';

export const memoryWorkIndexesMigration: Migration = {
  version: 50,
  name: 'memory-work-indexes',
  sql: `
    CREATE INDEX ix_runs_memory_extraction_due ON runs(updated_at,id)
      WHERE status='completed' AND trigger_type='interactive';
    CREATE INDEX ix_local_memory_extractions_state_bot ON local_memory_extractions(state,bot_id);
  `,
};

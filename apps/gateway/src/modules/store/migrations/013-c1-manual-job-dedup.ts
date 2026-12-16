import type { Migration } from '../migration-runner.js';

export const c1ManualJobDedupMigration: Migration = {
  version: 13,
  name: 'c1-manual-job-idempotency',
  sql: String.raw`
ALTER TABLE job_runs ADD COLUMN manual_principal_id TEXT REFERENCES principals(id) ON DELETE RESTRICT;
ALTER TABLE job_runs ADD COLUMN manual_idempotency_digest TEXT CHECK (manual_idempotency_digest IS NULL OR length(manual_idempotency_digest)=64);
ALTER TABLE job_runs ADD COLUMN request_digest TEXT CHECK (request_digest IS NULL OR length(request_digest)=64);
CREATE UNIQUE INDEX uq_job_runs_manual_idempotency
ON job_runs(job_id,manual_principal_id,manual_idempotency_digest)
WHERE manual_principal_id IS NOT NULL;
`,
};

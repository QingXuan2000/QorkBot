import type { Migration } from '../migration-runner.js';

export const b1SupervisorEvidenceSignaturesMigration: Migration = {
  version: 20,
  name: 'b1-supervisor-evidence-signatures',
  sql: String.raw`
ALTER TABLE execution_evidence ADD COLUMN signature TEXT;
`,
};

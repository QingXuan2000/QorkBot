import type { Migration } from '../migration-runner.js';

export const s7OperationalAlertIndexesMigration: Migration = {
  version: 35,
  name: 's7-operational-alert-scan-indexes',
  sql: String.raw`
CREATE INDEX idx_model_invocations_alert_scan ON model_invocations(id, run_id)
  WHERE status='unknown' OR transport_status='unknown';
CREATE INDEX idx_usage_alert_scan ON usage(invocation_id)
  WHERE usage_status='unknown' OR cost_status='unknown';
`,
};

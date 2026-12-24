import type { Migration } from '../migration-runner.js';

export const modelBudgetPeriodsMigration: Migration = {
  version: 38,
  name: 'model-monthly-reservation-budget',
  sql: String.raw`
CREATE TABLE model_budget_periods (
  period TEXT PRIMARY KEY NOT NULL,
  reserved_micros INTEGER NOT NULL CHECK (reserved_micros >= 0 AND reserved_micros <= 9007199254740991)
);
INSERT INTO model_budget_periods(period,reserved_micros)
SELECT strftime('%Y-%m',created_at/1000,'unixepoch'),SUM(reserved_micros)
FROM model_attempts WHERE reserved_micros > 0
GROUP BY strftime('%Y-%m',created_at/1000,'unixepoch');
`,
};

import type { Migration } from '../migration-runner.js';

export const p0ChannelRateLimitStateMigration: Migration = {
  version: 24,
  name: 'p0-channel-rate-limit-health-state',
  sql: String.raw`
ALTER TABLE channel_health RENAME TO channel_health_v23;
CREATE TABLE channel_health (
  channel_id TEXT PRIMARY KEY NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('healthy','degraded','rate_limited','unhealthy','unknown')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  cooldown_until INTEGER,
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE RESTRICT
) STRICT;
INSERT INTO channel_health(channel_id,state,consecutive_failures,cooldown_until,last_error,updated_at)
  SELECT channel_id,state,consecutive_failures,cooldown_until,last_error,updated_at FROM channel_health_v23;
DROP TABLE channel_health_v23;
`,
};

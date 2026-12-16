import type { Migration } from '../migration-runner.js';

export const a3BotMemoryMigration: Migration = {
  version: 2,
  name: 'bot-configuration-and-memory',
  sql: String.raw`
ALTER TABLE bots ADD COLUMN config_revision INTEGER NOT NULL DEFAULT 1 CHECK (config_revision > 0);
ALTER TABLE bots ADD COLUMN soul TEXT NOT NULL DEFAULT '';
ALTER TABLE bots ADD COLUMN soul_revision INTEGER NOT NULL DEFAULT 1 CHECK (soul_revision > 0);

CREATE TABLE memory_entries (
  id TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL,
  memory_key TEXT NOT NULL CHECK (length(trim(memory_key)) > 0),
  revision INTEGER NOT NULL CHECK (revision > 0),
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  content_trust TEXT NOT NULL CHECK (content_trust IN ('trusted', 'untrusted', 'mixed', 'unknown')),
  instruction_authority TEXT NOT NULL CHECK (instruction_authority IN ('authorized_user', 'data')),
  provenance TEXT NOT NULL CHECK (json_valid(provenance) AND json_type(provenance) = 'array'),
  status TEXT NOT NULL CHECK (status IN ('active', 'deleted')),
  is_current INTEGER NOT NULL CHECK (is_current IN (0, 1)),
  created_at INTEGER NOT NULL,
  UNIQUE (bot_id, memory_key, revision),
  FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE RESTRICT
) STRICT;
CREATE UNIQUE INDEX uq_memory_current ON memory_entries(bot_id, memory_key) WHERE is_current = 1;
CREATE INDEX ix_memory_bot_active ON memory_entries(bot_id, memory_key, revision DESC) WHERE is_current = 1 AND status = 'active';

CREATE TABLE global_memory_entries (
  id TEXT PRIMARY KEY NOT NULL,
  memory_key TEXT NOT NULL CHECK (length(trim(memory_key)) > 0),
  revision INTEGER NOT NULL CHECK (revision > 0),
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  content_trust TEXT NOT NULL CHECK (content_trust IN ('trusted', 'untrusted', 'mixed', 'unknown')),
  instruction_authority TEXT NOT NULL CHECK (instruction_authority IN ('authorized_user', 'data')),
  provenance TEXT NOT NULL CHECK (json_valid(provenance) AND json_type(provenance) = 'array'),
  status TEXT NOT NULL CHECK (status IN ('active', 'deleted')),
  is_current INTEGER NOT NULL CHECK (is_current IN (0, 1)),
  created_at INTEGER NOT NULL,
  UNIQUE (memory_key, revision)
) STRICT;
CREATE UNIQUE INDEX uq_global_memory_current ON global_memory_entries(memory_key) WHERE is_current = 1;
CREATE INDEX ix_global_memory_active ON global_memory_entries(memory_key, revision DESC) WHERE is_current = 1 AND status = 'active';
`,
};


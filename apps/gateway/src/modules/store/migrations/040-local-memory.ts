import type { Migration } from '../migration-runner.js';

export const localMemoryMigration: Migration = {
  version: 40,
  name: 'local-memory-pipeline',
  sql: `
    CREATE TABLE local_memory_calls (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id),
      reserved_micros INTEGER NOT NULL, status TEXT NOT NULL,
      usage_json TEXT, created_at INTEGER NOT NULL
    );
    CREATE TABLE local_memory_extractions (
      run_id TEXT PRIMARY KEY REFERENCES runs(id),
      bot_id TEXT NOT NULL REFERENCES bots(id),
      state TEXT NOT NULL DEFAULT 'pending',
      extraction TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE local_memory_summaries (
      bot_id TEXT PRIMARY KEY REFERENCES bots(id),
      revision INTEGER NOT NULL,
      summary TEXT NOT NULL,
      document TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `,
};

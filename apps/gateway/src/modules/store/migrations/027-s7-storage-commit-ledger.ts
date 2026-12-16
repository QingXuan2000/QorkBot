import type { Migration } from '../migration-runner.js';

export const s7StorageCommitLedgerMigration: Migration = {
  version: 27,
  name: 's7-storage-writer-commit-ledger',
  sql: String.raw`
CREATE TABLE storage_commit_ledger (
  operation_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(operation_id)) BETWEEN 1 AND 128),
  operation TEXT NOT NULL CHECK (length(trim(operation)) BETWEEN 1 AND 128),
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64 AND payload_sha256 NOT GLOB '*[^a-f0-9]*'),
  result_json TEXT NOT NULL CHECK (length(CAST(result_json AS BLOB)) <= 65536),
  data_epoch TEXT,
  event_id INTEGER CHECK (event_id IS NULL OR event_id > 0),
  committed_at INTEGER NOT NULL CHECK (committed_at >= 0),
  CHECK ((data_epoch IS NULL) = (event_id IS NULL))
) STRICT;
CREATE INDEX storage_commit_ledger_committed_at ON storage_commit_ledger(committed_at);
`,
};

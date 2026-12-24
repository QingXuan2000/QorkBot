import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

type Database = DatabaseSync;

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const migrationLedgerSql = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY CHECK (version > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  checksum TEXT NOT NULL CHECK (length(checksum) = 64),
  applied_at INTEGER NOT NULL
) STRICT;
`;

export function migrationChecksum(migration: Migration): string {
  return createHash('sha256').update(`${migration.name}\n${migration.sql}`).digest('hex');
}

export function applyMigrations(database: Database, migrations: readonly Migration[]): void {
  const ordered = [...migrations].sort((a, b) => a.version - b.version);
  ordered.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new Error(`Migration versions must be contiguous from 1; found ${migration.version} at index ${index}.`);
    }
    if (!migration.name.trim()) throw new Error(`Migration ${migration.version} must have a name.`);
  });

  database.exec(migrationLedgerSql);
  const applied = database.prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version').all() as Array<{
    version: number;
    name: string;
    checksum: string;
  }>;
  const known = new Map(ordered.map((migration) => [migration.version, migration]));
  for (const [index, row] of applied.entries()) {
    const migration = known.get(row.version);
    if (!migration) throw new Error(`Database contains unknown migration version ${row.version}.`);
    if (row.version !== index + 1) {
      throw new Error(`Migration ledger is missing version ${index + 1} before version ${row.version}.`);
    }
    const checksum = migrationChecksum(migration);
    // v44 originally rounded the clock down to seconds when detaching a Run.
    // Accept its exact historical checksum for databases that already applied it.
    const priorV44 = row.version === 44 && migration.name === 'detach-reviewed-runs'
      && row.checksum === '9ff849dfa0c35e1f22d9e1aabc1a195877ad85cbb29b6571dd0214dedd8bb658';
    if (row.name !== migration.name || row.checksum !== checksum && !priorV44) {
      throw new Error(`Migration checksum mismatch for version ${row.version} (${row.name}).`);
    }
  }

  const appliedVersions = new Set(applied.map((row) => row.version));
  const record = database.prepare(
    'INSERT INTO schema_migrations(version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
  );
  for (const migration of ordered) {
    if (appliedVersions.has(migration.version)) continue;
    database.exec('BEGIN IMMEDIATE');
    try {
      database.exec(migration.sql);
      record.run(migration.version, migration.name, migrationChecksum(migration), Date.now());
      database.exec('COMMIT');
    } catch (error) {
      if (database.isTransaction) database.exec('ROLLBACK');
      throw error;
    }
  }
}

import { DatabaseSync } from 'node:sqlite';
import { applyMigrations } from '../../src/modules/store/migration-runner.ts';
import { readFileSync } from 'node:fs';
import { writeSync } from 'node:fs';

const [path, timing] = process.argv.slice(2);
const migrations = JSON.parse(readFileSync(0, 'utf8'));
if (!['BEFORE', 'AFTER', 'COMMITTED'].includes(timing)) throw new Error('Invalid crash timing');
const db = new DatabaseSync(path);
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
db.function('interrupt_migration', version => {
  writeSync(1, String(version));
  process.kill(process.pid, 'SIGKILL');
});
if (timing !== 'COMMITTED') db.exec(`CREATE TEMP TRIGGER interrupt_ledger ${timing} INSERT ON schema_migrations
  BEGIN SELECT interrupt_migration(NEW.version); END`);
applyMigrations(db, migrations);
if (timing === 'COMMITTED') {
  writeSync(1, String(db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version));
  process.kill(process.pid, 'SIGKILL');
}
throw new Error('Migration did not reach ledger insertion');

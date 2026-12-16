import { DatabaseSync } from 'node:sqlite';
import { persistExecutionMutationPlan } from '../../src/modules/execution/mutation-journal.ts';
import { readFileSync, writeSync } from 'node:fs';

const [path, timing] = process.argv.slice(2);
const input = JSON.parse(readFileSync(0, 'utf8'));
const db = new DatabaseSync(path);
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
db.function('interrupt_mutation', () => {
  writeSync(1, timing);
  process.kill(process.pid, 'SIGKILL');
});
if (timing !== 'COMMITTED') db.exec(`CREATE TEMP TRIGGER interrupt_mutation ${timing} INSERT ON execution_mutation_plans
  BEGIN SELECT interrupt_mutation(); END`);
db.exec('BEGIN IMMEDIATE');
persistExecutionMutationPlan(db, input);
if (timing === 'COMMITTED') {
  db.exec('COMMIT');
  writeSync(1, timing);
  process.kill(process.pid, 'SIGKILL');
}
throw new Error('Mutation transaction did not reach requested interrupt');

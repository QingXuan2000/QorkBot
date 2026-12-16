import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { Database, backup as nodeBackup } from 'node:sqlite';
const betterEntry = process.env.QORKBOT_BETTER_SQLITE3_ENTRY;
if (!betterEntry) throw new Error('Set QORKBOT_BETTER_SQLITE3_ENTRY to the installed better-sqlite3/lib/index.js path.');
const BetterModule = await import(pathToFileURL(resolve(betterEntry)).href);
const Better = BetterModule.default ?? BetterModule;
const names = Array.from({ length: 26 }, (_, i) => `table_${String(i + 1).padStart(2, '0')}`);
const ddl = `CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL) STRICT;\n${names.map((name) => `CREATE TABLE ${name}(id INTEGER PRIMARY KEY, value TEXT NOT NULL) STRICT;`).join('\n')}`;
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function runDriver(name, open, openReadOnly, backup) {
  console.log(`benchmarking ${name}`);
  const timings = { migration: [], tx: [], backup: [], loopLag: [], busy: [] };
  const backupErrors = [];
  const backupCounts = [];
  let sqliteVersion;
  for (let round = 0; round < 5; round++) {
    const dir = await mkdtemp(join(tmpdir(), `qorkbot-${name}-`));
    const path = join(dir, 'source.db');
    const db = open(path, 3_000);
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;');
    const journal = db.prepare('PRAGMA journal_mode=WAL').get();
    if (String(Object.values(journal)[0]).toLowerCase() !== 'wal') throw new Error(`${name}: WAL was not enabled`);
    sqliteVersion = Object.values(db.prepare('SELECT sqlite_version() AS version').get())[0];

    let start = performance.now();
    db.exec('BEGIN IMMEDIATE');
    db.exec(ddl);
    db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(1, 'fixture-checksum', Date.now());
    db.exec('COMMIT');
    timings.migration.push(performance.now() - start);

    const insert = db.prepare(`INSERT INTO ${names[0]}(value) VALUES (?)`);
    start = performance.now();
    db.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < 20_000; i++) insert.run(`value-${i}`);
    db.exec('COMMIT');
    timings.tx.push(performance.now() - start);

    start = performance.now();
    const backupSource = openReadOnly(path, 3_000);
    const backupPromise = backup(backupSource, join(dir, 'backup.db'));
    db.exec('BEGIN IMMEDIATE');
    for (let i = 20_000; i < 20_100; i++) insert.run(`during-backup-${i}`);
    db.exec('COMMIT');
    try { await backupPromise; } catch (error) { backupErrors.push(`${error.code ?? 'ERR'}: ${error.message}`); }
    backupSource.close();
    timings.backup.push(performance.now() - start);
    try {
      const copy = open(join(dir, 'backup.db'), 3_000);
      const copyCount = Number(Object.values(copy.prepare(`SELECT count(*) AS count FROM ${names[0]}`).get())[0]);
      backupCounts.push(copyCount);
      copy.close();
    } catch (error) { backupErrors.push(`backup verification: ${error.message}`); }

    db.close();
    const reopened = open(path, 3_000);
    const reopenCount = Number(Object.values(reopened.prepare(`SELECT count(*) AS count FROM ${names[0]}`).get())[0]);
    if (reopenCount !== 20_100) throw new Error(`${name}: restart row count ${reopenCount}`);
    const contender = open(path, 100);
    contender.exec('PRAGMA busy_timeout=100');
    reopened.exec('BEGIN IMMEDIATE');
    start = performance.now();
    let busy = false;
    try { contender.prepare(`INSERT INTO ${names[0]}(value) VALUES (?)`).run('busy-probe'); }
    catch (error) { busy = String(error).includes('BUSY') || String(error).includes('locked'); }
    timings.busy.push(performance.now() - start);
    if (!busy) throw new Error(`${name}: second writer was not bounded by SQLITE_BUSY`);
    reopened.exec('ROLLBACK');
    contender.close();
    reopened.close();
    await rm(dir, { recursive: true, force: true });
  }

  const dir = await mkdtemp(join(tmpdir(), `qorkbot-${name}-lag-`));
  const db = open(join(dir, 'lag.db'), 3_000);
  db.exec('CREATE TABLE probe(id INTEGER PRIMARY KEY, value TEXT NOT NULL) STRICT');
  const insert = db.prepare('INSERT INTO probe(value) VALUES (?)');
  let tickAt = 0;
  const started = performance.now();
  setTimeout(() => { tickAt = performance.now(); }, 0);
  db.exec('BEGIN IMMEDIATE');
  for (let i = 0; i < 30_000; i++) insert.run(`v-${i}`);
  db.exec('COMMIT');
  while (!tickAt) await new Promise((resolve) => setImmediate(resolve));
  timings.loopLag.push(tickAt - started);
  db.close();
  await rm(dir, { recursive: true, force: true });

  return {
    driver: name,
    sqliteVersion,
    iterations: 5,
    onlineBackupErrors: backupErrors,
    onlineBackupRowCounts: backupCounts,
    median: {
      migration26TablesMs: median(timings.migration),
      transaction20kRowsMs: median(timings.tx),
      onlineBackup20100RowsMs: median(timings.backup),
      eventLoopDelay30kSyncWritesMs: median(timings.loopLag),
      boundedBusyWaitMs: median(timings.busy),
    },
  };
}

const results = [];
results.push(await runDriver('node:sqlite', (path) => new Database(path), (path, timeout) => new Database(path, { readOnly: true, timeout }), (db, destination) => nodeBackup(db, destination, { rate: 100 })));
results.push(await runDriver('better-sqlite3', (path) => new Better(path), (path, timeout) => new Better(path, { readonly: true, fileMustExist: true, timeout }), (db, destination) => db.backup(destination, { progress: () => 100 })));
console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, results }, null, 2));

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, migrationChecksum, type Migration } from '../src/modules/store/migration-runner.js';
import { assertOwnershipInvariant, GatewayStore, OwnershipInvariantError } from '../src/modules/store/sqlite-store.js';
import { p0TableInventory } from '../src/modules/store/table-inventory.js';
import { gatewayMigrations } from '../src/modules/store/migrations/index.js';

let dataDir: string;
let store: GatewayStore | undefined;
const CURRENT_SCHEMA_VERSION = Math.max(...gatewayMigrations.map((migration) => migration.version));

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-store-'));
});

afterEach(async () => {
  store?.close();
  store = undefined;
  await rm(dataDir, { recursive: true, force: true });
});

function makeRun(database: DatabaseSync, values: { botId: string; runId: string; profileId: string; status: string; activeRunId: string | null }): void {
  const now = Date.now();
  database.prepare(`
    INSERT INTO bots(id, name, lifecycle_status, workspace_path, model, active_run_id,
      current_permission_profile_id, created_at, updated_at)
    VALUES (?, ?, 'enabled', ?, 'mock/default', ?, ?, ?, ?)
  `).run(values.botId, values.botId, `/workspaces/${values.botId}`, values.activeRunId, values.profileId, now, now);
  database.prepare(`
    INSERT INTO permission_profiles(id, bot_id, version, profile, created_at)
    VALUES (?, ?, 1, '{}', ?)
  `).run(values.profileId, values.botId, now);
  database.prepare(`
    INSERT INTO runs(id, bot_id, permission_profile_id, admission_sequence, context_version,
      status, trigger_type, trigger_snapshot, created_at, updated_at)
    VALUES (?, ?, ?, 1, 1, ?, 'interactive', '{}', ?, ?)
  `).run(values.runId, values.botId, values.profileId, values.status, now, now);
}

describe('GatewayStore A2', () => {
  it('creates the staged A2/A3 schema and enforces WAL, FULL sync, foreign keys, and bounded busy wait', async () => {
    store = await GatewayStore.open(dataDir);
    expect(store.getDiagnostics()).toMatchObject({
      journalMode: 'wal',
      synchronous: 2,
      foreignKeys: 1,
      busyTimeoutMs: 3_000,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      integrity: 'ok',
      ownershipViolations: 0,
    });

    const actual = store.transaction((db) => db.prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all().map((row) => String(row.name)));
    const expected = p0TableInventory.filter((table) => ['A2', 'A3', 'A4', 'A5', 'A6', 'B2', 'B1', 'B5', 'P0-C', 'P0-D', 'P0-E', 'C1', 'C3', 'S7'].includes(table.stage)
      || (table.stage === 'B3' && ['recovery_reviews', 'execution_evidence', 'execution_receipts'].includes(table.name))).map((table) => table.name).sort();
    expect(p0TableInventory).toHaveLength(48);
    expect(actual.sort()).toEqual(expected);
  });

  it('persists revisioned interval Jobs, deduplicates occurrences, and enforces Run-to-Job Bot ownership', async () => {
    store = await GatewayStore.open(dataDir);
    const now = Date.now();
    store.transaction((db) => {
      makeRun(db, { botId: 'job-bot-a', runId: 'job-run-a', profileId: 'job-profile-a', status: 'running', activeRunId: 'job-run-a' });
      makeRun(db, { botId: 'job-bot-b', runId: 'job-run-b', profileId: 'job-profile-b', status: 'completed', activeRunId: null });
      const addJob = db.prepare("INSERT INTO jobs(id,bot_id,name,job_type,status,revision,interval_ms,next_run_at,missed_trigger_policy,overlap_policy,max_pending_runs,trigger_policy,created_at,updated_at) VALUES (?,?,?,'interval','enabled',1,60000,?,'skip','coalesce',1,'{}',?,?)");
      addJob.run('job-a', 'job-bot-a', 'Job A', now, now, now);
      addJob.run('job-b', 'job-bot-b', 'Job B', now, now, now);
      const addJobRun = db.prepare('INSERT INTO job_runs(id,bot_id,job_id,run_id,job_revision,dedup_key,scheduled_occurrence,created_at) VALUES (?,?,?,?,1,?,?,?)');
      addJobRun.run('job-occurrence-a', 'job-bot-a', 'job-a', 'job-run-a', 'interval:1000', now, now);
      addJobRun.run('job-occurrence-b', 'job-bot-b', 'job-b', 'job-run-b', 'interval:1000', now, now);
      db.prepare('UPDATE runs SET job_run_id=? WHERE id=?').run('job-occurrence-a', 'job-run-a');
      db.prepare('UPDATE runs SET job_run_id=? WHERE id=?').run('job-occurrence-b', 'job-run-b');
    });

    expect(store.read((db) => db.prepare('SELECT job_run_id FROM runs WHERE id=?').get('job-run-a')?.job_run_id)).toBe('job-occurrence-a');
    expect(() => store!.transaction((db) => db.prepare('INSERT INTO job_runs(id,bot_id,job_id,run_id,job_revision,dedup_key,scheduled_occurrence,created_at) VALUES (?,?,?,?,1,?,?,?)')
      .run('duplicate-occurrence', 'job-bot-a', 'job-a', 'job-run-a', 'interval:1000', now, now))).toThrow();
    expect(() => store!.transaction((db) => db.prepare('UPDATE runs SET job_run_id=? WHERE id=?').run('job-occurrence-b', 'job-run-a')))
      .toThrow(/Job ownership mismatch/);
    expect(store.getDiagnostics()).toMatchObject({ schemaVersion: CURRENT_SCHEMA_VERSION, integrity: 'ok', ownershipViolations: 0 });
  });

  it('stores bounded async-writer commit records with an atomic optional event cursor', async () => {
    store = await GatewayStore.open(dataDir);
    const operationId = randomUUID();
    const hash = 'a'.repeat(64);
    store.transaction((db) => db.prepare(`INSERT INTO storage_commit_ledger
      (operation_id,operation,payload_sha256,result_json,data_epoch,event_id,committed_at)
      VALUES (?,?,?,?,?,?,?)`).run(operationId, 'runtime.admit', hash, '{"accepted":true}', randomUUID(), 1, Date.now()));
    expect(store.read((db) => db.prepare('SELECT operation_id,operation,payload_sha256,result_json,event_id FROM storage_commit_ledger WHERE operation_id=?').get(operationId)))
      .toMatchObject({ operation_id: operationId, operation: 'runtime.admit', payload_sha256: hash, result_json: '{"accepted":true}', event_id: 1 });
    expect(() => store!.transaction((db) => db.prepare(`INSERT INTO storage_commit_ledger
      (operation_id,operation,payload_sha256,result_json,data_epoch,event_id,committed_at)
      VALUES (?,?,?,?,NULL,NULL,?)`).run(operationId, 'runtime.admit', hash, '{}', Date.now()))).toThrow();
    expect(() => store!.transaction((db) => db.prepare(`INSERT INTO storage_commit_ledger
      (operation_id,operation,payload_sha256,result_json,data_epoch,event_id,committed_at)
      VALUES (?,?,?,?,?,NULL,?)`).run(randomUUID(), 'runtime.admit', hash, '{}', randomUUID(), Date.now()))).toThrow();
    expect(() => store!.transaction((db) => db.prepare(`INSERT INTO storage_commit_ledger
      (operation_id,operation,payload_sha256,result_json,data_epoch,event_id,committed_at)
      VALUES (?,?,?, ?,NULL,NULL,?)`).run(randomUUID(), 'runtime.admit', hash, JSON.stringify({ value: 'x'.repeat(65_536) }), Date.now()))).toThrow();
  });

  it('upgrades an existing v1 Bot and Ownership rows through the A3 migrations without loss', async () => {
    const database = new DatabaseSync(join(dataDir, 'gateway.db'));
    database.exec('PRAGMA foreign_keys = ON');
    applyMigrations(database, [gatewayMigrations[0]]);
    database.exec('BEGIN IMMEDIATE');
    makeRun(database, {
      botId: 'upgrade-bot', runId: 'upgrade-run', profileId: 'upgrade-profile', status: 'running', activeRunId: 'upgrade-run',
    });
    database.exec('COMMIT');
    database.close();

    store = await GatewayStore.open(dataDir);
    expect(store.getDiagnostics().schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(store.read((db) => db.prepare('SELECT id, name FROM bots WHERE id = ?').get('upgrade-bot'))).toEqual({ id: 'upgrade-bot', name: 'upgrade-bot' });
    expect(store.read((db) => db.prepare('SELECT id FROM messages WHERE tool_call_id IS NOT NULL').all())).toEqual([]);
    store.transaction((db) => db.prepare("INSERT INTO messages(id, bot_id, run_id, message_ordinal, role, source, content, visibility, content_trust, instruction_authority, provenance, created_at) VALUES ('upgrade-message', 'upgrade-bot', 'upgrade-run', 1, 'user', 'client_input', 'works', 'public', 'untrusted', 'authorized_user', '[]', ?)").run(Date.now()));
  });

  it('persists a single active Recovery Review per Run and preserves resolved history', async () => {
    store = await GatewayStore.open(dataDir);
    const now = Date.now();
    store.transaction((db) => {
      makeRun(db, { botId: 'review-bot', runId: 'review-run', profileId: 'review-profile', status: 'manual_review', activeRunId: null });
      db.prepare(`INSERT INTO recovery_reviews(id,bot_id,run_id,status,reason_code,details_json,opened_at,updated_at)
        VALUES ('review-1','review-bot','review-run','open','execution_outcome_unresolved','{}',?,?)`).run(now, now);
    });
    expect(() => store!.transaction((db) => db.prepare(`INSERT INTO recovery_reviews(id,bot_id,run_id,status,reason_code,details_json,opened_at,updated_at)
      VALUES ('review-duplicate','review-bot','review-run','open','execution_outcome_unresolved','{}',?,?)`).run(now, now))).toThrow();

    store.transaction((db) => db.prepare("UPDATE recovery_reviews SET status='resolved',resolved_at=?,updated_at=? WHERE id='review-1'").run(now + 1, now + 1));
    store.transaction((db) => db.prepare(`INSERT INTO recovery_reviews(id,bot_id,run_id,status,reason_code,details_json,opened_at,updated_at)
      VALUES ('review-2','review-bot','review-run','open','new_unresolved_fact','{}',?,?)`).run(now + 2, now + 2));
    expect(store.read((db) => db.prepare('SELECT id,status,resolved_at FROM recovery_reviews WHERE run_id=? ORDER BY id').all('review-run')))
      .toEqual([
        { id: 'review-1', status: 'resolved', resolved_at: now + 1 },
        { id: 'review-2', status: 'open', resolved_at: null },
      ]);
  });

  it('rejects gaps in the applied ledger before executing any migration', () => {
    const db = new DatabaseSync(':memory:');
    try {
      applyMigrations(db, gatewayMigrations.slice(0, 3));
      db.exec('DELETE FROM schema_migrations WHERE version=2');
      expect(() => applyMigrations(db, gatewayMigrations)).toThrow('missing version 2');
      expect(db.prepare('SELECT version FROM schema_migrations ORDER BY version').all())
        .toEqual([{ version: 1 }, { version: 3 }]);
    } finally { db.close(); }
  });

  it.each(gatewayMigrations.map(m => m.version))('opens populated v%i and preserves every owned Run state', async version => {
    const db = new DatabaseSync(join(dataDir, 'gateway.db'));
    const statuses = ['running', 'awaiting_approval', 'cancelling', 'recovering', 'manual_review'];
    try {
      db.exec('PRAGMA foreign_keys=ON');
      applyMigrations(db, gatewayMigrations.slice(0, version));
      db.exec('BEGIN IMMEDIATE');
      for (const status of statuses) makeRun(db, { botId: status, runId: status, profileId: status, status,
        activeRunId: status === 'manual_review' && version >= 44 ? null : status });
      db.exec('COMMIT');
    } finally { db.close(); }
    store = await GatewayStore.open(dataDir);
    expect(store.getDiagnostics()).toMatchObject({ schemaVersion: CURRENT_SCHEMA_VERSION, integrity: 'ok', ownershipViolations: 0 });
    expect(store.read(d => d.prepare('PRAGMA foreign_key_check').all())).toEqual([]);
    expect(store.read(d => d.prepare('SELECT status,active_run_id FROM runs JOIN bots ON bots.id=runs.bot_id ORDER BY status').all()))
      .toEqual(statuses.sort().map(status => ({ status, active_run_id: status === 'manual_review' ? null : status })));
  });

  const crashCases = gatewayMigrations.flatMap(({ version }) =>
    ['BEFORE', 'AFTER', 'COMMITTED'].map(timing => ({ version, timing })));
  it.each(crashCases)('recovers migration v$version at $timing after SIGKILL', async ({ version, timing }) => {
    const path = join(dataDir, 'gateway.db');
    const schema = (db: DatabaseSync) => db.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY type,name').all();
    const db = new DatabaseSync(path);
    const migrations = gatewayMigrations.slice(0, version);
    applyMigrations(db, migrations.slice(0, -1));
    if (version > 1) {
      db.exec('BEGIN IMMEDIATE');
      makeRun(db, { botId: 'original', runId: 'owned', profileId: 'profile', status: 'running', activeRunId: 'owned' });
      db.exec('COMMIT');
    }
    const before = schema(db);
    db.close();
    const expected = new DatabaseSync(':memory:');
    applyMigrations(expected, migrations);
    const after = schema(expected);
    expected.close();
    const fixture = fileURLToPath(new URL('./fixtures/migration-crash.mjs', import.meta.url));
    const child = spawn(process.execPath, [fixture, path, timing], { timeout: 30000 });
    child.stdin.end(JSON.stringify(migrations));
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [, signal] = await once(child, 'close');
    expect(signal, stderr).toBe('SIGKILL');
    expect(stdout).toBe(String(version));
    const recovered = new DatabaseSync(path);
    try {
      const committed = timing === 'COMMITTED';
      expect(schema(recovered)).toEqual(committed ? after : before);
      expect(recovered.prepare('SELECT coalesce(max(version),0) AS version FROM schema_migrations').get()?.version).toBe(committed ? version : version - 1);
      if (version > 1 || committed) assertOwnershipInvariant(recovered);
    } finally { recovered.close(); }
    store = await GatewayStore.open(dataDir);
    expect(store.getDiagnostics()).toMatchObject({ schemaVersion: CURRENT_SCHEMA_VERSION, integrity: 'ok', ownershipViolations: 0 });
    if (version > 1) expect(store.read(d => d.prepare('SELECT active_run_id FROM bots').get()?.active_run_id)).toBe('owned');
  }, 45000);

  it('upgrades a populated schema v16 database through the current migrations without disturbing Ownership', async () => {
    const database = new DatabaseSync(join(dataDir, 'gateway.db'));
    database.exec('PRAGMA foreign_keys = ON');
    applyMigrations(database, gatewayMigrations.slice(0, 16));
    database.exec('BEGIN IMMEDIATE');
    makeRun(database, { botId: 'v16-bot', runId: 'v16-run', profileId: 'v16-profile', status: 'running', activeRunId: 'v16-run' });
    database.exec('COMMIT');
    database.close();

    store = await GatewayStore.open(dataDir);
    expect(store.getDiagnostics()).toMatchObject({ schemaVersion: CURRENT_SCHEMA_VERSION, integrity: 'ok', ownershipViolations: 0 });
    expect(store.read((db) => db.prepare('SELECT status,active_run_id FROM runs JOIN bots ON bots.id=runs.bot_id WHERE runs.id=?').get('v16-run')))
      .toEqual({ status: 'running', active_run_id: 'v16-run' });
    expect(store.read((db) => db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='recovery_reviews'").get()?.name))
      .toBe('recovery_reviews');
    expect(store.read((db) => db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='approvals'").get()?.name))
      .toBe('approvals');
  });

  it('backfills legacy invocation usage and reservations into the per-Attempt ledger', async () => {
    const database = new DatabaseSync(join(dataDir, 'gateway.db'));
    database.exec('PRAGMA foreign_keys = ON');
    applyMigrations(database,gatewayMigrations.slice(0,22));
    const now=Date.now();
    database.exec('BEGIN IMMEDIATE');
    makeRun(database,{botId:'attempt-bot',runId:'attempt-run',profileId:'attempt-profile',status:'completed',activeRunId:null});
    database.prepare("INSERT INTO logical_models(id,display_name,enabled,required_capabilities,created_at,updated_at) VALUES ('default','Default',1,'[]',?,?)").run(now,now);
    database.prepare("INSERT INTO routing_policies(logical_model_id,strategy,max_attempts,preserve_affinity,policy,updated_at) VALUES ('default','priority',1,1,'{}',?)").run(now);
    database.prepare("INSERT INTO channels(id,name,protocol,enabled,priority,weight,timeout_ms,retry_policy,current_revision,created_at,updated_at) VALUES ('legacy','Legacy','mock',1,1,1,60000,'{}',1,?,?)").run(now,now);
    database.prepare("INSERT INTO channel_revisions(channel_id,revision,protocol,base_url,adapter_config,created_at) VALUES ('legacy',1,'mock','mock://local','{}',?)").run(now);
    database.prepare("INSERT INTO channel_health(channel_id,state,updated_at) VALUES ('legacy','healthy',?)").run(now);
    database.prepare("INSERT INTO channel_models(id,channel_id,channel_revision,logical_model_id,upstream_model_id,enabled,priority,weight,capabilities,created_at,updated_at) VALUES ('legacy-model','legacy',1,'default','mock/default',1,1,1,'{\"supported\":[\"text\"]}',?,?)").run(now,now);
    database.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,created_at,dispatched_at,settled_at)
      VALUES ('inv-backfill','attempt-run',1,'mock','mock/default','completed','succeeded','reported',?,'{}',?,?,?)`).run('a'.repeat(64),now,now,now);
    database.prepare(`INSERT INTO model_attempts(id,invocation_id,attempt_number,channel_id,channel_revision,channel_model_id,upstream_model_id,status,transport_status,request_digest,request_snapshot,started_at,settled_at,created_at)
      VALUES ('attempt-backfill','inv-backfill',1,'legacy',1,'legacy-model','mock/default','succeeded','succeeded',?,'{}',?,?,?)`).run('b'.repeat(64),now,now,now);
    database.prepare("INSERT INTO budget_reservations(id,invocation_id,reserved_micros,currency,status,created_at,settled_at) VALUES ('reservation-backfill','inv-backfill',1234,'USD','unknown',?,?)").run(now,now);
    database.prepare(`INSERT INTO usage(id,invocation_id,input_tokens,output_tokens,total_tokens,usage_status,cost_status,usage_source,usage_completeness)
      VALUES ('usage-backfill','inv-backfill',4,2,6,'tokens_only','unknown','provider','complete')`).run();
    database.exec('COMMIT');
    database.close();

    store=await GatewayStore.open(dataDir);
    expect(store.read((db)=>db.prepare('SELECT reserved_micros FROM model_attempts WHERE id=?').get('attempt-backfill')))
      .toEqual({reserved_micros:1234});
    expect(store.read((db)=>db.prepare(`SELECT logical_model_id,channel_id,channel_revision,upstream_model_id,input_tokens,output_tokens,usage_status,cost_status
      FROM model_attempt_usage WHERE attempt_id=?`).get('attempt-backfill')))
      .toEqual({logical_model_id:'default',channel_id:'legacy',channel_revision:1,upstream_model_id:'mock/default',input_tokens:4,output_tokens:2,usage_status:'tokens_only',cost_status:'unknown'});
  });

  it('applies ordered migrations transactionally, upgrades a prior fixture, and is restart-safe', () => {
    const path = join(dataDir, 'upgrade-fixture.db');
    const v1: Migration = { version: 1, name: 'fixture-v1', sql: 'CREATE TABLE fixture(id INTEGER PRIMARY KEY) STRICT; INSERT INTO fixture VALUES (7);' };
    const v2: Migration = { version: 2, name: 'fixture-v2', sql: "ALTER TABLE fixture ADD COLUMN state TEXT NOT NULL DEFAULT 'ready';" };
    const first = new DatabaseSync(path);
    applyMigrations(first, [v1]);
    first.close();

    const reopened = new DatabaseSync(path);
    applyMigrations(reopened, [v1, v2]);
    applyMigrations(reopened, [v1, v2]);
    expect(reopened.prepare('SELECT id, state FROM fixture').get()).toEqual({ id: 7, state: 'ready' });
    expect(reopened.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all()).toEqual([
      { version: 1, name: 'fixture-v1' },
      { version: 2, name: 'fixture-v2' },
    ]);
    reopened.close();
  });

  it('rolls back every statement and the migration record after a failed migration', () => {
    const database = new DatabaseSync(join(dataDir, 'failed-migration.db'));
    const broken: Migration = {
      version: 1,
      name: 'fixture-broken',
      sql: 'CREATE TABLE rollback_probe(id INTEGER PRIMARY KEY) STRICT; INSERT INTO absent_table VALUES (1);',
    };

    expect(() => applyMigrations(database, [broken])).toThrow();
    expect(database.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name = 'rollback_probe'").get()?.count).toBe(0);
    expect(database.prepare('SELECT count(*) AS count FROM schema_migrations').get()?.count).toBe(0);
    database.close();
  });

  it('rejects a changed migration checksum for an already-applied version', () => {
    const database = new DatabaseSync(join(dataDir, 'checksum-fixture.db'));
    const original: Migration = { version: 1, name: 'fixture', sql: 'CREATE TABLE checksum_probe(id INTEGER PRIMARY KEY) STRICT;' };
    const changed: Migration = { ...original, sql: `${original.sql} -- changed` };
    applyMigrations(database, [original]);
    expect(migrationChecksum(original)).not.toBe(migrationChecksum(changed));
    expect(() => applyMigrations(database, [changed])).toThrow(/checksum mismatch/i);
    database.close();
  });

  it('checks Ownership at startup and before commit, preserving a valid single owner', async () => {
    store = await GatewayStore.open(dataDir);
    expect(() => store!.transaction((db) => makeRun(db, {
      botId: 'bot-invalid', runId: 'run-invalid', profileId: 'profile-invalid', status: 'running', activeRunId: null,
    }))).toThrow(OwnershipInvariantError);
    expect(store.transaction((db) => Number(db.prepare('SELECT count(*) AS count FROM bots').get()?.count))).toBe(0);

    store.transaction((db) => makeRun(db, {
      botId: 'bot-valid', runId: 'run-valid', profileId: 'profile-valid', status: 'running', activeRunId: 'run-valid',
    }));
    expect(store.transaction((db) => Number(db.prepare('SELECT count(*) AS count FROM runs').get()?.count))).toBe(1);
    expect(() => store!.transaction((db) => makeRun(db, {
      botId: 'bot-valid', runId: 'run-second', profileId: 'profile-valid', status: 'running', activeRunId: 'run-valid',
    }))).toThrow();
  });

  it('closes readiness on startup when persisted Ownership is inconsistent', async () => {
    store = await GatewayStore.open(dataDir);
    store.close();
    store = undefined;
    const database = new DatabaseSync(join(dataDir, 'gateway.db'));
    database.exec('BEGIN IMMEDIATE');
    makeRun(database, {
      botId: 'bot-corrupt', runId: 'run-corrupt', profileId: 'profile-corrupt', status: 'running', activeRunId: null,
    });
    database.exec('COMMIT');
    database.close();

    await expect(GatewayStore.open(dataDir)).rejects.toThrow(OwnershipInvariantError);
  });

  it('protects terminal Run states and relational message constraints', async () => {
    store = await GatewayStore.open(dataDir);
    store.transaction((db) => makeRun(db, {
      botId: 'bot-terminal', runId: 'run-terminal', profileId: 'profile-terminal', status: 'completed', activeRunId: null,
    }));
    expect(() => store!.transaction((db) => db.prepare("UPDATE runs SET status = 'failed' WHERE id = 'run-terminal'").run())).toThrow(/terminal run status is immutable/);
    expect(store.transaction((db) => db.prepare('SELECT status FROM runs WHERE id = ?').get('run-terminal')?.status)).toBe('completed');
    expect(() => store!.transaction((db) => db.prepare(`
      INSERT INTO messages(id, bot_id, run_id, message_ordinal, role, source, content,
        visibility, content_trust, instruction_authority, provenance, created_at)
      VALUES ('bad-message', 'bot-terminal', 'run-terminal', 1, 'tool', 'client_input', 'invalid',
        'public', 'trusted', 'data', '[]', ?)
    `).run(Date.now()))).toThrow();
  });

  it('backs up a live WAL database while writes continue on the single writer connection', async () => {
    store = await GatewayStore.open(dataDir);
    store.transaction((db) => db.prepare(
      "INSERT INTO principals(id, type, name, scope, status, created_at) VALUES ('p1', 'user', 'first', '{}', 'active', ?)",
    ).run(Date.now()));

    const backupPath = join(dataDir, 'snapshot.db');
    const backupPromise = store.backupTo(backupPath, { rate: 1 });
    store.transaction((db) => db.prepare(
      "INSERT INTO principals(id, type, name, scope, status, created_at) VALUES ('p2', 'service', 'second', '{}', 'active', ?)",
    ).run(Date.now()));
    await expect(backupPromise).resolves.toBeGreaterThan(0);

    const snapshot = new DatabaseSync(backupPath);
    expect(snapshot.prepare('SELECT id FROM principals ORDER BY id').all().map((row) => row.id)).toEqual(['p1', 'p2']);
    snapshot.close();
    await expect(store.checkpointWal()).resolves.toMatchObject({ busy: 0 });
  });
});

describe('GatewayStore fatal storage failures', () => {


  it('keeps caller constraint failures recoverable and closes readiness after fatal storage errors', async () => {
    store = await GatewayStore.open(dataDir);
    let unhealthyError: unknown;
    store.onUnhealthy((error) => { unhealthyError = error; });

    expect(() => store!.transaction((db) => db.prepare(
      "INSERT INTO principals(id, type, name, scope, status, created_at) VALUES ('bad-type', 'not-a-principal', 'bad', '{}', 'active', ?)"
    ).run(Date.now()))).toThrow();
    expect(store.isHealthy).toBe(true);
    expect(store.transaction((db) => Number(db.prepare('SELECT count(*) AS count FROM principals').get()?.count))).toBe(0);

    const diskFull = Object.assign(new Error('simulated disk full'), { errcode: 13, code: 'ERR_SQLITE_ERROR' });
    expect(() => store!.transaction(() => { throw diskFull; })).toThrow(diskFull);
    expect(store.isHealthy).toBe(false);
    expect(unhealthyError).toBe(diskFull);
    expect(() => store!.transaction(() => 1)).toThrow(/unhealthy/i);
  });
});

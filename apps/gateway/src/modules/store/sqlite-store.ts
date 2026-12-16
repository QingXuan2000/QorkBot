import { randomUUID } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import * as sqlite from 'node:sqlite';
import { backup } from 'node:sqlite';
import { gatewayMigrations } from './migrations/index.js';
import { applyMigrations } from './migration-runner.js';

type Database = sqlite.DatabaseSync;
const SqliteDatabase = (sqlite as typeof sqlite & { Database: typeof sqlite.DatabaseSync }).Database;

const busyTimeoutMs = 3_000;
const ownedStates = ['running', 'awaiting_approval', 'cancelling', 'recovering', 'manual_review'] as const;

export interface OwnershipViolation {
  violation_id: string;
  reason: 'owned_run_without_pointer' | 'pointer_without_owned_run';
}

export class OwnershipInvariantError extends Error {
  constructor(readonly violations: readonly OwnershipViolation[]) {
    super(`SQLite Ownership invariant failed with ${violations.length} violation(s).`);
    this.name = 'OwnershipInvariantError';
  }
}

export class StoreCommitUncertainError extends Error {
  constructor(cause: unknown) {
    super('SQLite commit failed; commit outcome is uncertain and the Store is unavailable.', { cause });
    this.name = 'StoreCommitUncertainError';
  }
}

export class StoreRollbackError extends Error {
  constructor(cause: unknown, transactionError: unknown) {
    super('SQLite rollback failed after a transaction error; the Store is unavailable.', { cause });
    this.name = 'StoreRollbackError';
    this.transactionError = transactionError;
  }

  readonly transactionError: unknown;
}

export interface StoreDiagnostics {
  journalMode: string;
  synchronous: number;
  foreignKeys: number;
  busyTimeoutMs: number;
  schemaVersion: number;
  integrity: 'ok';
  ownershipViolations: 0;
}

export interface WalCheckpointResult {
  busy: number;
  logPages: number;
  checkpointedPages: number;
  walBytes: number;
}

export interface BackupOptions {
  signal?: AbortSignal;
  rate?: number;
  onProgress?: (progress: { totalPages: number; remainingPages: number }) => void;
}

export type PersistentSystemMode = 'ready' | 'paused';

export function assertOwnershipInvariant(database: Database): void {
  const states = ownedStates.map((state) => `'${state}'`).join(', ');
  const violations = database.prepare(`
    SELECT r.id AS violation_id, 'owned_run_without_pointer' AS reason
    FROM runs r
    WHERE r.status IN (${states})
      AND NOT EXISTS (
        SELECT 1 FROM bots b WHERE b.id = r.bot_id AND b.active_run_id = r.id
      )
    UNION ALL
    SELECT b.id AS violation_id, 'pointer_without_owned_run' AS reason
    FROM bots b
    WHERE b.active_run_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM runs r
        WHERE r.id = b.active_run_id
          AND r.bot_id = b.id
          AND r.status IN (${states})
      )
  `).all() as unknown as OwnershipViolation[];
  if (violations.length) throw new OwnershipInvariantError(violations);
}

function pragmaNumber(database: Database, pragma: string): number {
  const result = database.prepare(`PRAGMA ${pragma}`).get();
  const value = result && Object.values(result)[0];
  if (typeof value !== 'number') throw new Error(`SQLite did not return a numeric value for PRAGMA ${pragma}.`);
  return value;
}

function sqlitePrimaryErrorCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('errcode' in error)) return undefined;
  const code = (error as { errcode?: unknown }).errcode;
  return typeof code === 'number' ? code & 0xff : undefined;
}

function isFatalStorageError(error: unknown): boolean {
  // BUSY/LOCKED and constraint errors are bounded or caller-visible failures.
  // I/O, corruption, read-only, full-disk and open failures can invalidate the
  // assumptions needed to safely accept more work.
  return [3, 8, 10, 11, 13, 14, 26].includes(sqlitePrimaryErrorCode(error) ?? -1);
}

function verifyIntegrity(database: Database): void {
  const integrity = database.prepare('PRAGMA integrity_check').all();
  const messages = integrity.map((row) => String(Object.values(row)[0]));
  if (messages.length !== 1 || messages[0] !== 'ok') {
    throw new Error(`SQLite integrity check failed: ${messages.join('; ') || 'no result'}`);
  }
  const foreignKeyViolations = database.prepare('PRAGMA foreign_key_check').all();
  if (foreignKeyViolations.length) {
    throw new Error(`SQLite foreign-key check failed with ${foreignKeyViolations.length} violation(s).`);
  }
}

export class GatewayStore {
  readonly databasePath: string;
  #database: Database | undefined;
  #reader: Database | undefined;
  #fatalError: unknown;
  #onUnhealthy: ((error: unknown) => void) | undefined;
  #walCheckpointHandler: ((mode: 'PASSIVE' | 'TRUNCATE') => Promise<WalCheckpointResult>) | undefined;
  #backupHandler: ((destination: string) => Promise<number>) | undefined;
  #eventListeners = new Set<() => void>();

  private constructor(databasePath: string, database: Database | undefined, reader: Database) {
    this.databasePath = databasePath;
    this.#database = database;
    this.#reader = reader;
  }

  static async open(dataDir: string, signal?: AbortSignal): Promise<GatewayStore> {
    signal?.throwIfAborted();
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    signal?.throwIfAborted();
    const databasePath = join(dataDir, 'gateway.db');
    const database = new SqliteDatabase(databasePath, { timeout: busyTimeoutMs });

    let reader: Database | undefined;
    try {
      database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000; PRAGMA synchronous = FULL;');
      const journal = database.prepare('PRAGMA journal_mode = WAL').get();
      const journalMode = String(journal && Object.values(journal)[0]).toLowerCase();
      if (journalMode !== 'wal') throw new Error(`SQLite WAL mode could not be enabled (got ${journalMode}).`);
      if (pragmaNumber(database, 'synchronous') !== 2) throw new Error('SQLite synchronous mode is not FULL.');
      if (pragmaNumber(database, 'foreign_keys') !== 1) throw new Error('SQLite foreign-key enforcement is disabled.');
      if (pragmaNumber(database, 'busy_timeout') !== busyTimeoutMs) throw new Error('SQLite busy timeout does not match the bounded Store policy.');

      applyMigrations(database, gatewayMigrations);
      database.prepare(`INSERT OR IGNORE INTO system_state(state_key,value,updated_at) VALUES ('data_epoch',?,?)`).run(JSON.stringify(randomUUID()),Date.now());
      database.prepare(`INSERT OR IGNORE INTO system_state(state_key,value,updated_at) VALUES ('system_mode',?,?)`).run(JSON.stringify({ mode: 'ready' }),Date.now());
      verifyIntegrity(database);
      assertOwnershipInvariant(database);
      reader = new SqliteDatabase(databasePath, { readOnly: true, timeout: busyTimeoutMs });
      reader.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
      if (pragmaNumber(reader, 'foreign_keys') !== 1) throw new Error('SQLite reader foreign-key enforcement is disabled.');
      return new GatewayStore(databasePath, database, reader);
    } catch (error) {
      reader?.close();
      database.close();
      throw error;
    }
  }

  /** Opens a query-only Gateway view after the independent Writer has migrated and checked the database. */
  static async openReadOnly(dataDir: string): Promise<GatewayStore> {
    const databasePath = join(dataDir, 'gateway.db');
    const reader = new SqliteDatabase(databasePath, { readOnly: true, timeout: busyTimeoutMs });
    try {
      reader.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
      if (pragmaNumber(reader, 'foreign_keys') !== 1) throw new Error('SQLite reader foreign-key enforcement is disabled.');
      const journalMode = String(Object.values(reader.prepare('PRAGMA journal_mode').get() ?? {})[0]).toLowerCase();
      if (journalMode !== 'wal') throw new Error(`SQLite WAL mode is not active (got ${journalMode}).`);
      verifyIntegrity(reader);
      assertOwnershipInvariant(reader);
      return new GatewayStore(databasePath, undefined, reader);
    } catch (error) {
      reader.close();
      throw error;
    }
  }

  get isOpen(): boolean {
    return this.#reader !== undefined;
  }

  get isHealthy(): boolean {
    return this.#reader !== undefined && this.#fatalError === undefined;
  }

  get fatalError(): unknown {
    return this.#fatalError;
  }

  onUnhealthy(listener: (error: unknown) => void): void {
    this.#onUnhealthy = listener;
  }

  setWalCheckpointHandler(handler: (mode: 'PASSIVE' | 'TRUNCATE') => Promise<WalCheckpointResult>): void {
    this.#walCheckpointHandler = handler;
  }

  setBackupHandler(handler: (destination: string) => Promise<number>): void {
    this.#backupHandler = handler;
  }

  getDataEpoch(): string {
    const row=this.read((db)=>db.prepare(`SELECT value FROM system_state WHERE state_key='data_epoch'`).get()) as {value?:unknown}|undefined;
    let epoch:unknown;
    try{epoch=JSON.parse(String(row?.value));}catch{throw new Error('Gateway data epoch is invalid.');}
    if(typeof epoch!=='string'||!epoch.trim())throw new Error('Gateway data epoch is invalid.');
    return epoch;
  }

  getSystemMode(): PersistentSystemMode {
    const row = this.read((db) => db.prepare("SELECT value FROM system_state WHERE state_key='system_mode'").get()) as { value?: unknown } | undefined;
    let value: unknown;
    try { value = JSON.parse(String(row?.value)); } catch { throw new Error('Gateway persistent system mode is invalid.'); }
    if (!value || typeof value !== 'object' || !('mode' in value) || !['ready','paused'].includes(String((value as { mode?: unknown }).mode))) {
      throw new Error('Gateway persistent system mode is invalid.');
    }
    return (value as { mode: PersistentSystemMode }).mode;
  }

  transitionSystemMode(mode: PersistentSystemMode, onTransition?: (database: Database) => void): { previous: PersistentSystemMode; current: PersistentSystemMode; changed: boolean } {
    return this.transaction((database) => {
      const row = database.prepare("SELECT value FROM system_state WHERE state_key='system_mode'").get() as { value?: unknown } | undefined;
      let value: unknown;
      try { value = JSON.parse(String(row?.value)); } catch { throw new Error('Gateway persistent system mode is invalid.'); }
      const previous = value && typeof value === 'object' ? String((value as { mode?: unknown }).mode) : '';
      if (previous !== 'ready' && previous !== 'paused') throw new Error('Gateway persistent system mode is invalid.');
      if (previous === mode) return { previous, current: mode, changed: false };
      const now = Date.now();
      database.prepare("UPDATE system_state SET value=?,updated_at=? WHERE state_key='system_mode'").run(JSON.stringify({ mode }), now);
      database.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (NULL,NULL,'system.mode_changed',?,?)")
        .run(JSON.stringify({ previous, current: mode }), now);
      onTransition?.(database);
      return { previous: previous as PersistentSystemMode, current: mode, changed: true };
    });
  }

  subscribeEvents(listener:()=>void):()=>void {
    this.#eventListeners.add(listener);
    return ()=>this.#eventListeners.delete(listener);
  }

  /** Wake Store-backed subscribers after a commit made by an external writer connection. */
  notifyExternalCommit(): void {
    for (const listener of this.#eventListeners) {
      try { listener(); } catch { /* Subscribers cannot affect a committed transaction. */ }
    }
  }

  rotateDataEpoch():string {
    const epoch=randomUUID(),now=Date.now();
    this.transaction((db)=>db.prepare(`UPDATE system_state SET value=?,updated_at=? WHERE state_key='data_epoch'`).run(JSON.stringify(epoch),now));
    return epoch;
  }

  getDiagnostics(): StoreDiagnostics {
    const database = this.#requireReader();
    const migration = database.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get();
    return {
      journalMode: String(Object.values(database.prepare('PRAGMA journal_mode').get()!)[0]).toLowerCase(),
      synchronous: pragmaNumber(database, 'synchronous'),
      foreignKeys: pragmaNumber(database, 'foreign_keys'),
      busyTimeoutMs: pragmaNumber(database, 'busy_timeout'),
      schemaVersion: Number(migration?.version ?? 0),
      integrity: 'ok',
      ownershipViolations: 0,
    };
  }

  transaction<T>(work: (database: Database) => T): T {
    const database = this.#requireDatabase();
    if (!this.isHealthy) throw new Error('SQLite Store is unhealthy and rejects new transactions.', { cause: this.#fatalError });
    if (work.constructor.name === 'AsyncFunction') {
      throw new TypeError('SQLite Store transactions must be synchronous and cannot cross an event-loop tick.');
    }
    if (database.isTransaction) throw new Error('Nested SQLite Store transactions are not supported.');

    const observeEvents=this.#eventListeners.size>0;
    const previousEventId=observeEvents?Number(database.prepare('SELECT COALESCE(MAX(id),0) AS id FROM events').get()?.id??0):0;
    const previousEpoch=observeEvents?String(database.prepare(`SELECT value FROM system_state WHERE state_key='data_epoch'`).get()?.value??''):'';
    try {
      database.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (isFatalStorageError(error)) this.#markUnhealthy(error);
      throw error;
    }
    let result: T;
    try {
      result = work(database);
      if (result !== null && (typeof result === 'object' || typeof result === 'function') && 'then' in result) {
        throw new TypeError('SQLite Store transaction callbacks must not return a Promise.');
      }
      assertOwnershipInvariant(database);
    } catch (error) {
      if (isFatalStorageError(error)) this.#markUnhealthy(error);
      if (database.isTransaction) {
        try {
          database.exec('ROLLBACK');
        } catch (rollbackCause) {
          const rollbackError = new StoreRollbackError(rollbackCause, error);
          this.#markUnhealthy(rollbackError);
          throw rollbackError;
        }
      }
      throw error;
    }

    try {
      database.exec('COMMIT');
    } catch (error) {
      const uncertain = new StoreCommitUncertainError(error);
      this.#markUnhealthy(uncertain);
      if (database.isTransaction) {
        try { database.exec('ROLLBACK'); } catch { /* Preserve the uncertain commit as the primary error. */ }
      }
      throw uncertain;
    }
    if(observeEvents&&this.#eventListeners.size){
      try{
        const currentEventId=Number(database.prepare('SELECT COALESCE(MAX(id),0) AS id FROM events').get()?.id??0);
        const currentEpoch=String(database.prepare(`SELECT value FROM system_state WHERE state_key='data_epoch'`).get()?.value??'');
        if(currentEventId>previousEventId||currentEpoch!==previousEpoch)for(const listener of this.#eventListeners){try{listener();}catch{ /* Subscribers cannot affect a committed transaction. */ }}
      }catch(error){if(isFatalStorageError(error))this.#markUnhealthy(error);}
    }
    return result;
  }

  read<T>(query: (database: Database) => T): T {
    const database = this.#requireReader();
    if (!this.isHealthy) throw new Error('SQLite Store is unhealthy and rejects new reads.', { cause: this.#fatalError });
    if (query.constructor.name === 'AsyncFunction') {
      throw new TypeError('SQLite Store reads must be synchronous and cannot cross an event-loop tick.');
    }
    try {
      const result = query(database);
      if (result !== null && (typeof result === 'object' || typeof result === 'function') && 'then' in result) {
        throw new TypeError('SQLite Store read callbacks must not return a Promise.');
      }
      return result;
    } catch (error) {
      if (isFatalStorageError(error)) this.#markUnhealthy(error);
      throw error;
    }
  }

  async backupTo(destination: string, options: BackupOptions = {}): Promise<number> {
    if (resolve(destination) === resolve(this.databasePath)) throw new Error('Backup destination must differ from the live database path.');
    if (this.#backupHandler) {
      options.signal?.throwIfAborted();
      return this.#backupHandler(resolve(destination));
    }
    const database = this.#requireDatabase();
    if (!this.isHealthy) throw new Error('SQLite Store is unhealthy and cannot be backed up.', { cause: this.#fatalError });
    const rate = options.rate ?? 100;
    if (!Number.isInteger(rate) || rate < 1) throw new RangeError('Backup rate must be a positive integer.');
    options.signal?.throwIfAborted();

    const source = new SqliteDatabase(this.databasePath, { readOnly: true, timeout: busyTimeoutMs });
    try {
      const pages = await backup(source, destination, {
        rate,
        progress: (progress) => {
          options.signal?.throwIfAborted();
          options.onProgress?.(progress);
        },
      });
      const snapshot = new SqliteDatabase(destination, { timeout: busyTimeoutMs });
      try {
        const journal = snapshot.prepare('PRAGMA journal_mode=DELETE').get();
        const journalMode = String(journal && Object.values(journal)[0]).toLowerCase();
        if (journalMode !== 'delete') throw new Error(`SQLite backup snapshot could not leave WAL mode (got ${journalMode}).`);
        snapshot.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
        if (pragmaNumber(snapshot, 'synchronous') !== 2 || pragmaNumber(snapshot, 'foreign_keys') !== 1) {
          throw new Error('SQLite backup snapshot durability or foreign-key settings could not be verified.');
        }
        verifyIntegrity(snapshot);
        assertOwnershipInvariant(snapshot);
      } finally { snapshot.close(); }
      return pages;
    } finally {
      source.close();
    }
  }

  async checkpointWal(mode: 'PASSIVE' | 'TRUNCATE' = 'PASSIVE'): Promise<WalCheckpointResult> {
    if (this.#walCheckpointHandler) return this.#walCheckpointHandler(mode);
    const database = this.#requireDatabase();
    if (!this.isHealthy) throw new Error('SQLite Store is unhealthy and rejects WAL maintenance.', { cause: this.#fatalError });
    let result: Record<string, unknown> | undefined;
    const pragma = mode === 'TRUNCATE' ? 'PRAGMA wal_checkpoint(TRUNCATE)' : 'PRAGMA wal_checkpoint(PASSIVE)';
    try { result = database.prepare(pragma).get(); }
    catch (error) {
      if (isFatalStorageError(error)) this.#markUnhealthy(error);
      throw error;
    }
    if (!result) throw new Error('SQLite did not return a WAL checkpoint result.');
    const fields = Object.values(result);
    const walPath = `${this.databasePath}-wal`;
    let walBytes = 0;
    try { walBytes = (await stat(walPath)).size; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return {
      busy: Number(fields[0]),
      logPages: Number(fields[1]),
      checkpointedPages: Number(fields[2]),
      walBytes,
    };
  }

  close(): void {
    const database = this.#database;
    this.#database = undefined;
    const reader = this.#reader;
    this.#reader = undefined;
    reader?.close();
    database?.close();
  }

  #requireDatabase(): Database {
    const database = this.#database;
    if (!database) throw new Error('SQLite Store is closed.');
    return database;
  }

  #requireReader(): Database {
    const reader = this.#reader;
    if (!reader) throw new Error('SQLite Store is closed.');
    return reader;
  }

  #markUnhealthy(error: unknown): void {
    if (this.#fatalError !== undefined) return;
    this.#fatalError = error;
    this.#onUnhealthy?.(error);
  }
}

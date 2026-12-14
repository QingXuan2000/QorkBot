import { createHash, randomUUID } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
import { chmod, lstat, link, mkdir, open, opendir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { canonicalJson } from '../../supervisor/evidence.js';
import type { GatewayStore } from '../store/sqlite-store.js';
import { parseReceipt, type SignedExecutionReceipt } from './receipts.js';
import type { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import { createExecutionWriteQueue } from './storage-commands.js';
import type { SupervisorRecoveryHandoff } from '../../supervisor/client.js';

const MAX_RECEIPT_BYTES = 1_048_576;
const MAX_SPOOL_ENTRIES = 65_536;
type ReceiptSpoolBoundary = 'receipt_temp_synced' | 'receipt_linked'
  | 'quarantine_linked' | 'quarantine_directories_synced' | 'quarantine_source_unlinked';

export interface DurableExecutionRecoveryHandoff {
  version: 1;
  workerIdentity: string;
  createdAt: number;
  handoff: SupervisorRecoveryHandoff;
}

interface SpoolDirectoryInventory { entries: Dirent[]; totalEntries: number }
export interface UnresolvedReceiptTemporary { sha256: string; bytes: number; reason: 'invalid_receipt' | 'filename_mismatch' }
export interface UnresolvedExecutionReceipt { sha256: string; bytes: number; reason: 'invalid_receipt' | 'filename_mismatch' }
export interface QuarantinedReceiptTemporary { sha256: string; bytes: number; kind?: 'temporary' | 'final' }
export interface QuarantinedExecutionReceipt { sha256: string; bytes: number }

export class ReceiptSpoolError extends Error {
  constructor(readonly code: 'invalid_configuration' | 'unsafe_directory' | 'unsafe_file' | 'receipt_too_large' | 'capacity_exceeded' | 'receipt_conflict' | 'adoption_required' | 'reservation_required' | 'io_failure') {
    super(code);
    this.name = 'ReceiptSpoolError';
  }
}

function safeFsError(error: unknown): ReceiptSpoolError {
  if (error instanceof ReceiptSpoolError) return error;
  return new ReceiptSpoolError('io_failure');
}

/** Durable local handoff for Supervisor receipts; SQLite remains the business authority. */
export class ExecutionReceiptSpool {
  readonly directory: string;
  readonly #maxBytes: number;
  readonly #maxEntries: number;
  readonly #requireReservation: boolean;
  readonly #testBoundary?: (boundary: ReceiptSpoolBoundary) => void;
  #serial: Promise<void> = Promise.resolve();

  constructor(
    directory: string,
    maxBytes = 64 * 1024 * 1024,
    maxEntries = MAX_SPOOL_ENTRIES,
    requireReservation = false,
    /** Optional deterministic boundary hook for subprocess crash-recovery tests. */
    testBoundary?: (boundary: ReceiptSpoolBoundary) => void,
  ) {
    if (!directory.trim() || !Number.isSafeInteger(maxBytes) || maxBytes < 1
      || !Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_SPOOL_ENTRIES) {
      throw new ReceiptSpoolError('invalid_configuration');
    }
    this.directory = resolve(directory);
    this.#maxBytes = maxBytes;
    this.#maxEntries = maxEntries;
    this.#requireReservation = requireReservation;
    this.#testBoundary = testBoundary;
  }

  /** Reserve a full record slot before any external execution can be started. */
  async reserveExecution(executionId: string): Promise<void> {
    return this.#exclusive(async () => {
      try {
        await this.#ensureDirectory();
        const path = join(this.directory, this.#reservationFileName(executionId));
        try {
          await this.#assertSafeFile(path);
          if ((await lstat(path)).size !== MAX_RECEIPT_BYTES) throw new ReceiptSpoolError('unsafe_file');
          const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
          let value: Record<string, unknown>;
          try { value = JSON.parse(await handle.readFile('utf8')) as Record<string, unknown>; } finally { await handle.close(); }
          if (value.format !== 'qorkbot-execution-receipt-reservation' || value.version !== 1
            || value.executionId !== executionId || value.reservedBytes !== MAX_RECEIPT_BYTES) throw new ReceiptSpoolError('unsafe_file');
          return;
        } catch (error) {
          if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
        }
        const used = await this.#usedBytes();
        if (used + MAX_RECEIPT_BYTES > this.#maxBytes) throw new ReceiptSpoolError('capacity_exceeded');
        const header = JSON.stringify({ format: 'qorkbot-execution-receipt-reservation', version: 1, executionId, reservedBytes: MAX_RECEIPT_BYTES });
        const bytes = Buffer.alloc(MAX_RECEIPT_BYTES, 0x20);
        bytes.write(header, 0, 'utf8');
        const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
        await this.#syncDirectory();
      } catch (error) { throw safeFsError(error); }
    });
  }

  async releaseExecutionReservation(executionId: string): Promise<boolean> {
    return this.#exclusive(async () => {
      try {
        await this.#ensureDirectory();
        const target = join(this.directory, this.#reservationFileName(executionId));
        await this.#assertSafeFile(target);
        await unlink(target);
        await this.#syncDirectory();
        return true;
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false;
        throw safeFsError(error);
      }
    });
  }

  /** Promotes complete unreserved Receipt temp files left at either side of the final hard-link publish. */
  async reconcileOrphanTemporaryReceipts(store: GatewayStore): Promise<{ recovered: number; unresolved: number }> {
    return this.#exclusive(async () => {
      try {
        await this.#ensureDirectory();
        let recovered = 0;
        let unresolved = 0;
        for (const entry of (await this.#capacityEntries()).entries) {
          if (!entry.name.endsWith('.tmp') || !entry.name.includes('.receipt.')) continue;
          if (!entry.isFile()) throw new ReceiptSpoolError('unsafe_file');
          const path = join(this.directory, entry.name);
          await this.#assertSafeFile(path);
          const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
          let receipt: SignedExecutionReceipt;
          try {
            try { receipt = parseReceipt(JSON.parse(await handle.readFile('utf8')) as SignedExecutionReceipt); }
            catch { unresolved += 1; continue; }
          } finally { await handle.close(); }
          const targetName = this.#fileName(receipt.executionId);
          const prefix = `.${targetName}.`;
          if (!entry.name.startsWith(prefix) || !entry.name.endsWith('.tmp')) { unresolved += 1; continue; }
          const nonce = entry.name.slice(prefix.length, -'.tmp'.length);
          if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(nonce)) { unresolved += 1; continue; }
          const exists = store.read((db) => Boolean(db.prepare('SELECT 1 FROM execution_instances WHERE id=?').get(receipt.executionId)));
          if (!exists) {
            await unlink(path);
            await this.#syncDirectory();
            recovered += 1;
            continue;
          }
          const target = join(this.directory, targetName);
          try {
            if (await this.#exists(target)) {
              const prior = await this.#read(target);
              if (canonicalJson(prior) !== canonicalJson(receipt)) throw new ReceiptSpoolError('receipt_conflict');
            } else {
              await link(path, target);
              await this.#syncDirectory();
            }
          } catch (error) {
            if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw error;
            const prior = await this.#read(target);
            if (canonicalJson(prior) !== canonicalJson(receipt)) throw new ReceiptSpoolError('receipt_conflict');
          }
          await unlink(path);
          await this.#syncDirectory();
          recovered += 1;
        }
        return { recovered, unresolved };
      } catch (error) { throw safeFsError(error); }
    });
  }

  /** Lists malformed or misnamed receipt temps without exposing their paths or contents. */
  async listUnresolvedTemporaryReceipts(): Promise<UnresolvedReceiptTemporary[]> {
    return this.#exclusive(async () => {
      try {
        await this.#ensureDirectory();
        const unresolved: UnresolvedReceiptTemporary[] = [];
        for (const entry of (await this.#capacityEntries()).entries) {
          if (!entry.name.endsWith('.tmp') || !entry.name.includes('.receipt.')) continue;
          const detail = await this.#inspectUnresolvedTemporaryReceipt(entry);
          if (detail) unresolved.push(detail);
        }
        return unresolved.sort((left, right) => left.sha256.localeCompare(right.sha256));
      } catch (error) { throw safeFsError(error); }
    });
  }

  /** Moves one explicitly identified unresolved temp into a protected quarantine directory. */
  async quarantineUnresolvedTemporaryReceipt(sha256: string): Promise<{ sha256: string; bytes: number }> {
    return this.#exclusive(async () => {
      try {
        if (!/^[a-f0-9]{64}$/.test(sha256)) throw new ReceiptSpoolError('invalid_configuration');
        await this.#ensureDirectory();
        const matches: Array<{ entry: Dirent; detail: UnresolvedReceiptTemporary }> = [];
        for (const entry of (await this.#capacityEntries()).entries) {
          if (!entry.name.endsWith('.tmp') || !entry.name.includes('.receipt.')) continue;
          const detail = await this.#inspectUnresolvedTemporaryReceipt(entry);
          if (detail?.sha256 === sha256) matches.push({ entry, detail });
        }
        if (matches.length !== 1) throw new ReceiptSpoolError(matches.length ? 'receipt_conflict' : 'adoption_required');
        const { entry, detail } = matches[0]!;
        const source = join(this.directory, entry.name);
        const quarantineDirectory = await this.#ensureQuarantineDirectory();
        const inventory = await this.#readQuarantineInventory(quarantineDirectory);
        const target = join(quarantineDirectory, `${sha256}.receipt-temp`);
        let linked = false;
        if (await this.#exists(target)) {
          await this.#assertSafeFile(target);
          const existing = await this.#digestFile(target);
          if (existing.sha256 !== sha256 || existing.bytes !== detail.bytes) throw new ReceiptSpoolError('receipt_conflict');
        } else {
          if (inventory.entries.length >= this.#maxEntries || inventory.bytes + detail.bytes > this.#maxBytes) {
            throw new ReceiptSpoolError('capacity_exceeded');
          }
          await link(source, target);
          linked = true;
          this.#testBoundary?.('quarantine_linked');
        }
        const quarantined = await this.#digestFile(target);
        if (quarantined.sha256 !== sha256 || quarantined.bytes !== detail.bytes) {
          if (linked) await unlink(target);
          throw new ReceiptSpoolError('receipt_conflict');
        }
        await this.#syncDirectory();
        await this.#syncPathDirectory(quarantineDirectory);
        this.#testBoundary?.('quarantine_directories_synced');
        if (await this.#exists(source)) {
          const sourceStat = await lstat(source);
          const targetStat = await lstat(target);
          if (sourceStat.dev !== targetStat.dev || sourceStat.ino !== targetStat.ino) {
            throw new ReceiptSpoolError('receipt_conflict');
          }
          await unlink(source);
          this.#testBoundary?.('quarantine_source_unlinked');
          await this.#syncDirectory();
        }
        return { sha256, bytes: detail.bytes };
      } catch (error) { throw safeFsError(error); }
    });
  }

  /** Lists hash-verified quarantine evidence without exposing its path or contents. */
  async listQuarantinedTemporaryReceipts(): Promise<QuarantinedReceiptTemporary[]> {
    return this.#exclusive(async () => {
      try {
        await this.#ensureDirectory();
        const quarantineDirectory = join(this.directory, 'quarantine');
        if (!await this.#exists(quarantineDirectory)) return [];
        return (await this.#readQuarantineInventory(quarantineDirectory)).entries
          .filter((entry) => entry.kind === 'temporary')
          .map(({ sha256, bytes }) => ({ sha256, bytes }))
          .sort((left, right) => left.sha256.localeCompare(right.sha256));
      } catch (error) { throw safeFsError(error); }
    });
  }

  /** Explicitly discards one verified quarantine item after an administrator-reviewed decision. */
  async discardQuarantinedTemporaryReceipt(sha256: string): Promise<{ sha256: string; bytes: number }> {
    return this.#exclusive(async () => {
      try {
        if (!/^[a-f0-9]{64}$/.test(sha256)) throw new ReceiptSpoolError('invalid_configuration');
        await this.#ensureDirectory();
        const quarantineDirectory = join(this.directory, 'quarantine');
        if (!await this.#exists(quarantineDirectory)) throw new ReceiptSpoolError('adoption_required');
        const inventory = await this.#readQuarantineInventory(quarantineDirectory);
        const item = inventory.entries.find((entry) => entry.sha256 === sha256 && entry.kind === 'temporary');
        if (!item) throw new ReceiptSpoolError('adoption_required');
        const path = join(quarantineDirectory, `${sha256}.receipt-temp`);
        const current = await this.#digestFile(path);
        if (current.sha256 !== sha256 || current.bytes !== item.bytes) throw new ReceiptSpoolError('receipt_conflict');
        await unlink(path);
        await this.#syncPathDirectory(quarantineDirectory);
        return { sha256, bytes: item.bytes };
      } catch (error) { throw safeFsError(error); }
    });
  }

  /** Reclaim reservations whose execution never reached the durable execution registry. */
  async reconcileOrphanReservations(store: GatewayStore): Promise<number> {
    return this.#exclusive(async () => {
      try {
        await this.#ensureDirectory();
        let removed = 0;
        for (const entry of (await this.#capacityEntries()).entries) {
          if (!entry.name.endsWith('.reserve')) continue;
          if (!entry.isFile()) throw new ReceiptSpoolError('unsafe_file');
          const path = join(this.directory, entry.name);
          await this.#assertSafeFile(path);
          const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
          let value: Record<string, unknown>;
          try {
            try { value = JSON.parse(await handle.readFile('utf8')) as Record<string, unknown>; }
            catch { continue; } // A torn reservation is retained; it cannot justify reclaiming capacity.
          } finally { await handle.close(); }
          const handoff = value.handoff && typeof value.handoff === 'object' ? value.handoff as Record<string, unknown> : undefined;
          const executionId = typeof value.executionId === 'string' ? value.executionId
            : typeof handoff?.executionId === 'string' ? handoff.executionId : undefined;
          if (!executionId || join(this.directory, this.#reservationFileName(executionId)) !== path) continue;
          const reservationHeader = value.format === 'qorkbot-execution-receipt-reservation'
            && value.version === 1 && value.reservedBytes === MAX_RECEIPT_BYTES;
          const completeReceipt = !handoff && value.version === 1 && typeof value.requestId === 'string'
            && typeof value.anchorDigest === 'string' && typeof value.profileDigest === 'string'
            && typeof value.resultDigest === 'string' && Array.isArray(value.evidenceReferences)
            && Number.isSafeInteger(value.createdAt) && typeof value.signature === 'string';
          const completeHandoff = Boolean(handoff) && value.version === 1 && typeof value.workerIdentity === 'string'
            && Number.isSafeInteger(value.createdAt) && Array.isArray(handoff?.evidence);
          if (!reservationHeader && !completeReceipt && !completeHandoff) continue;
          const hasExecution = store.read((db) => Boolean(db.prepare('SELECT 1 FROM execution_instances WHERE id=?').get(executionId)));
          const receiptPath = join(this.directory, this.#fileName(executionId));
          const handoffPath = join(this.directory, this.#handoffFileName(executionId));
          const hasDurableEvidence = await this.#exists(receiptPath) || await this.#exists(handoffPath);
          if (!hasExecution) {
            await unlink(path);
            removed += 1;
          } else if (hasDurableEvidence) {
            await unlink(path);
            removed += 1;
          } else if (!reservationHeader) {
            // A crash after filling the reserved inode but before publishing its final name
            // leaves a complete Receipt/Handoff under .reserve. Promote it during recovery.
            const target = handoff ? handoffPath : receiptPath;
            try {
              await link(path, target);
              await unlink(path);
              removed += 1;
            } catch (error) {
              if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw error;
            }
          }
        }
        if (removed) await this.#syncDirectory();
        return removed;
      } catch (error) { throw safeFsError(error); }
    });
  }

  async persist(receipt: SignedExecutionReceipt): Promise<{ receiptDigest: string; replayed: boolean }> {
    return this.#exclusive(async () => {
      try {
        await this.#ensureDirectory();
        const serialized = JSON.stringify(receipt);
        if (!serialized || Buffer.byteLength(serialized, 'utf8') > MAX_RECEIPT_BYTES) throw new ReceiptSpoolError('receipt_too_large');
        const fileName = this.#fileName(receipt.executionId);
        const target = join(this.directory, fileName);
        const payloadDigest = createHash('sha256').update(canonicalJson(receipt)).digest('hex');
        try {
          const prior = await this.#read(target);
          const priorDigest = createHash('sha256').update(canonicalJson(prior)).digest('hex');
          if (priorDigest !== payloadDigest) throw new ReceiptSpoolError('receipt_conflict');
          await this.#removeReservationIfPresent(receipt.executionId);
          return { receiptDigest: payloadDigest, replayed: true };
        } catch (error) {
          if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
        }
        const reservation = join(this.directory, this.#reservationFileName(receipt.executionId));
        if (await this.#exists(reservation)) {
          await this.#materializeReservation(reservation, target, receipt.executionId, serialized);
          return { receiptDigest: payloadDigest, replayed: false };
        }
        if (this.#requireReservation) throw new ReceiptSpoolError('reservation_required');
        const used = await this.#usedBytes();
        const bytes = Buffer.byteLength(serialized, 'utf8');
        if (used + bytes > this.#maxBytes) throw new ReceiptSpoolError('capacity_exceeded');
        const temp = join(this.directory, `.${fileName}.${randomUUID()}.tmp`);
        const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        try {
          await handle.writeFile(serialized, 'utf8');
          await handle.sync();
          if (target.endsWith('.receipt')) this.#testBoundary?.('receipt_temp_synced');
        } finally { await handle.close(); }
        try {
          await link(temp, target);
          if (target.endsWith('.receipt')) this.#testBoundary?.('receipt_linked');
          await unlink(temp);
          await this.#syncDirectory();
        } catch (error) {
          try { await unlink(temp); } catch { /* The original filesystem error remains authoritative. */ }
          if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
            const prior = await this.#read(target);
            const priorDigest = createHash('sha256').update(canonicalJson(prior)).digest('hex');
            if (priorDigest === payloadDigest) return { receiptDigest: payloadDigest, replayed: true };
            throw new ReceiptSpoolError('receipt_conflict');
          }
          throw error;
        }
        return { receiptDigest: payloadDigest, replayed: false };
      } catch (error) { throw safeFsError(error); }
    });
  }

  /** Verifies the Worker-persisted Receipt after its ACK without serializing a duplicate write. */
  async verifyPersisted(receipt: SignedExecutionReceipt): Promise<{ receiptDigest: string }> {
    const prior = await this.read(receipt.executionId);
    if (!prior) throw new ReceiptSpoolError('unsafe_file');
    const receiptPayload = canonicalJson(receipt);
    if (canonicalJson(prior) !== receiptPayload) throw new ReceiptSpoolError('receipt_conflict');
    return { receiptDigest: createHash('sha256').update(receiptPayload).digest('hex') };
  }

  async persistRecoveryHandoff(input: DurableExecutionRecoveryHandoff): Promise<{ replayed: boolean }> {
    return this.#exclusive(async () => {
      try {
        await this.#ensureDirectory();
        if (!input || input.version !== 1 || typeof input.workerIdentity !== 'string'
          || !input.workerIdentity.trim() || input.workerIdentity.length > 256
          || !Number.isSafeInteger(input.createdAt) || input.createdAt < 0
          || !input.handoff || typeof input.handoff.executionId !== 'string'
          || !Array.isArray(input.handoff.evidence) || input.handoff.evidence.length > 128
          || input.handoff.evidence.some((record) => !record || typeof record.id !== 'string'
            || !record.id.trim() || record.id.length > 256 || !record.evidence
            || record.evidence.executionId !== input.handoff.executionId)
          || input.handoff.receipt && input.handoff.receipt.executionId !== input.handoff.executionId) {
          throw new ReceiptSpoolError('unsafe_file');
        }
        const serialized = JSON.stringify(input);
        if (!serialized || Buffer.byteLength(serialized, 'utf8') > MAX_RECEIPT_BYTES) throw new ReceiptSpoolError('receipt_too_large');
        const fileName = this.#handoffFileName(input.handoff.executionId);
        const target = join(this.directory, fileName);
        const payloadDigest = createHash('sha256').update(canonicalJson(input)).digest('hex');
        try {
          const prior = await this.#readHandoff(target);
          if (createHash('sha256').update(canonicalJson(prior)).digest('hex') !== payloadDigest) {
            throw new ReceiptSpoolError('receipt_conflict');
          }
          await this.#removeReservationIfPresent(input.handoff.executionId);
          return { replayed: true };
        } catch (error) {
          if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
        }
        const reservation = join(this.directory, this.#reservationFileName(input.handoff.executionId));
        if (await this.#exists(reservation)) {
          await this.#materializeReservation(reservation, target, input.handoff.executionId, serialized);
          return { replayed: false };
        }
        if (this.#requireReservation) throw new ReceiptSpoolError('reservation_required');
        const used = await this.#usedBytes();
        const bytes = Buffer.byteLength(serialized, 'utf8');
        if (used + bytes > this.#maxBytes) throw new ReceiptSpoolError('capacity_exceeded');
        const temp = join(this.directory, `.${fileName}.${randomUUID()}.tmp`);
        const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        try {
          await handle.writeFile(serialized, 'utf8');
          await handle.sync();
        } finally { await handle.close(); }
        try {
          await link(temp, target);
          await unlink(temp);
          await this.#syncDirectory();
        } catch (error) {
          try { await unlink(temp); } catch { /* Preserve the original storage error. */ }
          if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
            const prior = await this.#readHandoff(target);
            if (createHash('sha256').update(canonicalJson(prior)).digest('hex') === payloadDigest) return { replayed: true };
            throw new ReceiptSpoolError('receipt_conflict');
          }
          throw error;
        }
        return { replayed: false };
      } catch (error) { throw safeFsError(error); }
    });
  }

  async listRecoveryHandoffs(): Promise<DurableExecutionRecoveryHandoff[]> {
    try {
      await this.#ensureDirectory();
      const handoffs: DurableExecutionRecoveryHandoff[] = [];
      for (const entry of (await this.#capacityEntries()).entries) {
        if (!entry.name.endsWith('.handoff')) continue;
        if (!entry.isFile()) throw new ReceiptSpoolError('unsafe_file');
        handoffs.push(await this.#readHandoff(join(this.directory, entry.name)));
      }
      return handoffs.sort((a, b) => a.createdAt - b.createdAt || a.handoff.executionId.localeCompare(b.handoff.executionId));
    } catch (error) { throw safeFsError(error); }
  }

  async removeRecoveryHandoff(executionId: string): Promise<boolean> {
    return this.#exclusive(async () => {
      try {
        await this.#ensureDirectory();
        const target = join(this.directory, this.#handoffFileName(executionId));
        await this.#assertSafeFile(target);
        await unlink(target);
        await this.#syncDirectory();
        return true;
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false;
        throw safeFsError(error);
      }
    });
  }

  async read(executionId: string): Promise<SignedExecutionReceipt | undefined> {
    try {
      await this.#ensureDirectory();
      return await this.#read(join(this.directory, this.#fileName(executionId)));
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
      throw safeFsError(error);
    }
  }

  async importFromSpool(store: GatewayStore, executionId: string, now = Date.now(), writes?: StorageWriteCommandQueue): Promise<{ receiptDigest: string; replayed: boolean }> {
    const receipt = await this.read(executionId);
    if (!receipt || receipt.executionId !== executionId) throw new ReceiptSpoolError('unsafe_file');
    const ack = await (writes ?? createExecutionWriteQueue(store)).submitCommand('execution.receipt.import', { receipt, now });
    return ack.result as { receiptDigest: string; replayed: boolean };
  }

  async importAndAdoptFromSpool(store: GatewayStore, executionId: string, now = Date.now(), writes?: StorageWriteCommandQueue): Promise<{
    receiptDigest: string; replayed: boolean; adopted: { replayed: boolean };
  }> {
    const receipt = await this.read(executionId);
    if (!receipt || receipt.executionId !== executionId) throw new ReceiptSpoolError('unsafe_file');
    const ack = await (writes ?? createExecutionWriteQueue(store)).submitCommand('execution.receipt.import_and_adopt', { receipt, now });
    return ack.result as { receiptDigest: string; replayed: boolean; adopted: { replayed: boolean } };
  }

  async list(): Promise<SignedExecutionReceipt[]> {
    try {
      await this.#ensureDirectory();
      const receipts: SignedExecutionReceipt[] = [];
      for (const entry of (await this.#capacityEntries()).entries) {
        if (!entry.name.endsWith('.receipt')) continue;
        if (!entry.isFile()) throw new ReceiptSpoolError('unsafe_file');
        const receipt = await this.#read(join(this.directory, entry.name));
        if (receipt) receipts.push(receipt);
      }
      return receipts.sort((a, b) => a.createdAt - b.createdAt || a.executionId.localeCompare(b.executionId));
    } catch (error) { throw safeFsError(error); }
  }

  /** Scans final receipts independently so one malformed record cannot block valid recovery. */
  async scanForRecovery(): Promise<{ receipts: SignedExecutionReceipt[]; unresolved: UnresolvedExecutionReceipt[] }> {
    try {
      await this.#ensureDirectory();
      const receipts: SignedExecutionReceipt[] = [];
      const unresolved: UnresolvedExecutionReceipt[] = [];
      for (const entry of (await this.#capacityEntries()).entries) {
        if (!entry.name.endsWith('.receipt')) continue;
        if (!entry.isFile()) throw new ReceiptSpoolError('unsafe_file');
        const path = join(this.directory, entry.name);
        await this.#assertSafeFile(path);
        const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        let bytes: Buffer;
        try { bytes = await handle.readFile(); } finally { await handle.close(); }
        if (bytes.byteLength > MAX_RECEIPT_BYTES) throw new ReceiptSpoolError('receipt_too_large');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        let receipt: SignedExecutionReceipt;
        try { receipt = parseReceipt(JSON.parse(bytes.toString('utf8')) as SignedExecutionReceipt); }
        catch {
          unresolved.push({ sha256, bytes: bytes.byteLength, reason: 'invalid_receipt' });
          continue;
        }
        if (entry.name !== this.#fileName(receipt.executionId)) {
          unresolved.push({ sha256, bytes: bytes.byteLength, reason: 'filename_mismatch' });
          continue;
        }
        receipts.push(receipt);
      }
      receipts.sort((a, b) => a.createdAt - b.createdAt || a.executionId.localeCompare(b.executionId));
      unresolved.sort((a, b) => a.sha256.localeCompare(b.sha256));
      return { receipts, unresolved };
    } catch (error) { throw safeFsError(error); }
  }

  async listUnresolvedFinalReceipts(): Promise<UnresolvedExecutionReceipt[]> {
    return (await this.scanForRecovery()).unresolved;
  }

  async quarantineUnresolvedFinalReceipt(sha256: string): Promise<{ sha256: string; bytes: number }> {
    return this.#exclusive(async () => {
      try {
        if (!/^[a-f0-9]{64}$/.test(sha256)) throw new ReceiptSpoolError('invalid_configuration');
        const unresolved = await this.scanForRecovery();
        const expected = unresolved.unresolved.find((item) => item.sha256 === sha256);
        if (!expected) throw new ReceiptSpoolError('adoption_required');
        const matches: Array<{ entry: Dirent; bytes: number }> = [];
        for (const entry of (await this.#capacityEntries()).entries) {
          if (!entry.name.endsWith('.receipt')) continue;
          if (!entry.isFile()) throw new ReceiptSpoolError('unsafe_file');
          const detail = await this.#digestFile(join(this.directory, entry.name));
          if (detail.sha256 === sha256) matches.push({ entry, bytes: detail.bytes });
        }
        if (matches.length !== 1 || matches[0]!.bytes !== expected.bytes) throw new ReceiptSpoolError('receipt_conflict');
        const source = join(this.directory, matches[0]!.entry.name);
        const quarantineDirectory = await this.#ensureQuarantineDirectory();
        const inventory = await this.#readQuarantineInventory(quarantineDirectory);
        const target = join(quarantineDirectory, `${sha256}.receipt-final`);
        let linked = false;
        if (await this.#exists(target)) {
          const existing = await this.#digestFile(target);
          if (existing.sha256 !== sha256 || existing.bytes !== expected.bytes) throw new ReceiptSpoolError('receipt_conflict');
        } else {
          if (inventory.entries.length >= this.#maxEntries || inventory.bytes + expected.bytes > this.#maxBytes) {
            throw new ReceiptSpoolError('capacity_exceeded');
          }
          await link(source, target);
          linked = true;
          this.#testBoundary?.('quarantine_linked');
        }
        const quarantined = await this.#digestFile(target);
        if (quarantined.sha256 !== sha256 || quarantined.bytes !== expected.bytes) {
          if (linked) await unlink(target);
          throw new ReceiptSpoolError('receipt_conflict');
        }
        await this.#syncDirectory();
        await this.#syncPathDirectory(quarantineDirectory);
        this.#testBoundary?.('quarantine_directories_synced');
        if (await this.#exists(source)) {
          const sourceStat = await lstat(source);
          const targetStat = await lstat(target);
          if (sourceStat.dev !== targetStat.dev || sourceStat.ino !== targetStat.ino) throw new ReceiptSpoolError('receipt_conflict');
          await unlink(source);
          this.#testBoundary?.('quarantine_source_unlinked');
          await this.#syncDirectory();
        }
        return { sha256, bytes: expected.bytes };
      } catch (error) { throw safeFsError(error); }
    });
  }

  async listQuarantinedFinalReceipts(): Promise<QuarantinedExecutionReceipt[]> {
    return this.#exclusive(async () => {
      try {
        await this.#ensureDirectory();
        const directory = join(this.directory, 'quarantine');
        if (!await this.#exists(directory)) return [];
        const inventory = await this.#readQuarantineInventory(directory);
        return inventory.entries.filter((entry) => entry.kind === 'final')
          .map(({ sha256, bytes }) => ({ sha256, bytes })).sort((a, b) => a.sha256.localeCompare(b.sha256));
      } catch (error) { throw safeFsError(error); }
    });
  }

  async discardQuarantinedFinalReceipt(sha256: string): Promise<{ sha256: string; bytes: number }> {
    return this.#exclusive(async () => {
      try {
        if (!/^[a-f0-9]{64}$/.test(sha256)) throw new ReceiptSpoolError('invalid_configuration');
        await this.#ensureDirectory();
        const directory = join(this.directory, 'quarantine');
        if (!await this.#exists(directory)) throw new ReceiptSpoolError('adoption_required');
        const inventory = await this.#readQuarantineInventory(directory);
        const item = inventory.entries.find((entry) => entry.sha256 === sha256 && entry.kind === 'final');
        if (!item) throw new ReceiptSpoolError('adoption_required');
        const path = join(directory, `${sha256}.receipt-final`);
        const current = await this.#digestFile(path);
        if (current.sha256 !== sha256 || current.bytes !== item.bytes) throw new ReceiptSpoolError('receipt_conflict');
        await unlink(path);
        await this.#syncPathDirectory(directory);
        return { sha256, bytes: item.bytes };
      } catch (error) { throw safeFsError(error); }
    });
  }

  async acknowledgeAdopted(store: GatewayStore, executionId: string, now = Date.now(), writes?: StorageWriteCommandQueue): Promise<{ removed: boolean; replayed: boolean }> {
    return this.#exclusive(async () => {
      try {
        const writeQueue = writes ?? createExecutionWriteQueue(store);
        if (!Number.isSafeInteger(now) || now < 0) throw new ReceiptSpoolError('invalid_configuration');
        const receipt = store.read((db) => db.prepare(`SELECT receipt_digest AS receiptDigest,signature,
            adopted_at AS adoptedAt,spool_deleted_at AS spoolDeletedAt
          FROM execution_receipts WHERE execution_id=?`).get(executionId)) as {
          receiptDigest: string; signature: string; adoptedAt: number | null; spoolDeletedAt: number | null;
        } | undefined;
        if (!receipt || receipt.adoptedAt === null) throw new ReceiptSpoolError('adoption_required');
        if (receipt.spoolDeletedAt !== null) return { removed: false, replayed: true };
        await this.#ensureDirectory();
        const target = join(this.directory, this.#fileName(executionId));
        let removed = false;
        try {
          const spooled = await this.#read(target);
          const unsigned = { ...spooled } as Record<string, unknown>;
          delete unsigned.signature;
          if (spooled.signature !== receipt.signature
            || createHash('sha256').update(canonicalJson(unsigned)).digest('hex') !== receipt.receiptDigest) {
            throw new ReceiptSpoolError('receipt_conflict');
          }
          await this.#assertSafeFile(target);
          await unlink(target);
          await this.#syncDirectory();
          removed = true;
        } catch (error) {
          if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
        }
        await writeQueue.submitCommand('execution.receipt.spool_deleted', { executionId, now });
        return { removed, replayed: !removed };
      } catch (error) { throw safeFsError(error); }
    });
  }

  async #ensureDirectory(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const stat = await lstat(this.directory);
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || uid !== undefined && stat.uid !== uid) {
      throw new ReceiptSpoolError('unsafe_directory');
    }
  }

  async #ensureQuarantineDirectory(): Promise<string> {
    const directory = join(this.directory, 'quarantine');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await lstat(directory);
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
      || uid !== undefined && stat.uid !== uid) throw new ReceiptSpoolError('unsafe_directory');
    await chmod(directory, 0o700);
    return directory;
  }

  async #readQuarantineInventory(directory: string): Promise<{ entries: QuarantinedReceiptTemporary[]; bytes: number }> {
    const stat = await lstat(directory);
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
      || uid !== undefined && stat.uid !== uid) throw new ReceiptSpoolError('unsafe_directory');
    const stream = await opendir(directory);
    const entries: QuarantinedReceiptTemporary[] = [];
    let bytes = 0;
    for await (const entry of stream) {
      if (entries.length >= this.#maxEntries) throw new ReceiptSpoolError('capacity_exceeded');
      if (!entry.isFile()) throw new ReceiptSpoolError('unsafe_file');
      const match = /^([a-f0-9]{64})\.receipt-(temp|final)$/.exec(entry.name);
      if (!match) throw new ReceiptSpoolError('unsafe_file');
      const detail = await this.#digestFile(join(directory, entry.name));
      if (detail.sha256 !== match[1]) throw new ReceiptSpoolError('unsafe_file');
      bytes += detail.bytes;
      if (!Number.isSafeInteger(bytes) || bytes > this.#maxBytes) throw new ReceiptSpoolError('capacity_exceeded');
      entries.push({ ...detail, kind: match[2] === 'temp' ? 'temporary' : 'final' });
    }
    return { entries, bytes };
  }

  async #inspectUnresolvedTemporaryReceipt(entry: Dirent): Promise<UnresolvedReceiptTemporary | undefined> {
    if (!entry.isFile()) throw new ReceiptSpoolError('unsafe_file');
    const path = join(this.directory, entry.name);
    await this.#assertSafeFile(path);
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let bytes: Buffer;
    try { bytes = await handle.readFile(); } finally { await handle.close(); }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    let receipt: SignedExecutionReceipt;
    try { receipt = parseReceipt(JSON.parse(bytes.toString('utf8')) as SignedExecutionReceipt); }
    catch { return { sha256, bytes: bytes.byteLength, reason: 'invalid_receipt' }; }
    const targetName = this.#fileName(receipt.executionId);
    const prefix = `.${targetName}.`;
    const nonce = entry.name.startsWith(prefix) && entry.name.endsWith('.tmp')
      ? entry.name.slice(prefix.length, -'.tmp'.length) : '';
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(nonce)) {
      return { sha256, bytes: bytes.byteLength, reason: 'filename_mismatch' };
    }
    return undefined;
  }

  async #digestFile(path: string): Promise<{ sha256: string; bytes: number }> {
    await this.#assertSafeFile(path);
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const bytes = await handle.readFile();
      return { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.byteLength };
    } finally { await handle.close(); }
  }

  async #assertSafeFile(path: string): Promise<void> {
    const stat = await lstat(path);
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_RECEIPT_BYTES
      || (stat.mode & 0o077) !== 0 || uid !== undefined && stat.uid !== uid) throw new ReceiptSpoolError('unsafe_file');
  }

  async #readHandoff(path: string): Promise<DurableExecutionRecoveryHandoff> {
    await this.#assertSafeFile(path);
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const value = JSON.parse(await handle.readFile('utf8')) as unknown;
      const record = value as DurableExecutionRecoveryHandoff;
      if (!record || typeof record !== 'object' || Array.isArray(record) || record.version !== 1
        || !record.handoff || typeof record.handoff.executionId !== 'string'
        || path !== join(this.directory, this.#handoffFileName(record.handoff.executionId))
        || Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_RECEIPT_BYTES
        || !Array.isArray(record.handoff.evidence) || record.handoff.evidence.length > 128
        || record.handoff.evidence.some((item) => !item || typeof item.id !== 'string'
          || !item.evidence || item.evidence.executionId !== record.handoff.executionId)) {
        throw new ReceiptSpoolError('unsafe_file');
      }
      return record;
    } finally { await handle.close(); }
  }

  async #read(path: string): Promise<SignedExecutionReceipt> {
    await this.#assertSafeFile(path);
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const value = JSON.parse(await handle.readFile('utf8')) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)
        || typeof (value as Record<string, unknown>).executionId !== 'string'
        || path !== join(this.directory, this.#fileName(String((value as Record<string, unknown>).executionId)))
        || Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_RECEIPT_BYTES) throw new ReceiptSpoolError('unsafe_file');
      return value as SignedExecutionReceipt;
    } finally { await handle.close(); }
  }

  async #usedBytes(): Promise<number> {
    for (let attempt = 0; attempt < 3; attempt++) {
      let total = 0;
      try {
        const inventory = await this.#capacityEntries();
        if (inventory.totalEntries >= this.#maxEntries) throw new ReceiptSpoolError('capacity_exceeded');
        for (const entry of inventory.entries) {
          if (!entry.isFile()) throw new ReceiptSpoolError('unsafe_file');
          const stat = await lstat(join(this.directory, entry.name));
          if (!stat.isFile() || stat.isSymbolicLink()) throw new ReceiptSpoolError('unsafe_file');
          if (!Number.isSafeInteger(total + stat.size)) throw new ReceiptSpoolError('capacity_exceeded');
          total += stat.size;
        }
        return total;
      } catch (error) {
        // A Worker may atomically replace a reservation/temp name with its final
        // receipt while this process inventories the shared spool directory.
        // Retry that transient snapshot race; other filesystem failures remain
        // fail-closed and are reported by the caller.
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') || attempt === 2) throw error;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    throw new ReceiptSpoolError('io_failure');
  }

  async #capacityEntries(): Promise<SpoolDirectoryInventory> {
    const directory = await opendir(this.directory);
    const entries: Dirent[] = [];
    let totalEntries = 0;
    for await (const entry of directory) {
      if (entry.name === 'quarantine') {
        if (!entry.isDirectory()) throw new ReceiptSpoolError('unsafe_directory');
        continue;
      }
      totalEntries += 1;
      if (totalEntries > this.#maxEntries) throw new ReceiptSpoolError('capacity_exceeded');
      if (entry.name.endsWith('.receipt') || entry.name.endsWith('.handoff') || entry.name.endsWith('.tmp') || entry.name.endsWith('.reserve')) entries.push(entry);
    }
    return { entries, totalEntries };
  }

  async #syncDirectory(): Promise<void> {
    await this.#syncPathDirectory(this.directory);
  }

  async #syncPathDirectory(directory: string): Promise<void> {
    const handle = await open(directory, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
    try { await handle.sync(); } finally { await handle.close(); }
  }

  #fileName(executionId: string): string {
    if (!executionId.trim() || executionId.length > 256 || executionId.includes('\0')) throw new ReceiptSpoolError('invalid_configuration');
    return createHash('sha256').update(executionId).digest('hex') + '.receipt';
  }

  #handoffFileName(executionId: string): string {
    if (!executionId.trim() || executionId.length > 256 || executionId.includes('\0')) throw new ReceiptSpoolError('invalid_configuration');
    return createHash('sha256').update(executionId).digest('hex') + '.handoff';
  }

  #reservationFileName(executionId: string): string {
    if (!executionId.trim() || executionId.length > 256 || executionId.includes('\0')) throw new ReceiptSpoolError('invalid_configuration');
    return createHash('sha256').update(executionId).digest('hex') + '.reserve';
  }

  async #exists(path: string): Promise<boolean> {
    try { await lstat(path); return true; } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false;
      throw error;
    }
  }

  async #removeReservationIfPresent(executionId: string): Promise<void> {
    const path = join(this.directory, this.#reservationFileName(executionId));
    if (!await this.#exists(path)) return;
    await this.#assertSafeFile(path);
    await unlink(path);
    await this.#syncDirectory();
  }

  async #materializeReservation(reservation: string, target: string, executionId: string, serialized: string): Promise<void> {
    if (Buffer.byteLength(serialized, 'utf8') > MAX_RECEIPT_BYTES) throw new ReceiptSpoolError('receipt_too_large');
    await this.#assertSafeFile(reservation);
    const stat = await lstat(reservation);
    if (stat.size !== MAX_RECEIPT_BYTES) throw new ReceiptSpoolError('unsafe_file');
    const padded = Buffer.alloc(MAX_RECEIPT_BYTES, 0x20);
    padded.write(serialized, 0, 'utf8');
    const handle = await open(reservation, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
    try { await handle.writeFile(padded); await handle.sync(); } finally { await handle.close(); }
    try {
      await link(reservation, target);
      if (target.endsWith('.receipt')) this.#testBoundary?.('receipt_linked');
      await unlink(reservation);
      await this.#syncDirectory();
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
        const receipt = target.endsWith('.receipt') ? await this.#read(target) : undefined;
        if (receipt?.executionId === executionId) return;
      }
      throw error;
    }
  }

  async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#serial;
    let release!: () => void;
    this.#serial = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { return await operation(); } finally { release(); }
  }
}

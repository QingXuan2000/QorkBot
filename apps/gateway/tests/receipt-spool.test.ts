import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ExecutionReceiptSpool } from '../src/modules/execution/receipt-spool.js';
import type { SignedExecutionReceipt } from '../src/modules/execution/receipts.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';

const roots: string[] = [];

async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'qorkbot-receipt-spool-'));
  roots.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function receipt(executionId: string): SignedExecutionReceipt {
  return {
    version: 1,
    executionId,
    requestId: `request-${executionId}`,
    anchorDigest: 'a'.repeat(64),
    profileDigest: 'b'.repeat(64),
    outcome: 'succeeded',
    effectStatus: 'none',
    result: { output: 'fixture' },
    resultDigest: 'c'.repeat(64),
    evidenceReferences: ['evidence-1', 'evidence-2'],
    createdAt: 1_800_000_000_000,
    signature: 'c2lnbmF0dXJl',
  };
}

describe('protected Execution Receipt Spool', () => {
  it('durably persists one bounded receipt, verifies idempotent replay, and rejects conflicting content', async () => {
    const spool = new ExecutionReceiptSpool(join(await root(), 'receipts'));
    const first = receipt('spool-execution');
    expect(await spool.persist(first)).toMatchObject({ replayed: false });
    expect(await spool.persist(first)).toMatchObject({ replayed: true });
    expect(await spool.read(first.executionId)).toEqual(first);
    expect(await spool.list()).toEqual([first]);
    await expect(spool.persist({ ...first, outcome: 'failed' })).rejects.toMatchObject({ code: 'receipt_conflict' });
  });

  it('rejects capacity overflow and a symlink spool directory', async () => {
    const base = await root();
    const capacity = new ExecutionReceiptSpool(join(base, 'small'), 1);
    await expect(capacity.persist(receipt('capacity'))).rejects.toMatchObject({ code: 'capacity_exceeded' });

    const real = join(base, 'real');
    const alias = join(base, 'alias');
    const normal = new ExecutionReceiptSpool(real);
    await normal.persist(receipt('prepare-directory'));
    await symlink(real, alias, 'dir');
    await expect(new ExecutionReceiptSpool(alias).persist(receipt('symlink')))
      .rejects.toMatchObject({ code: 'unsafe_directory' });
  });

  it('bounds spool entry scans independently of the byte quota', async () => {
    const base = await root();
    const directory = join(base, 'bounded');
    await mkdir(directory, { mode: 0o700 });
    await writeFile(join(directory, 'stale-a.tmp'), '');
    await writeFile(join(directory, 'stale-b.tmp'), '');
    const spool = new ExecutionReceiptSpool(directory, 1_000_000, 1);
    await expect(spool.persist(receipt('entry-capacity'))).rejects.toMatchObject({ code: 'capacity_exceeded' });
    await expect(spool.list()).rejects.toMatchObject({ code: 'capacity_exceeded' });
  });

  it.each(['temp-synced', 'temp-linked'] as const)('recovers unreserved Receipt temp file after %s SIGKILL', async (phase) => {
    const base = await root();
    const directory = join(base, 'execution', 'receipts');
    const executionId = `temp-recovery-${phase}`;
    const value = receipt(executionId);
    const inputPath = join(base, 'receipt.json');
    await writeFile(inputPath, JSON.stringify(value));
    const fixture = fileURLToPath(new URL('./fixtures/receipt-adoption-crash.mjs', import.meta.url));
    const child = spawn(process.execPath, ['--import', 'tsx', fixture, base, executionId, phase], {
      env: { ...process.env, QORKBOT_TEST_RECEIPT_JSON: inputPath }, timeout: 30000,
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [, signal] = await once(child, 'close');
    expect(signal, stderr).toBe('SIGKILL');
    expect(stdout).toBe(phase === 'temp-synced' ? 'receipt_temp_synced' : 'receipt_linked');

    const store = {
      read: <T>(query: (db: { prepare: () => { get: () => { id: string } } }) => T): T =>
        query({ prepare: () => ({ get: () => ({ id: executionId }) }) }),
    } as unknown as GatewayStore;
    const spool = new ExecutionReceiptSpool(directory);
    expect(await spool.reconcileOrphanTemporaryReceipts(store)).toEqual({ recovered: 1, unresolved: 0 });
    expect(await spool.read(executionId)).toEqual(value);
    expect((await readdir(directory)).filter(name => name.endsWith('.tmp'))).toEqual([]);
  }, 30000);

  it('retains and reports a torn Receipt temp file without reusing its spool capacity', async () => {
    const base = await root();
    const directory = join(base, 'corrupt-receipt-temp');
    await mkdir(directory, { mode: 0o700 });
    const executionId = 'torn-temp-receipt';
    const fileHash = createHash('sha256').update(executionId).digest('hex');
    const tempName = `.${fileHash}.receipt.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.tmp`;
    await writeFile(join(directory, tempName), '{"incomplete":', { mode: 0o600 });
    const store = await GatewayStore.open(join(base, 'db'));
    try {
      const spool = new ExecutionReceiptSpool(directory, 64);
      expect(await spool.reconcileOrphanTemporaryReceipts(store)).toEqual({ recovered: 0, unresolved: 1 });
      expect(await readdir(directory)).toEqual([tempName]);
      await expect(spool.persist(receipt('new-receipt'))).rejects.toMatchObject({ code: 'capacity_exceeded' });
    } finally { store.close(); }
  });

  it('quarantines one unresolved Receipt temp by digest, preserves its bytes, and releases spool capacity', async () => {
    const base = await root();
    const directory = join(base, 'quarantine-receipt-temp');
    await mkdir(directory, { mode: 0o700 });
    const executionId = 'quarantined-temp-receipt';
    const fileHash = createHash('sha256').update(executionId).digest('hex');
    const tempName = `.${fileHash}.receipt.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.tmp`;
    const corruptBytes = 'x'.repeat(1_000);
    await writeFile(join(directory, tempName), corruptBytes, { mode: 0o600 });
    const spool = new ExecutionReceiptSpool(directory, 1_000, 1);
    const [item] = await spool.listUnresolvedTemporaryReceipts();
    expect(item).toMatchObject({
      sha256: createHash('sha256').update(corruptBytes).digest('hex'), bytes: 1_000, reason: 'invalid_receipt',
    });
    await expect(spool.persist(receipt('capacity-before-quarantine'))).rejects.toMatchObject({ code: 'capacity_exceeded' });
    expect(await spool.quarantineUnresolvedTemporaryReceipt(item!.sha256)).toEqual({ sha256: item!.sha256, bytes: 1_000 });
    expect(await readdir(directory)).toEqual(['quarantine']);
    expect(await readFile(join(directory, 'quarantine', `${item!.sha256}.receipt-temp`), 'utf8')).toBe(corruptBytes);
    expect(await spool.listUnresolvedTemporaryReceipts()).toEqual([]);
    expect(await spool.persist(receipt('capacity-after-quarantine'))).toMatchObject({ replayed: false });
  });

  it('bounds quarantine by spool bytes and entries and only discards an explicitly selected verified item', async () => {
    const base = await root();
    const directory = join(base, 'bounded-quarantine');
    const quarantineDirectory = join(directory, 'quarantine');
    await mkdir(quarantineDirectory, { recursive: true, mode: 0o700 });
    const executionId = 'bounded-quarantine-source';
    const sourceHash = createHash('sha256').update(executionId).digest('hex');
    const sourceName = `.${sourceHash}.receipt.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.tmp`;
    const sourceContent = 'incomplete receipt';
    const retainedContent = 'r'.repeat(1_000);
    const retainedHash = createHash('sha256').update(retainedContent).digest('hex');
    await writeFile(join(directory, sourceName), sourceContent, { mode: 0o600 });
    await writeFile(join(quarantineDirectory, `${retainedHash}.receipt-temp`), retainedContent, { mode: 0o600 });
    const spool = new ExecutionReceiptSpool(directory, 1_000, 1);

    expect(await spool.listQuarantinedTemporaryReceipts()).toEqual([{ sha256: retainedHash, bytes: 1_000 }]);
    await expect(spool.quarantineUnresolvedTemporaryReceipt(createHash('sha256').update(sourceContent).digest('hex')))
      .rejects.toMatchObject({ code: 'capacity_exceeded' });
    expect(await spool.listUnresolvedTemporaryReceipts()).toMatchObject([{ bytes: Buffer.byteLength(sourceContent), reason: 'invalid_receipt' }]);
    expect(await spool.discardQuarantinedTemporaryReceipt(retainedHash)).toEqual({ sha256: retainedHash, bytes: 1_000 });
    expect(await spool.listQuarantinedTemporaryReceipts()).toEqual([]);
    const sourceDigest = createHash('sha256').update(sourceContent).digest('hex');
    expect(await spool.quarantineUnresolvedTemporaryReceipt(sourceDigest)).toEqual({ sha256: sourceDigest, bytes: Buffer.byteLength(sourceContent) });
    expect(await spool.listQuarantinedTemporaryReceipts()).toEqual([{ sha256: sourceDigest, bytes: Buffer.byteLength(sourceContent) }]);
  });

  it.each([
    ['linked', 'quarantine_linked'],
    ['synced', 'quarantine_directories_synced'],
    ['unlinked', 'quarantine_source_unlinked'],
    ['final-linked', 'quarantine_linked'],
    ['final-synced', 'quarantine_directories_synced'],
    ['final-unlinked', 'quarantine_source_unlinked'],
  ] as const)('recovers Receipt quarantine after SIGKILL at %s', async (phase, expectedBoundary) => {
    const base = await root();
    const directory = join(base, 'execution', 'receipts');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const executionId = `quarantine-crash-${phase}`;
    const fileHash = createHash('sha256').update(executionId).digest('hex');
    const isFinal = phase.startsWith('final-');
    const tempName = isFinal ? `damaged-${phase}.receipt` : `.${fileHash}.receipt.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.tmp`;
    const corruptBytes = `truncated receipt data for ${phase}`;
    const digest = createHash('sha256').update(corruptBytes).digest('hex');
    await writeFile(join(directory, tempName), corruptBytes, { mode: 0o600 });

    const fixture = fileURLToPath(new URL('./fixtures/receipt-quarantine-crash.mjs', import.meta.url));
    const child = spawn(process.execPath, ['--import', 'tsx', fixture, base, digest, phase], { timeout: 30_000 });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const [, signal] = await once(child, 'close');
    expect(signal, stderr).toBe('SIGKILL');
    expect(stdout).toBe(expectedBoundary);

    const restarted = new ExecutionReceiptSpool(directory);
    const unresolved = isFinal ? await restarted.listUnresolvedFinalReceipts() : await restarted.listUnresolvedTemporaryReceipts();
    const quarantinePath = join(directory, 'quarantine', `${digest}.receipt-${isFinal ? 'final' : 'temp'}`);
    expect(await readFile(quarantinePath, 'utf8')).toBe(corruptBytes);
    if (phase.endsWith('unlinked')) {
      expect(unresolved).toEqual([]);
      expect((await readdir(directory)).filter((name) => isFinal ? name.endsWith('.receipt') : name.endsWith('.tmp'))).toEqual([]);
    } else {
      expect(unresolved).toMatchObject([{ sha256: digest, bytes: Buffer.byteLength(corruptBytes), reason: 'invalid_receipt' }]);
      if (isFinal) {
        expect(await restarted.quarantineUnresolvedFinalReceipt(digest)).toEqual({ sha256: digest, bytes: Buffer.byteLength(corruptBytes) });
        expect(await restarted.listUnresolvedFinalReceipts()).toEqual([]);
      } else {
        expect(await restarted.quarantineUnresolvedTemporaryReceipt(digest)).toEqual({ sha256: digest, bytes: Buffer.byteLength(corruptBytes) });
        expect(await restarted.listUnresolvedTemporaryReceipts()).toEqual([]);
      }
      expect((await readdir(directory)).filter((name) => isFinal ? name.endsWith('.receipt') : name.endsWith('.tmp'))).toEqual([]);
    }
  }, 30_000);

  it('reserves one full slot before Worker persistence and converts it to a durable receipt', async () => {
    const directory = join(await root(), 'reserved');
    const workerSpool = new ExecutionReceiptSpool(directory, undefined, undefined, true);
    const value = receipt('reserved-receipt');
    await expect(workerSpool.persist(value)).rejects.toMatchObject({ code: 'reservation_required' });
    await workerSpool.reserveExecution(value.executionId);
    const [reservation] = await readdir(directory);
    expect(await stat(join(directory, reservation)).then((entry) => entry.size)).toBe(1_048_576);
    expect(await workerSpool.persist(value)).toMatchObject({ replayed: false });
    expect(await workerSpool.read(value.executionId)).toEqual(value);
    const [receiptFile] = await readdir(directory);
    expect(receiptFile.endsWith('.receipt')).toBe(true);
    expect(await stat(join(directory, receiptFile)).then((entry) => entry.size)).toBe(1_048_576);
    const singleSlotSpool = new ExecutionReceiptSpool(join(await root(), 'single-slot'), 1_048_576);
    await singleSlotSpool.reserveExecution('first-reservation');
    await expect(singleSlotSpool.reserveExecution('second-reservation')).rejects.toMatchObject({ code: 'capacity_exceeded' });
  });

  it('requires and converts a reserved slot for recovery handoffs', async () => {
    const spool = new ExecutionReceiptSpool(join(await root(), 'reserved-handoffs'), undefined, undefined, true);
    const handoff = {
      version: 1 as const,
      workerIdentity: 'worker-spool-test',
      createdAt: 1_800_000_000_000,
      handoff: {
        executionId: 'reserved-handoff',
        evidence: [{
          id: 'reserved-handoff-evidence',
          evidence: {
            version: 1 as const, executionId: 'reserved-handoff', evidenceType: 'process_stopped' as const,
            createdAt: 1_800_000_000_000, payload: { executionId: 'reserved-handoff' }, signature: 'c2lnbmF0dXJl',
          },
        }],
      },
    };
    await expect(spool.persistRecoveryHandoff(handoff)).rejects.toMatchObject({ code: 'reservation_required' });
    await spool.reserveExecution(handoff.handoff.executionId);
    expect(await spool.persistRecoveryHandoff(handoff)).toEqual({ replayed: false });
    expect(await spool.listRecoveryHandoffs()).toEqual([handoff]);
    expect((await readdir(spool.directory)).every((entry) => entry.endsWith('.handoff'))).toBe(true);
  });

  it('promotes a complete reserved handoff left by a crash before final-name publication', async () => {
    const spool = new ExecutionReceiptSpool(join(await root(), 'crashed-handoff'));
    const handoff = {
      version: 1 as const, workerIdentity: 'worker-crash-test', createdAt: 1_800_000_000_000,
      handoff: {
        executionId: 'crashed-handoff',
        evidence: [{ id: 'closed', evidence: {
          version: 1 as const, executionId: 'crashed-handoff', evidenceType: 'process_stopped' as const,
          createdAt: 1_800_000_000_000, payload: { executionId: 'crashed-handoff' }, signature: 'c2lnbmF0dXJl',
        } }],
      },
    };
    await spool.reserveExecution(handoff.handoff.executionId);
    const reservationName = (await readdir(spool.directory)).find((name) => name.endsWith('.reserve'))!;
    await writeFile(join(spool.directory, reservationName), JSON.stringify(handoff).padEnd(1_048_576, ' '));
    const existingExecutionStore = {
      read: <T>(query: (db: { prepare: () => { get: () => { id: string } } }) => T): T =>
        query({ prepare: () => ({ get: () => ({ id: handoff.handoff.executionId }) }) }),
    } as unknown as GatewayStore;
    expect(await spool.reconcileOrphanReservations(existingExecutionStore)).toBe(1);
    expect(await spool.listRecoveryHandoffs()).toEqual([handoff]);
  });

  it('reclaims reservations without an execution record during startup recovery', async () => {
    const base = await root();
    const store = await GatewayStore.open(join(base, 'db'));
    try {
      const spool = new ExecutionReceiptSpool(join(base, 'receipts'));
      await spool.reserveExecution('orphan-reservation');
      expect(await spool.reconcileOrphanReservations(store)).toBe(1);
      expect(await readdir(spool.directory)).toEqual([]);
    } finally { store.close(); }
  });

  it('retains a torn reservation for manual recovery instead of reusing uncertain capacity', async () => {
    const base = await root();
    const store = await GatewayStore.open(join(base, 'db'));
    try {
      const spool = new ExecutionReceiptSpool(join(base, 'receipts'));
      await spool.reserveExecution('torn-reservation');
      const name = (await readdir(spool.directory)).find((entry) => entry.endsWith('.reserve'))!;
      await writeFile(join(spool.directory, name), '{"incomplete":');
      expect(await spool.reconcileOrphanReservations(store)).toBe(0);
      expect(await readdir(spool.directory)).toEqual([name]);
    } finally { store.close(); }
  });

  it('durably persists and removes an idempotent Worker recovery handoff', async () => {
    const spool = new ExecutionReceiptSpool(join(await root(), 'handoffs'));
    const handoff = {
      version: 1 as const,
      workerIdentity: 'worker-spool-test',
      createdAt: 1_800_000_000_000,
      handoff: {
        executionId: 'handoff-execution',
        evidence: [{
          id: 'handoff-evidence',
          evidence: {
            version: 1 as const,
            executionId: 'handoff-execution',
            evidenceType: 'process_stopped' as const,
            createdAt: 1_800_000_000_000,
            payload: { executionId: 'handoff-execution' },
            signature: 'c2lnbmF0dXJl',
          },
        }],
      },
    };
    expect(await spool.persistRecoveryHandoff(handoff)).toEqual({ replayed: false });
    expect(await spool.persistRecoveryHandoff(handoff)).toEqual({ replayed: true });
    expect(await spool.listRecoveryHandoffs()).toEqual([handoff]);
    expect(await spool.removeRecoveryHandoff('handoff-execution')).toBe(true);
    expect(await spool.removeRecoveryHandoff('handoff-execution')).toBe(false);
    expect(await spool.listRecoveryHandoffs()).toEqual([]);
  });

});

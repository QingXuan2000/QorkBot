import { createHash, randomUUID } from 'node:crypto';
import { homedir, release } from 'node:os';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const gatewayRoot = path.resolve(path.dirname(scriptPath), '../../../');
const defaultResultPath = path.join(path.dirname(scriptPath), 'results-wsl-async-writer-sigkill-recovery.json');

async function loadStore() {
  const { GatewayStore } = await import(pathToFileURL(path.join(gatewayRoot, 'dist/modules/store/sqlite-store.js')).href);
  return GatewayStore;
}

function waitForMessage(child, matches, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for Writer process IPC message.'));
    }, timeoutMs);
    const onMessage = (message) => {
      if (!matches(message)) return;
      cleanup();
      resolve(message);
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('error', onError);
    };
    child.on('message', onMessage);
    child.on('error', onError);
  });
}

async function startWriter(dataDirectory, faultPoint) {
  const child = fork(scriptPath, ['--writer', dataDirectory, faultPoint], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const ready = await waitForMessage(child, (message) => message?.type === 'ready');
  if (ready.type !== 'ready') throw new Error('Writer process failed during startup.');
  return child;
}

async function stopWriter(child) {
  const stopped = waitForMessage(child, (message) => message?.type === 'stopped');
  child.send({ type: 'stop' });
  await stopped;
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const result = await exited;
  if (result.code !== 0 || result.signal !== null) throw new Error('Writer process did not stop cleanly.');
}

async function killWriter(child) {
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  if (!child.kill('SIGKILL')) throw new Error('SIGKILL was not delivered to the Writer process.');
  const result = await exited;
  if (result.signal !== 'SIGKILL') throw new Error('Writer process did not exit from SIGKILL.');
  return result;
}

if (process.argv[2] === '--writer') {
  const dataDirectory = process.argv[3];
  const faultPoint = process.argv[4] ?? 'none';
  if (!dataDirectory || !['none', 'before_commit', 'after_commit'].includes(faultPoint)) {
    throw new Error('Invalid Writer process arguments.');
  }
  const GatewayStore = await loadStore();
  const store = await GatewayStore.open(dataDirectory);
  store.transaction((db) => {
    db.exec('CREATE TABLE IF NOT EXISTS s7_writer_effects (operation_id TEXT PRIMARY KEY, applied_value INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS s7_writer_commit_ledger (operation_id TEXT PRIMARY KEY, operation TEXT NOT NULL, payload_sha256 TEXT NOT NULL, result_json TEXT NOT NULL, committed_at INTEGER NOT NULL);');
  });
  process.send({ type: 'ready' });
  process.on('message', (message) => {
    if (message?.type === 'stop') {
      store.close();
      process.send({ type: 'stopped' });
      setTimeout(() => process.exit(0), 25);
      return;
    }
    if (message?.type !== 'write') return;
    try {
      if (typeof message.operationId !== 'string' || message.operationId.length < 1 || message.operationId.length > 128) {
        throw new Error('Invalid operationId.');
      }
      if (message.operation !== 'increment' || !message.payload || !Number.isSafeInteger(message.payload.amount)
        || message.payload.amount < 1 || message.payload.amount > 1000) {
        throw new Error('Invalid operation or payload.');
      }
      const payloadJson = JSON.stringify(message.payload);
      if (Buffer.byteLength(payloadJson, 'utf8') > 64 * 1024) throw new Error('Payload exceeds the configured limit.');
      const payloadSha256 = createHash('sha256').update(payloadJson).digest('hex');
      const prior = store.read((db) => db.prepare('SELECT operation,payload_sha256,result_json FROM s7_writer_commit_ledger WHERE operation_id=?')
        .get(message.operationId));
      if (prior) {
        if (prior.operation !== message.operation || prior.payload_sha256 !== payloadSha256) {
          throw new Error('operationId was reused with different input.');
        }
        process.send({ type: 'result', id: message.id, replayed: true, result: JSON.parse(prior.result_json) });
        return;
      }
      const result = { appliedValue: message.payload.amount };
      store.transaction((db) => {
        db.prepare('INSERT INTO s7_writer_effects(operation_id,applied_value) VALUES (?,?)')
          .run(message.operationId, message.payload.amount);
        db.prepare('INSERT INTO s7_writer_commit_ledger(operation_id,operation,payload_sha256,result_json,committed_at) VALUES (?,?,?,?,?)')
          .run(message.operationId, message.operation, payloadSha256, JSON.stringify(result), Date.now());
        if (faultPoint === 'before_commit') {
          process.send({ type: 'fault_point', point: 'after_writes_before_commit', id: message.id });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
        }
      });
      if (faultPoint === 'after_commit') {
        process.send({ type: 'fault_point', point: 'after_commit_before_ack', id: message.id });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
        return;
      }
      process.send({ type: 'result', id: message.id, replayed: false, result });
    } catch (error) {
      process.send({ type: 'failure', id: message.id,
        error: error instanceof Error ? error.message : String(error) });
    }
  });
} else {
  async function main() {
    if (process.platform !== 'linux') throw new Error('Writer SIGKILL spike requires Linux.');
    if (execFileSync('/usr/bin/findmnt', ['-T', homedir(), '-no', 'FSTYPE'], { encoding: 'utf8' }).trim() !== 'ext4') {
      throw new Error('Writer SIGKILL spike requires an ext4 Linux home filesystem.');
    }
    const root = await mkdtemp(path.join(homedir(), '.qorkbot-s7-writer-sigkill-'));
    const dataDirectory = path.join(root, 'data');
    await mkdir(dataDirectory);
    const beforeId = randomUUID();
    const afterId = randomUUID();
    const beforePayload = { amount: 11 };
    const afterPayload = { amount: 17 };
    let child;
    try {
      child = await startWriter(dataDirectory, 'before_commit');
      const beforeMarker = waitForMessage(child, (message) => message?.type === 'fault_point');
      child.send({ type: 'write', id: 1, operationId: beforeId, operation: 'increment', payload: beforePayload });
      const beforeFault = await beforeMarker;
      if (beforeFault.point !== 'after_writes_before_commit') throw new Error('Writer missed the in-transaction fault point.');
      const beforeExit = await killWriter(child);
      child = undefined;

      const GatewayStore = await loadStore();
      let store = await GatewayStore.open(dataDirectory);
      const rolledBack = store.read((db) => db.prepare('SELECT (SELECT count(*) FROM s7_writer_effects WHERE operation_id=?) AS effects, (SELECT count(*) FROM s7_writer_commit_ledger WHERE operation_id=?) AS ledger')
        .get(beforeId, beforeId));
      store.close();
      if (Number(rolledBack.effects) !== 0 || Number(rolledBack.ledger) !== 0) {
        throw new Error('SIGKILL during an uncommitted transaction left a partial row.');
      }

      child = await startWriter(dataDirectory, 'none');
      const retryResponse = waitForMessage(child, (message) => message?.id === 2);
      child.send({ type: 'write', id: 2, operationId: beforeId, operation: 'increment', payload: beforePayload });
      const retry = await retryResponse;
      if (retry.type !== 'result' || retry.replayed !== false) throw new Error('Pre-COMMIT operation did not retry after WAL recovery.');
      const duplicateResponse = waitForMessage(child, (message) => message?.id === 3);
      child.send({ type: 'write', id: 3, operationId: beforeId, operation: 'increment', payload: beforePayload });
      const duplicate = await duplicateResponse;
      if (duplicate.type !== 'result' || duplicate.replayed !== true) throw new Error('Duplicate committed operation was not recovered.');
      await stopWriter(child);
      child = undefined;

      child = await startWriter(dataDirectory, 'after_commit');
      const afterMarker = waitForMessage(child, (message) => message?.type === 'fault_point');
      child.send({ type: 'write', id: 4, operationId: afterId, operation: 'increment', payload: afterPayload });
      const afterFault = await afterMarker;
      if (afterFault.point !== 'after_commit_before_ack') throw new Error('Writer missed the post-COMMIT/pre-ACK fault point.');
      const afterExit = await killWriter(child);
      child = undefined;

      child = await startWriter(dataDirectory, 'none');
      const replayResponse = waitForMessage(child, (message) => message?.id === 5);
      child.send({ type: 'write', id: 5, operationId: afterId, operation: 'increment', payload: afterPayload });
      const replay = await replayResponse;
      if (replay.type !== 'result' || replay.replayed !== true || replay.result.appliedValue !== afterPayload.amount) {
        throw new Error('Post-COMMIT operation result was not recovered from ledger.');
      }
      const mismatchResponse = waitForMessage(child, (message) => message?.id === 6);
      child.send({ type: 'write', id: 6, operationId: afterId, operation: 'increment', payload: { amount: 18 } });
      const mismatch = await mismatchResponse;
      if (mismatch.type !== 'failure' || !mismatch.error.includes('reused with different input')) {
        throw new Error('Changed input for the same operation ID was accepted.');
      }
      await stopWriter(child);
      child = undefined;

      store = await GatewayStore.open(dataDirectory);
      const finalState = store.read((db) => db.prepare('SELECT count(*) AS effects, (SELECT count(*) FROM s7_writer_commit_ledger WHERE operation_id IN (?,?)) AS ledger, COALESCE(sum(applied_value),0) AS total FROM s7_writer_effects WHERE operation_id IN (?,?)')
        .get(beforeId, afterId, beforeId, afterId));
      store.close();
      if (Number(finalState.effects) !== 2 || Number(finalState.ledger) !== 2 || Number(finalState.total) !== 28) {
        throw new Error('Unexpected durable state after SIGKILL recovery: ' + JSON.stringify(finalState));
      }
      const result = {
        schemaVersion: 1,
        startedAt: new Date().toISOString(),
        host: { release: release(), node: process.version },
        scenario: 'Separate Writer Node processes received SIGKILL during an uncommitted transaction and after COMMIT before ACK, with SQLite reopen and operation-ledger reconciliation between.',
        checks: {
          preCommitExitSignal: beforeExit.signal,
          preCommitEffectRowsAfterReopen: Number(rolledBack.effects),
          preCommitLedgerRowsAfterReopen: Number(rolledBack.ledger),
          preCommitOperationAppliedAfterRetry: retry.replayed === false,
          duplicateOperationReturnedFromLedger: duplicate.replayed === true,
          postCommitExitSignal: afterExit.signal,
          postCommitResultReplayedFromLedger: replay.replayed === true,
          changedPayloadForSameOperationIdRejected: mismatch.type === 'failure',
          finalDomainEffects: Number(finalState.effects),
          finalLedgerRows: Number(finalState.ledger),
          finalPersistedValueTotal: Number(finalState.total),
          gatewayStoreIntegrityAndOwnershipChecksPassedOnReopen: true,
        },
        limitation: 'This is a protocol spike with side tables on actual Gateway schema. It validates process SIGKILL recovery at controlled points, not power loss, storage-device failure, production transaction-family migration, or full Gateway integration.',
      };
      const outputPath = path.resolve(process.argv[2] ?? defaultResultPath);
      await writeFile(outputPath, JSON.stringify(result, null, 2) + '\n');
      console.log(JSON.stringify({ outputPath, checks: result.checks }, null, 2));
    } finally {
      if (child) {
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise((resolve) => {
            child.once('exit', resolve);
            child.kill('SIGKILL');
          });
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  }
  await main();
}

import { createHash, randomUUID } from 'node:crypto';
import { homedir, release } from 'node:os';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const gatewayRoot = path.resolve(path.dirname(scriptPath), '../../../');
const defaultResultPath = path.join(path.dirname(scriptPath), 'results-wsl-async-writer-commit-recovery.json');

async function loadStore() {
  const { GatewayStore } = await import(pathToFileURL(path.join(gatewayRoot, 'dist/modules/store/sqlite-store.js')).href);
  return GatewayStore;
}

function waitForMessage(worker, matches, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for Writer Thread message.'));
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
      worker.off('message', onMessage);
      worker.off('error', onError);
    };
    worker.on('message', onMessage);
    worker.on('error', onError);
  });
}

if (!isMainThread) {
  if (workerData?.role !== 's7-ledger-writer' || typeof workerData.dataDirectory !== 'string') {
    throw new Error('Invalid S7 Writer Thread configuration.');
  }
  const GatewayStore = await loadStore();
  const store = await GatewayStore.open(workerData.dataDirectory);
  store.transaction((db) => {
    db.exec('CREATE TABLE IF NOT EXISTS s7_writer_effects (operation_id TEXT PRIMARY KEY, applied_value INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS s7_writer_commit_ledger (operation_id TEXT PRIMARY KEY, operation TEXT NOT NULL, payload_sha256 TEXT NOT NULL, result_json TEXT NOT NULL, committed_at INTEGER NOT NULL);');
  });
  parentPort.postMessage({ type: 'ready' });
  parentPort.on('message', (message) => {
    if (message?.type === 'stop') {
      store.close();
      parentPort.postMessage({ type: 'stopped' });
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
        parentPort.postMessage({ type: 'result', id: message.id, replayed: true, result: JSON.parse(prior.result_json) });
        return;
      }
      const result = { appliedValue: message.payload.amount };
      store.transaction((db) => {
        const concurrent = db.prepare('SELECT operation,payload_sha256,result_json FROM s7_writer_commit_ledger WHERE operation_id=?')
          .get(message.operationId);
        if (concurrent) {
          if (concurrent.operation !== message.operation || concurrent.payload_sha256 !== payloadSha256) {
            throw new Error('operationId was concurrently reused with different input.');
          }
          return;
        }
        db.prepare('INSERT INTO s7_writer_effects(operation_id,applied_value) VALUES (?,?)')
          .run(message.operationId, message.payload.amount);
        db.prepare('INSERT INTO s7_writer_commit_ledger(operation_id,operation,payload_sha256,result_json,committed_at) VALUES (?,?,?,?,?)')
          .run(message.operationId, message.operation, payloadSha256, JSON.stringify(result), Date.now());
        if (workerData.faultDuringTransaction === true) {
          parentPort.postMessage({ type: 'fault_point', point: 'after_writes_before_commit', id: message.id });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
        }
      });
      if (workerData.faultAfterCommit === true) {
        parentPort.postMessage({ type: 'fault_point', point: 'after_commit_before_ack', id: message.id });
        setInterval(() => {}, 60_000);
        return;
      }
      parentPort.postMessage({ type: 'result', id: message.id, replayed: false, result });
    } catch (error) {
      parentPort.postMessage({ type: 'failure', id: message.id,
        error: error instanceof Error ? error.message : String(error) });
    }
  });
} else {
  async function main() {
    if (process.platform !== 'linux') throw new Error('Async Writer contract spike requires Linux.');
    if (execFileSync('/usr/bin/findmnt', ['-T', homedir(), '-no', 'FSTYPE'], { encoding: 'utf8' }).trim() !== 'ext4') {
      throw new Error('Async Writer contract spike requires an ext4 Linux home filesystem.');
    }
    const root = await mkdtemp(path.join(homedir(), '.qorkbot-s7-async-writer-'));
    const dataDirectory = path.join(root, 'data');
    await mkdir(dataDirectory);
    const uncommittedOperationId = randomUUID();
    const committedOperationId = randomUUID();
    const uncommittedPayload = { amount: 11 };
    const committedPayload = { amount: 17 };
    let failedWorker;
    let writer;
    try {
      failedWorker = new Worker(scriptPath, { workerData: { role: 's7-ledger-writer', dataDirectory, faultDuringTransaction: true } });
      await waitForMessage(failedWorker, (message) => message?.type === 'ready');
      const transactionMarker = waitForMessage(failedWorker, (message) => message?.type === 'fault_point');
      failedWorker.postMessage({ type: 'write', id: 1, operationId: uncommittedOperationId, operation: 'increment', payload: uncommittedPayload });
      const transactionFault = await transactionMarker;
      if (transactionFault.point !== 'after_writes_before_commit') throw new Error('Writer did not reach the in-transaction fault point.');
      await failedWorker.terminate();
      failedWorker = undefined;

      const GatewayStore = await loadStore();
      let store = await GatewayStore.open(dataDirectory);
      const rolledBack = store.read((db) => db.prepare('SELECT (SELECT count(*) FROM s7_writer_effects WHERE operation_id=?) AS effects, (SELECT count(*) FROM s7_writer_commit_ledger WHERE operation_id=?) AS ledger')
        .get(uncommittedOperationId, uncommittedOperationId));
      store.close();
      if (Number(rolledBack.effects) !== 0 || Number(rolledBack.ledger) !== 0) {
        throw new Error('An interrupted transaction left a partial effect or commit-ledger row.');
      }

      writer = new Worker(scriptPath, { workerData: { role: 's7-ledger-writer', dataDirectory } });
      await waitForMessage(writer, (message) => message?.type === 'ready');
      const writeRequest = async (id, operationId, payload) => {
        const response = waitForMessage(writer, (message) => message?.id === id);
        writer.postMessage({ type: 'write', id, operationId, operation: 'increment', payload });
        return response;
      };
      const recoveredWrite = await writeRequest(2, uncommittedOperationId, uncommittedPayload);
      if (recoveredWrite.type !== 'result' || recoveredWrite.replayed !== false) {
        throw new Error('The operation with no commit-ledger row was not safely applied after reopen.');
      }
      const duplicateWrite = await writeRequest(3, uncommittedOperationId, uncommittedPayload);
      if (duplicateWrite.type !== 'result' || duplicateWrite.replayed !== true) {
        throw new Error('A duplicate committed operation was not returned from the ledger.');
      }
      const stopped = waitForMessage(writer, (message) => message?.type === 'stopped');
      writer.postMessage({ type: 'stop' });
      await stopped;
      await writer.terminate();
      writer = undefined;

      failedWorker = new Worker(scriptPath, { workerData: { role: 's7-ledger-writer', dataDirectory, faultAfterCommit: true } });
      await waitForMessage(failedWorker, (message) => message?.type === 'ready');
      const commitMarker = waitForMessage(failedWorker, (message) => message?.type === 'fault_point');
      failedWorker.postMessage({ type: 'write', id: 4, operationId: committedOperationId, operation: 'increment', payload: committedPayload });
      const commitFault = await commitMarker;
      if (commitFault.point !== 'after_commit_before_ack') throw new Error('Writer did not reach the post-commit/pre-ACK fault point.');
      await failedWorker.terminate();
      failedWorker = undefined;

      writer = new Worker(scriptPath, { workerData: { role: 's7-ledger-writer', dataDirectory } });
      await waitForMessage(writer, (message) => message?.type === 'ready');
      const replayResponse = waitForMessage(writer, (message) => message?.type === 'result' && message.id === 5);
      writer.postMessage({ type: 'write', id: 5, operationId: committedOperationId, operation: 'increment', payload: committedPayload });
      const replay = await replayResponse;
      if (replay.replayed !== true || replay.result.appliedValue !== committedPayload.amount) {
        throw new Error('Reconciliation did not return the committed result as a replay.');
      }

      const mismatchResponse = waitForMessage(writer, (message) => message?.id === 6);
      writer.postMessage({ type: 'write', id: 6, operationId: committedOperationId, operation: 'increment', payload: { amount: 18 } });
      const mismatch = await mismatchResponse;
      if (mismatch.type !== 'failure' || !mismatch.error.includes('reused with different input')) {
        throw new Error('The commit ledger did not reject operationId reuse with different input.');
      }

      const stopAfterReplay = waitForMessage(writer, (message) => message?.type === 'stopped');
      writer.postMessage({ type: 'stop' });
      await stopAfterReplay;
      await writer.terminate();
      writer = undefined;

      store = await GatewayStore.open(dataDirectory);
      const state = store.read((db) => db.prepare('SELECT count(*) AS effects, (SELECT count(*) FROM s7_writer_commit_ledger WHERE operation_id IN (?,?)) AS ledger, COALESCE(sum(applied_value),0) AS total FROM s7_writer_effects WHERE operation_id IN (?,?)')
        .get(uncommittedOperationId, committedOperationId, uncommittedOperationId, committedOperationId));
      store.close();
      if (Number(state.effects) !== 2 || Number(state.ledger) !== 2 || Number(state.total) !== 28) {
        throw new Error('Unexpected durable state after Writer recovery: ' + JSON.stringify(state));
      }
      const result = {
        schemaVersion: 2,
        startedAt: new Date().toISOString(),
        host: { release: release(), node: process.version },
        scenario: 'One Writer was terminated with DML and ledger writes inside an uncommitted transaction; another committed atomically but exited before its result ACK.',
        operationIds: { interruptedTransaction: uncommittedOperationId, committedBeforeAckLoss: committedOperationId },
        checks: {
          faultInsideTransactionBeforeCommit: true,
          interruptedTransactionEffectRowsAfterReopen: Number(rolledBack.effects),
          interruptedTransactionLedgerRowsAfterReopen: Number(rolledBack.ledger),
          missingLedgerOperationSafelyAppliedAfterReopen: recoveredWrite.replayed === false,
          duplicateOperationReturnedFromLedger: duplicateWrite.replayed === true,
          faultAfterCommitBeforeAck: true,
          replayReturnedCommittedResult: replay.replayed === true,
          differentPayloadForSameOperationIdRejected: mismatch.type === 'failure',
          domainEffects: Number(state.effects),
          ledgerRows: Number(state.ledger),
          persistedValueTotal: Number(state.total),
          gatewayStoreIntegrityAndOwnershipChecksPassedOnReopen: true,
        },
        limitation: 'Isolated protocol spike on actual Gateway schema with spike-only side tables; Worker Thread termination is not process SIGKILL or power-loss injection during SQLite COMMIT, and production transaction families are not migrated.',
      };
      const outputPath = path.resolve(process.argv[2] ?? defaultResultPath);
      await writeFile(outputPath, JSON.stringify(result, null, 2) + '\n');
      console.log(JSON.stringify({ outputPath, checks: result.checks }, null, 2));
    } finally {
      if (failedWorker) await failedWorker.terminate();
      if (writer) await writer.terminate();
      await rm(root, { recursive: true, force: true });
    }
  }
  await main();
}

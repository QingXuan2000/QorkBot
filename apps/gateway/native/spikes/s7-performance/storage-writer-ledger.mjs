import { randomUUID } from 'node:crypto';
import { homedir, release } from 'node:os';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync, fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GatewayStore } from '../../../src/modules/store/sqlite-store.ts';
import {
  encodeStorageWriteResult, parseStorageWriteRequest, storagePayloadSha256,
} from '../../../src/modules/store/async-writer-protocol.ts';

const scriptPath = fileURLToPath(import.meta.url);
const defaultResultPath = path.join(path.dirname(scriptPath), 'results-wsl-storage-writer-ledger.json');
const stateKey = 's7-storage-writer-ledger-probe-total';

function waitForMessage(child, matches, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Timed out waiting for storage Writer process IPC.')); }, timeoutMs);
    const onMessage = (message) => { if (!matches(message)) return; cleanup(); resolve(message); };
    const onError = (error) => { cleanup(); reject(error); };
    const cleanup = () => { clearTimeout(timer); child.off('message', onMessage); child.off('error', onError); };
    child.on('message', onMessage); child.on('error', onError);
  });
}

async function stopWriter(child) {
  const stopped = waitForMessage(child, (message) => message?.type === 'stopped');
  child.send({ type: 'stop' });
  await stopped;
  const result = await new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  if (result.code !== 0 || result.signal !== null) throw new Error('Storage Writer did not stop cleanly.');
}

async function killWriter(child) {
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  if (!child.kill('SIGKILL')) throw new Error('Could not send SIGKILL to the storage Writer.');
  const result = await exited;
  if (result.signal !== 'SIGKILL') throw new Error('Storage Writer did not exit from SIGKILL.');
  return result;
}

async function startWriter(dataDirectory, faultPoint) {
  const child = fork(scriptPath, ['--writer', dataDirectory, faultPoint], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const ready = await waitForMessage(child, (message) => message?.type === 'ready');
  if (ready.type !== 'ready') throw new Error('Storage Writer failed during startup.');
  return child;
}

function sendCommand(child, id, operationId, amount) {
  const payload = { amount };
  const request = {
    protocolVersion: 1, operationId, operation: 's7.test.increment', payload,
    payloadSha256: storagePayloadSha256(payload), priority: 'critical',
  };
  const frame = JSON.stringify(request);
  const response = waitForMessage(child, (message) => message?.id === id);
  child.send({ type: 'write_frame', id, frame });
  return response;
}

if (process.argv[2] === '--writer') {
  const dataDirectory = process.argv[3];
  const faultPoint = process.argv[4] ?? 'none';
  if (!dataDirectory || !['none', 'before_commit', 'after_commit'].includes(faultPoint)) {
    throw new Error('Invalid storage Writer fixture arguments.');
  }
  const store = await GatewayStore.open(dataDirectory);
  process.send({ type: 'ready', schemaVersion: store.getDiagnostics().schemaVersion });
  process.on('message', (message) => {
    if (message?.type === 'stop') {
      store.close();
      process.send({ type: 'stopped' });
      setTimeout(() => process.exit(0), 25);
      return;
    }
    if (message?.type !== 'write_frame' || typeof message.frame !== 'string'
      || !Number.isSafeInteger(message.id) || message.id < 1) return process.exit(65);
    let request;
    try { request = parseStorageWriteRequest(message.frame); }
    catch (error) {
      process.send({ type: 'storage.error', id: message.id, error: error instanceof Error ? error.message : 'invalid_request' });
      return;
    }
    if (request.operation !== 's7.test.increment' || request.priority !== 'critical'
      || !request.payload || typeof request.payload !== 'object' || Array.isArray(request.payload)
      || Object.keys(request.payload).length !== 1 || !Number.isSafeInteger(request.payload.amount)
      || request.payload.amount < 1 || request.payload.amount > 1000) {
      process.send({ type: 'storage.error', id: message.id, error: 'operation_payload_invalid' });
      return;
    }
    try {
      let result;
      store.transaction((db) => {
        const prior = db.prepare(`SELECT operation,payload_sha256,result_json,data_epoch,event_id
          FROM storage_commit_ledger WHERE operation_id=?`).get(request.operationId);
        if (prior) {
          if (prior.operation !== request.operation || prior.payload_sha256 !== request.payloadSha256) {
            throw new Error('operation_id_payload_mismatch');
          }
          result = JSON.parse(prior.result_json);
          return;
        }
        const row = db.prepare('SELECT value FROM system_state WHERE state_key=?').get(stateKey);
        if (!row) throw new Error('fixture_state_missing');
        const current = JSON.parse(row.value);
        if (!Number.isSafeInteger(current)) throw new Error('fixture_state_invalid');
        const next = current + request.payload.amount;
        result = { total: next, appliedAmount: request.payload.amount };
        db.prepare('UPDATE system_state SET value=?,updated_at=? WHERE state_key=?')
          .run(JSON.stringify(next), Date.now(), stateKey);
        db.prepare(`INSERT INTO storage_commit_ledger
          (operation_id,operation,payload_sha256,result_json,data_epoch,event_id,committed_at)
          VALUES (?,?,?,?,NULL,NULL,?)`).run(request.operationId, request.operation, request.payloadSha256, JSON.stringify(result), Date.now());
        if (faultPoint === 'before_commit') {
          process.send({ type: 'fault_point', point: 'after_domain_and_ledger_dml_before_commit', id: message.id });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
        }
      });
      if (faultPoint === 'after_commit') {
        process.send({ type: 'fault_point', point: 'after_commit_before_business_ack', id: message.id });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
        return;
      }
      process.send({ type: 'storage.result', id: message.id,
        frame: encodeStorageWriteResult({ protocolVersion: 1, operationId: request.operationId,
          outcome: 'committed', result }) });
    } catch (error) {
      process.send({ type: 'storage.error', id: message.id,
        error: error instanceof Error ? error.message : 'storage_write_failed' });
    }
  });
} else {
  async function main() {
    if (process.platform !== 'linux') throw new Error('Storage Writer ledger spike requires Linux.');
    if (execFileSync('/usr/bin/findmnt', ['-T', homedir(), '-no', 'FSTYPE'], { encoding: 'utf8' }).trim() !== 'ext4') {
      throw new Error('Storage Writer ledger spike requires an ext4 Linux home filesystem.');
    }
    const root = await mkdtemp(path.join(homedir(), '.qorkbot-s7-storage-writer-ledger-'));
    const dataDirectory = path.join(root, 'data');
    await mkdir(dataDirectory);
    let child;
    const preCommitOperationId = randomUUID();
    const postCommitOperationId = randomUUID();
    try {
      let store = await GatewayStore.open(dataDirectory);
      const schemaVersion = store.getDiagnostics().schemaVersion;
      store.transaction((db) => db.prepare('INSERT INTO system_state(state_key,value,updated_at) VALUES (?,?,?)')
        .run(stateKey, JSON.stringify(0), Date.now()));
      store.close();

      child = await startWriter(dataDirectory, 'before_commit');
      const preCommitFault = waitForMessage(child, (message) => message?.type === 'fault_point');
      child.send({ type: 'write_frame', id: 1, frame: JSON.stringify({
        protocolVersion: 1, operationId: preCommitOperationId, operation: 's7.test.increment',
        payload: { amount: 11 }, payloadSha256: storagePayloadSha256({ amount: 11 }), priority: 'critical',
      }) });
      const before = await preCommitFault;
      if (before.point !== 'after_domain_and_ledger_dml_before_commit') throw new Error('Writer did not reach pre-COMMIT fault point.');
      const preCommitExit = await killWriter(child); child = undefined;

      store = await GatewayStore.open(dataDirectory);
      const rolledBack = store.read((db) => ({
        total: JSON.parse(db.prepare('SELECT value FROM system_state WHERE state_key=?').get(stateKey).value),
        ledger: Number(db.prepare('SELECT count(*) AS count FROM storage_commit_ledger WHERE operation_id=?').get(preCommitOperationId).count),
      }));
      store.close();
      if (rolledBack.total !== 0 || rolledBack.ledger !== 0) throw new Error('Pre-COMMIT termination left partial domain or ledger state.');

      child = await startWriter(dataDirectory, 'none');
      const retryPromise = sendCommand(child, 2, preCommitOperationId, 11);
      const retryRaw = await retryPromise;
      if (retryRaw.type !== 'storage.result' || JSON.parse(retryRaw.frame).result.total !== 11) throw new Error('Pre-COMMIT command did not retry successfully.');
      const duplicateRaw = await sendCommand(child, 3, preCommitOperationId, 11);
      if (duplicateRaw.type !== 'storage.result' || JSON.parse(duplicateRaw.frame).result.total !== 11) throw new Error('Duplicate command did not return its committed result.');
      await stopWriter(child); child = undefined;

      child = await startWriter(dataDirectory, 'after_commit');
      const postCommitFault = waitForMessage(child, (message) => message?.type === 'fault_point');
      child.send({ type: 'write_frame', id: 4, frame: JSON.stringify({
        protocolVersion: 1, operationId: postCommitOperationId, operation: 's7.test.increment',
        payload: { amount: 17 }, payloadSha256: storagePayloadSha256({ amount: 17 }), priority: 'critical',
      }) });
      const after = await postCommitFault;
      if (after.point !== 'after_commit_before_business_ack') throw new Error('Writer did not reach post-COMMIT fault point.');
      const postCommitExit = await killWriter(child); child = undefined;

      child = await startWriter(dataDirectory, 'none');
      const replay = await sendCommand(child, 5, postCommitOperationId, 17);
      if (replay.type !== 'storage.result' || JSON.parse(replay.frame).result.total !== 28) throw new Error('Post-COMMIT result was not recovered from the production ledger.');
      const mismatch = await sendCommand(child, 6, postCommitOperationId, 18);
      if (mismatch.type !== 'storage.error' || mismatch.error !== 'operation_id_payload_mismatch') throw new Error('Changed payload for a committed operation was not rejected.');
      await stopWriter(child); child = undefined;

      store = await GatewayStore.open(dataDirectory);
      const final = store.read((db) => ({
        total: JSON.parse(db.prepare('SELECT value FROM system_state WHERE state_key=?').get(stateKey).value),
        ledger: Number(db.prepare('SELECT count(*) AS count FROM storage_commit_ledger WHERE operation_id IN (?,?)')
          .get(preCommitOperationId, postCommitOperationId).count),
      }));
      store.close();
      if (final.total !== 28 || final.ledger !== 2) throw new Error('Unexpected final domain state or production ledger count.');

      const result = {
        schemaVersion: 1, startedAt: new Date().toISOString(), host: { release: release(), node: process.version },
        fixtureSchemaVersion: schemaVersion,
        scenario: 'Separate Writer processes use the production bounded storage protocol and migration-backed commit ledger with a test-only allow-listed increment command over system_state.',
        checks: {
          preCommitExitSignal: preCommitExit.signal, preCommitDomainStateAfterReopen: rolledBack.total,
          preCommitLedgerRowsAfterReopen: rolledBack.ledger, preCommitRetryAppliedOnce: true,
          duplicateReturnedCommittedResult: true, postCommitExitSignal: postCommitExit.signal,
          postCommitResultReplayedFromProductionLedger: true, changedPayloadRejected: true,
          finalDomainValue: final.total, finalOperationLedgerRows: final.ledger,
          integrityForeignKeysMigrationsAndOwnershipPassedOnEveryReopen: true,
        },
        limitation: 'The commit ledger and IPC schemas are production migrations; the increment handler and Writer process remain a spike, not a Gateway production write-path cutover. Fault injection is at controlled points around COMMIT, not inside the SQLite COMMIT syscall or during power loss.',
      };
      const outputPath = path.resolve(process.argv[2] ?? defaultResultPath);
      await writeFile(outputPath, JSON.stringify(result, null, 2) + '\n');
      console.log(JSON.stringify({ outputPath, checks: result.checks }, null, 2));
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) await killWriter(child);
      await rm(root, { recursive: true, force: true });
    }
  }
  await main();
}

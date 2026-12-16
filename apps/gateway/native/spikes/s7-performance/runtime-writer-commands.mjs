import { randomUUID } from 'node:crypto';
import { homedir, release } from 'node:os';
import { access, mkdtemp, mkdir, rm, unlink, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { execFileSync, fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AsyncStorageWriteQueue } from '../../../src/modules/store/async-writer-queue.ts';
import { GatewayStore } from '../../../src/modules/store/sqlite-store.ts';
import { ModelRoutingCatalog } from '../../../src/modules/model/routing-catalog.ts';
import { BotRuntime } from '../../../src/modules/runtime/bot-runtime.ts';
import { parseStorageWriteRequest, storagePayloadSha256 } from '../../../src/modules/store/async-writer-protocol.ts';
import { StorageWriteCommandProcessor } from '../../../src/modules/store/storage-write-processor.ts';
import { registerStorageWriterCommands } from '../../../src/modules/store/storage-writer-command-registry.ts';
import pino from 'pino';

const scriptPath = fileURLToPath(import.meta.url);
const defaultResultPath = path.join(path.dirname(scriptPath), 'results-wsl-runtime-writer-commands.json');
const writerQueues = new WeakMap();
let commandValidator;

function fixtureConfig(dataDirectory) {
  return {
    dataDir: dataDirectory,
    logLevel: 'silent',
    default_provider: 'mock',
    providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
    tools: { mode: 'mock' },
    storage: {
      control_plane: { run_reservation_bytes: 16 * 1024 ** 2 },
      wal: { checkpoint_threshold_bytes: 1024 ** 2, pressure_threshold_bytes: 4 * 1024 ** 2, recovery_threshold_bytes: 2 * 1024 ** 2 },
    },
    retention: { enabled: false, streaming_events: '7d', settled_job_runs: '30d', unreferenced_tool_output: '30d' },
    workspace: { global: { min_free_disk_bytes: 1 } },
  };
}

function waitForMessage(child, matches, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Timed out waiting for Runtime Writer IPC.')); }, timeoutMs);
    const onMessage = (message) => { if (!matches(message)) return; cleanup(); resolve(message); };
    const onError = (error) => { cleanup(); reject(error); };
    const cleanup = () => { clearTimeout(timer); child.off('message', onMessage); child.off('error', onError); };
    child.on('message', onMessage); child.on('error', onError);
  });
}

function createRuntime(store, dataDirectory) {
  return new BotRuntime(store, {
    authorizeAdministrator: (id) => { if (id !== 'local-admin') throw new Error('not_admin'); },
    isSystemAvailable: () => true,
  });
}

class FaultInjectingStorageWriteCommandProcessor extends StorageWriteCommandProcessor {
  constructor(store, faultOperation, faultMarkerPath, faultStage) {
    super(store);
    this.faultOperation = faultOperation;
    this.faultMarkerPath = faultMarkerPath;
    this.faultStage = faultStage;
  }

  #block(request) {
    if (request.operation !== this.faultOperation) return;
    writeFileSync(this.faultMarkerPath, `${request.operationId}\n`, { mode: 0o600, flag: 'wx' });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
  }

  beforeCommit(request) {
    if (this.faultStage === 'before_commit') this.#block(request);
  }

  afterCommit(request) {
    if (this.faultStage === 'after_commit') this.#block(request);
  }
}

async function startWriter(dataDirectory, fault) {
  const args = ['--writer', dataDirectory];
  if (fault) args.push(fault.operation, fault.markerPath, fault.stage ?? 'after_commit');
  const child = fork(scriptPath, args, {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const ready = await waitForMessage(child, (message) => message?.type === 'ready');
  if (ready.type !== 'ready' || ready.schemaVersion !== 28) throw new Error('Production-registry Writer did not open the expected Store schema.');
  const pending = new Map();
  let nextId = 1;
  let exited = false;
  child.on('message', (message) => {
    if (!Number.isSafeInteger(message?.id)) return;
    const waiter = pending.get(message.id);
    if (!waiter || !['storage.result', 'storage.error'].includes(message.type)) return;
    pending.delete(message.id);
    if (message.type === 'storage.error') waiter.reject(new Error(message.error));
    else if (typeof message.frame === 'string') waiter.resolve(message.frame);
    else waiter.reject(new Error('Runtime Writer returned an invalid response.'));
  });
  child.once('exit', (code, signal) => {
    exited = true;
    for (const waiter of pending.values()) waiter.reject(new Error(`Runtime Writer exited before ACK (code=${code}, signal=${signal}).`));
    pending.clear();
  });
  const queue = new AsyncStorageWriteQueue({
    sizeOf: (frame) => Buffer.byteLength(frame, 'utf8'),
    execute: (frame) => new Promise((resolve, reject) => {
      if (exited || !child.connected) { reject(new Error('Runtime Writer IPC is unavailable; command outcome may be unknown.')); return; }
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.send({ type: 'write_frame', id, frame }, (error) => {
        if (!error) return;
        pending.delete(id);
        reject(error);
      });
    }),
  });
  writerQueues.set(child, queue);
  return child;
}

async function stopWriter(child) {
  await writerQueues.get(child)?.close({ rejectQueuedStreaming: false });
  const stopped = waitForMessage(child, (message) => message?.type === 'stopped');
  child.send({ type: 'stop' });
  await stopped;
  const exit = await new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  if (exit.code !== 0 || exit.signal !== null) throw new Error('Runtime Writer did not close cleanly.');
}

async function killWriter(child) {
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.kill('SIGKILL');
  const result = await exited;
  if (result.signal !== 'SIGKILL') throw new Error('Runtime Writer fault process was not SIGKILLed.');
}

async function waitForMarker(markerPath, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { await access(markerPath); return; }
    catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
  }
  throw new Error('Timed out waiting for Runtime Writer commit fault marker.');
}

async function submitAfterCommitAckLoss(dataDirectory, currentWriter, id, operationId, operation, payload, markerPath) {
  if (currentWriter) await stopWriter(currentWriter);
  const faultWriter = await startWriter(dataDirectory, { operation, markerPath, stage: 'after_commit' });
  const lostAck = submit(faultWriter, id, operationId, operation, payload).then(
    () => new Error('Runtime Writer unexpectedly returned an ACK before process termination.'),
    (error) => error,
  );
  await waitForMarker(markerPath);
  await killWriter(faultWriter);
  const outcome = await lostAck;
  if (!(outcome instanceof Error) || !outcome.message.includes('exited before ACK')) throw new Error('Post-COMMIT process death did not leave the command ACK uncertain.');
  const recoveredWriter = await startWriter(dataDirectory);
  const replay = await submit(recoveredWriter, id + 100, operationId, operation, payload);
  await unlink(markerPath);
  return { child: recoveredWriter, result: replay };
}

async function submitDuringTransactionKill(dataDirectory, currentWriter, id, operationId, operation, payload, markerPath) {
  if (currentWriter) await stopWriter(currentWriter);
  const faultWriter = await startWriter(dataDirectory, { operation, markerPath, stage: 'before_commit' });
  const lostAck = submit(faultWriter, id, operationId, operation, payload).then(
    () => new Error('Runtime Writer unexpectedly returned an ACK before process termination.'),
    (error) => error,
  );
  await waitForMarker(markerPath);
  await killWriter(faultWriter);
  const outcome = await lostAck;
  if (!(outcome instanceof Error) || !outcome.message.includes('exited before ACK')) throw new Error('Pre-COMMIT process death did not leave the command outcome unknown.');
  const recoveredWriter = await startWriter(dataDirectory);
  const replay = await submit(recoveredWriter, id + 100, operationId, operation, payload);
  await unlink(markerPath);
  return { child: recoveredWriter, result: replay };
}

async function submit(child, id, operationId, operation, payload) {
  const frame = JSON.stringify({ protocolVersion: 1, operationId, operation, payload,
    payloadSha256: storagePayloadSha256(payload), priority: 'critical' });
  const request = parseStorageWriteRequest(frame);
  if (!commandValidator) throw new Error('Production Storage Writer command registry is not initialized.');
  commandValidator.validateFrame(frame);
  const responseFrame = await writerQueues.get(child).submit(frame, { priority: request.priority });
  return JSON.parse(responseFrame);
}

if (process.argv[2] === '--writer') {
  const dataDirectory = process.argv[3];
  if (!dataDirectory) throw new Error('Runtime Writer Data Directory is required.');
  const store = await GatewayStore.open(dataDirectory);
  const faultOperation = process.argv[4];
  const faultMarkerPath = process.argv[5];
  const faultStage = process.argv[6] ?? 'after_commit';
  if ((faultOperation && !faultMarkerPath) || (!faultOperation && faultMarkerPath)
    || !['before_commit', 'after_commit'].includes(faultStage)) process.exit(65);
  const processor = new FaultInjectingStorageWriteCommandProcessor(store, faultOperation, faultMarkerPath, faultStage);
  registerStorageWriterCommands({ store, config: fixtureConfig(dataDirectory), logger: pino({ level: 'silent' }), processor });
  process.send({ type: 'ready', schemaVersion: store.getDiagnostics().schemaVersion });
  process.on('message', (message) => {
    if (message?.type === 'stop') {
      store.close(); process.send({ type: 'stopped' }); setTimeout(() => process.exit(0), 25); return;
    }
    if (message?.type !== 'write_frame' || typeof message.frame !== 'string' || !Number.isSafeInteger(message.id)) process.exit(65);
    try {
      const frame = processor.executeFrame(message.frame);
      process.send({ type: 'storage.result', id: message.id, frame });
    } catch (error) {
      process.send({ type: 'storage.error', id: message.id, error: error instanceof Error ? error.message : 'storage_write_failed' });
    }
  });
} else {
  async function main() {
    if (process.platform !== 'linux') throw new Error('Runtime Writer command spike requires Linux.');
    if (execFileSync('/usr/bin/findmnt', ['-T', homedir(), '-no', 'FSTYPE'], { encoding: 'utf8' }).trim() !== 'ext4') {
      throw new Error('Runtime Writer command spike requires an ext4 Linux home filesystem.');
    }
    const root = await mkdtemp(path.join(homedir(), '.qorkbot-s7-runtime-writer-commands-'));
    const dataDirectory = path.join(root, 'data');
    const workspacePath = path.join(root, 'workspace');
    const rollbackBotId = 's7-runtime-rollback-bot';
    const rollbackWorkspacePath = path.join(root, 'rollback-workspace');
    await mkdir(dataDirectory); await mkdir(workspacePath); await mkdir(rollbackWorkspacePath);
    const botId = 's7-runtime-bot';
    const principalId = 's7-runtime-client';
    const adminId = 'local-admin';
    const admissionOperationId = randomUUID();
    const claimOperationId = randomUUID();
    const settleOperationId = randomUUID();
    const rollbackAdmissionOperationId = randomUUID();
    const rollbackClaimOperationId = randomUUID();
    const rollbackSettleOperationId = randomUUID();
    let child;
    let validationStore;
    try {
      const store = await GatewayStore.open(dataDirectory);
      const routing = new ModelRoutingCatalog(store);
      store.transaction((db) => routing.syncConfiguredProviderInTransaction(db, {
        id: 'mock', name: 'Mock', protocol: 'mock', baseUrl: 'mock://local', credentialRef: null, priority: 100,
        models: [{ upstreamModelId: 'default', capabilities: ['text', 'streaming'] }],
        defaultModelId: 'default', isDefault: true, modelsDiscovered: false,
      }));
      store.transaction((db) => {
        db.prepare(`INSERT INTO principals(id,type,name,scope,status,created_at)
          VALUES (?,'user','S7 Runtime Admin','{"roles":["admin"]}','active',?),
                 (?,'user','S7 Runtime Client',?, 'active',?)`).run(adminId, Date.now(), principalId,
          JSON.stringify({ roles: ['client'], botIds: [botId, rollbackBotId] }), Date.now());
      });
      const runtime = createRuntime(store, dataDirectory);
      store.transaction((db) => runtime.createBotInTransaction(db, adminId, { id: botId, name: 'S7 Runtime Bot', workspacePath, model: 'default' }));
      store.transaction((db) => runtime.createBotInTransaction(db, adminId, { id: rollbackBotId, name: 'S7 Runtime Rollback Bot', workspacePath: rollbackWorkspacePath, model: 'default' }));
      store.close();
      validationStore = await GatewayStore.openReadOnly(dataDirectory);
      const validationProcessor = new StorageWriteCommandProcessor(validationStore);
      registerStorageWriterCommands({ store: validationStore, config: fixtureConfig(dataDirectory), logger: pino({ level: 'silent' }), processor: validationProcessor });
      commandValidator = validationProcessor;

      const admissionPayload = { principalId, botId, idempotencyKey: 's7-writer-admission-1',
        expectedHistoryRevision: 1, content: 'writer-backed runtime fixture' };
      let recovery = await submitAfterCommitAckLoss(dataDirectory, undefined, 1, admissionOperationId,
        'runtime.admission.admit', admissionPayload, path.join(root, 'runtime-admit-ack-lost.marker'));
      child = recovery.child;
      const admission = recovery.result;
      if (admission.result.status !== 'queued' || !admission.eventCursor) throw new Error('Runtime Admission did not recover its committed event cursor.');
      const admissionReplay = await submit(child, 2, admissionOperationId, 'runtime.admission.admit', admissionPayload);
      if (admissionReplay.result.runId !== admission.result.runId || admissionReplay.eventCursor.eventId !== admission.eventCursor.eventId) {
        throw new Error('Admission replay did not return its committed result and cursor.');
      }
      let mismatchRejected = false;
      try { await submit(child, 3, admissionOperationId, 'runtime.admission.admit', { ...admissionPayload, content: 'changed payload' }); }
      catch (error) { mismatchRejected = error instanceof Error && error.message === 'operation_id_payload_mismatch'; }
      if (!mismatchRejected) throw new Error('Changed Admission payload for the same operation ID was accepted.');

      recovery = await submitAfterCommitAckLoss(dataDirectory, child, 4, claimOperationId,
        'runtime.run.claim', { botId }, path.join(root, 'runtime-claim-ack-lost.marker'));
      child = recovery.child;
      const claim = recovery.result;
      if (claim.result.runId !== admission.result.runId || !Number.isSafeInteger(claim.result.runDeadlineAt) || !claim.eventCursor) {
        throw new Error('Runtime Claim did not recover the Admitted Run and Ownership.');
      }
      const settlementPayload = { runId: admission.result.runId, target: 'failed' };
      recovery = await submitAfterCommitAckLoss(dataDirectory, child, 5, settleOperationId,
        'runtime.run.settle', settlementPayload, path.join(root, 'runtime-settle-ack-lost.marker'));
      child = recovery.child;
      const settlement = recovery.result;
      if (settlement.result.settled !== true || !settlement.eventCursor) throw new Error('Runtime Settlement did not recover its committed terminal state.');
      const settlementReplay = await submit(child, 6, settleOperationId, 'runtime.run.settle', settlementPayload);
      if (settlementReplay.result.settled !== true || settlementReplay.eventCursor.eventId !== settlement.eventCursor.eventId) {
        throw new Error('Settlement replay did not return the saved result and cursor.');
      }

      const rollbackAdmissionPayload = { principalId, botId: rollbackBotId, idempotencyKey: 's7-writer-rollback-admission-1',
        expectedHistoryRevision: 1, content: 'writer rollback fixture' };
      recovery = await submitDuringTransactionKill(dataDirectory, child, 7, rollbackAdmissionOperationId,
        'runtime.admission.admit', rollbackAdmissionPayload, path.join(root, 'runtime-admit-before-commit.marker'));
      child = recovery.child;
      const rollbackAdmission = recovery.result;
      if (rollbackAdmission.result.status !== 'queued' || !rollbackAdmission.eventCursor) {
        throw new Error('Runtime Admission did not recover after pre-COMMIT process death.');
      }
      recovery = await submitDuringTransactionKill(dataDirectory, child, 8, rollbackClaimOperationId,
        'runtime.run.claim', { botId: rollbackBotId }, path.join(root, 'runtime-claim-before-commit.marker'));
      child = recovery.child;
      const rollbackClaim = recovery.result;
      if (rollbackClaim.result.runId !== rollbackAdmission.result.runId
        || !Number.isSafeInteger(rollbackClaim.result.runDeadlineAt)
        || !rollbackClaim.eventCursor) throw new Error('Runtime Claim did not recover after pre-COMMIT process death.');
      const rollbackSettlementPayload = { runId: rollbackAdmission.result.runId, target: 'failed' };
      recovery = await submitDuringTransactionKill(dataDirectory, child, 9, rollbackSettleOperationId,
        'runtime.run.settle', rollbackSettlementPayload, path.join(root, 'runtime-settle-before-commit.marker'));
      child = recovery.child;
      const rollbackSettlement = recovery.result;
      if (rollbackSettlement.result.settled !== true || !rollbackSettlement.eventCursor) {
        throw new Error('Runtime Settlement did not recover after pre-COMMIT process death.');
      }
      await stopWriter(child); child = undefined;

      const reopened = await GatewayStore.open(dataDirectory);
      const final = reopened.read((db) => {
        const run = (runId) => db.prepare('SELECT status,admission_sequence FROM runs WHERE id=?').get(runId);
        const botOwnership = (id) => db.prepare('SELECT active_run_id FROM bots WHERE id=?').get(id)?.active_run_id;
        const eventCount = (runId) => Number(db.prepare('SELECT count(*) AS count FROM events WHERE run_id=?').get(runId).count);
        return {
          run: run(admission.result.runId), rollbackRun: run(rollbackAdmission.result.runId),
          activeRunId: botOwnership(botId), rollbackActiveRunId: botOwnership(rollbackBotId),
          reservations: Number(db.prepare('SELECT count(*) AS count FROM run_storage_reservations').get().count),
          ledgers: Number(db.prepare('SELECT count(*) AS count FROM storage_commit_ledger WHERE operation LIKE \'runtime.%\'').get().count),
          events: eventCount(admission.result.runId), rollbackEvents: eventCount(rollbackAdmission.result.runId),
        };
      });
      reopened.close();
      validationStore.close(); validationStore = undefined;
      if (final.run.status !== 'failed' || Number(final.run.admission_sequence) !== 1
        || final.rollbackRun.status !== 'failed' || Number(final.rollbackRun.admission_sequence) !== 1
        || final.activeRunId !== null || final.rollbackActiveRunId !== null
        || final.reservations !== 0 || final.ledgers !== 6 || final.events !== 3 || final.rollbackEvents !== 3) {
        throw new Error('Runtime Writer final state invariant failed.');
      }
      const output = {
        schemaVersion: 1, startedAt: new Date().toISOString(), host: { release: release(), node: process.version },
        fixtureSchemaVersion: 28,
        scenario: 'Production Storage Writer command registry handled BotRuntime Admission, Claim, and Settlement commands in an isolated Linux process. SIGKILL was injected before COMMIT and after COMMIT but before ACK.',
        checks: { finalRunStatus: final.run.status, finalAdmissionSequence: Number(final.run.admission_sequence),
          rollbackRunStatus: final.rollbackRun.status, rollbackAdmissionSequence: Number(final.rollbackRun.admission_sequence),
          botOwnershipReleased: final.activeRunId === null && final.rollbackActiveRunId === null,
          storageReservationReleased: final.reservations === 0,
          committedCommandLedgerRows: final.ledgers, durableRunEvents: final.events + final.rollbackEvents,
          eventsPerRuntimeRun: [final.events, final.rollbackEvents],
          processAckLossRecoveredForAdmissionClaimAndSettlement: true,
          preCommitSigkillRecoveredForAdmissionClaimAndSettlement: true,
          idempotentAdmissionAndSettlementReplay: true, changedAdmissionPayloadRejected: mismatchRejected,
          eventCursorsReturnedAfterCommit: [admission.eventCursor, claim.eventCursor, settlement.eventCursor],
          fullStoreReopenChecksPassed: true },
        limitation: 'This fixture uses the complete production Writer command registry and StorageWriteCommandProcessor, but a dedicated crash-fault process transport rather than the live storePlugin and StorageWriterProcessClient. It verifies all three Runtime commands at controlled points before COMMIT and after COMMIT but before ACK, then explicitly replays the same operation IDs in a replacement process. It does not test automatic production Writer restart, actor queue behavior across process loss, or process death during the SQLite COMMIT syscall.',
      };
      const outputPath = path.resolve(process.argv[2] ?? defaultResultPath);
      await writeFile(outputPath, JSON.stringify(output, null, 2) + '\n');
      console.log(JSON.stringify({ outputPath, checks: output.checks }, null, 2));
    } finally {
      validationStore?.close();
      commandValidator = undefined;
      if (child && child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGKILL'); });
      }
      await rm(root, { recursive: true, force: true });
    }
  }
  await main();
}

import { randomUUID } from 'node:crypto';
import { homedir, release } from 'node:os';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync, fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GatewayStore } from '../../../src/modules/store/sqlite-store.ts';
import { ModelRoutingCatalog } from '../../../src/modules/model/routing-catalog.ts';
import { ModelPricingCatalog } from '../../../src/modules/model/pricing-catalog.ts';
import { encodeStorageWriteResult, parseStorageWriteRequest, storagePayloadSha256 } from '../../../src/modules/store/async-writer-protocol.ts';

const scriptPath = fileURLToPath(import.meta.url);
const defaultResultPath = path.join(path.dirname(scriptPath), 'results-wsl-runtime-writer-pricing.json');

function waitForMessage(child, matches, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Timed out waiting for Pricing Writer IPC.')); }, timeoutMs);
    const onMessage = (message) => { if (!matches(message)) return; cleanup(); resolve(message); };
    const onError = (error) => { cleanup(); reject(error); };
    const cleanup = () => { clearTimeout(timer); child.off('message', onMessage); child.off('error', onError); };
    child.on('message', onMessage); child.on('error', onError);
  });
}

async function startWriter(dataDirectory) {
  const child = fork(scriptPath, ['--writer', dataDirectory], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const ready = await waitForMessage(child, (message) => message?.type === 'ready');
  if (ready.type !== 'ready' || ready.schemaVersion !== 27) throw new Error('Pricing Writer did not open the expected Store schema.');
  return child;
}

async function stopWriter(child) {
  const stopped = waitForMessage(child, (message) => message?.type === 'stopped');
  child.send({ type: 'stop' });
  await stopped;
  const exit = await new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  if (exit.code !== 0 || exit.signal !== null) throw new Error('Pricing Writer did not close cleanly.');
}

function writePricing(child, requestId, operationId, amount) {
  const payload = { channelModelId: 's7-pricing-channel-model', currency: 'USD',
    inputMicrosPerMillion: amount, outputMicrosPerMillion: 2_000_000, effectiveAt: 1_000 };
  const frame = JSON.stringify({ protocolVersion: 1, operationId, operation: 'model_pricing.create_revision',
    payload, payloadSha256: storagePayloadSha256(payload), priority: 'critical' });
  const response = waitForMessage(child, (message) => message?.id === requestId);
  child.send({ type: 'write_frame', id: requestId, frame });
  return response;
}

if (process.argv[2] === '--writer') {
  const dataDirectory = process.argv[3];
  if (!dataDirectory) throw new Error('Pricing Writer Data Directory is required.');
  const store = await GatewayStore.open(dataDirectory);
  const pricing = new ModelPricingCatalog(store, Date.now, (db, action, payload) => {
    db.prepare('INSERT INTO audit_log(principal_id,action,decision,payload,created_at) VALUES (?,?,?,?,?)')
      .run('local-admin', action, 'allow', JSON.stringify(payload), Date.now());
  });
  process.send({ type: 'ready', schemaVersion: store.getDiagnostics().schemaVersion });
  process.on('message', (message) => {
    if (message?.type === 'stop') {
      store.close(); process.send({ type: 'stopped' }); setTimeout(() => process.exit(0), 25); return;
    }
    if (message?.type !== 'write_frame' || typeof message.frame !== 'string' || !Number.isSafeInteger(message.id)) process.exit(65);
    let request;
    try { request = parseStorageWriteRequest(message.frame); }
    catch (error) { process.send({ type: 'storage.error', id: message.id, error: error instanceof Error ? error.message : 'invalid_request' }); return; }
    const value = request.payload;
    if (request.operation !== 'model_pricing.create_revision' || request.priority !== 'critical'
      || !value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some((key) => !['channelModelId', 'currency', 'inputMicrosPerMillion', 'outputMicrosPerMillion', 'cachedInputMicrosPerMillion', 'effectiveAt'].includes(key))
      || typeof value.channelModelId !== 'string' || typeof value.currency !== 'string'
      || !Number.isSafeInteger(value.inputMicrosPerMillion) || !Number.isSafeInteger(value.outputMicrosPerMillion)
      || (value.cachedInputMicrosPerMillion !== undefined && value.cachedInputMicrosPerMillion !== null && !Number.isSafeInteger(value.cachedInputMicrosPerMillion))
      || (value.effectiveAt !== undefined && !Number.isSafeInteger(value.effectiveAt))) {
      process.send({ type: 'storage.error', id: message.id, error: 'operation_payload_invalid' }); return;
    }
    try {
      let result;
      store.transaction((db) => {
        const prior = db.prepare(`SELECT operation,payload_sha256,result_json FROM storage_commit_ledger WHERE operation_id=?`)
          .get(request.operationId);
        if (prior) {
          if (prior.operation !== request.operation || prior.payload_sha256 !== request.payloadSha256) throw new Error('operation_id_payload_mismatch');
          result = JSON.parse(prior.result_json); return;
        }
        result = pricing.createRevisionInTransaction(db, value);
        db.prepare(`INSERT INTO storage_commit_ledger
          (operation_id,operation,payload_sha256,result_json,data_epoch,event_id,committed_at)
          VALUES (?,?,?, ?,NULL,NULL,?)`).run(request.operationId, request.operation, request.payloadSha256,
          JSON.stringify(result), Date.now());
      });
      process.send({ type: 'storage.result', id: message.id, frame: encodeStorageWriteResult({
        protocolVersion: 1, operationId: request.operationId, outcome: 'committed', result,
      }) });
    } catch (error) {
      process.send({ type: 'storage.error', id: message.id, error: error instanceof Error ? error.message : 'storage_write_failed' });
    }
  });
} else {
  async function main() {
    if (process.platform !== 'linux') throw new Error('Runtime Writer Pricing spike requires Linux.');
    if (execFileSync('/usr/bin/findmnt', ['-T', homedir(), '-no', 'FSTYPE'], { encoding: 'utf8' }).trim() !== 'ext4') {
      throw new Error('Runtime Writer Pricing spike requires an ext4 Linux home filesystem.');
    }
    const root = await mkdtemp(path.join(homedir(), '.qorkbot-s7-runtime-pricing-writer-'));
    const dataDirectory = path.join(root, 'data');
    await mkdir(dataDirectory);
    const operationId = randomUUID();
    let child;
    try {
      const store = await GatewayStore.open(dataDirectory);
      const routing = new ModelRoutingCatalog(store, () => 1_000);
      routing.createLogicalModel({ id: 's7-pricing', displayName: 'S7 Pricing', requiredCapabilities: ['text'] });
      routing.createChannel({ id: 's7-pricing-channel', name: 'S7 Pricing Channel', protocol: 'mock' });
      routing.putChannelModel({ channelId: 's7-pricing-channel', logicalModelId: 's7-pricing',
        id: 's7-pricing-channel-model', upstreamModelId: 'fixture-model', capabilities: { supported: ['text'] } });
      store.transaction((db) => db.prepare(`INSERT INTO principals(id,type,name,scope,status,created_at)
        VALUES ('local-admin','user','Local Administrator','{}','active',?)`).run(Date.now()));
      store.close();

      child = await startWriter(dataDirectory);
      const firstRaw = await writePricing(child, 1, operationId, 1_000_000);
      if (firstRaw.type !== 'storage.result') throw new Error(`Pricing command failed: ${firstRaw.error ?? 'unknown'}`);
      const first = JSON.parse(firstRaw.frame).result;
      const replayRaw = await writePricing(child, 2, operationId, 1_000_000);
      if (replayRaw.type !== 'storage.result' || JSON.parse(replayRaw.frame).result.revision !== first.revision) {
        throw new Error('Duplicate Pricing command did not return its stored result.');
      }
      const mismatch = await writePricing(child, 3, operationId, 1_500_000);
      if (mismatch.type !== 'storage.error' || mismatch.error !== 'operation_id_payload_mismatch') {
        throw new Error('Changed Pricing payload for a committed operation was not rejected.');
      }
      await stopWriter(child); child = undefined;

      const reopened = await GatewayStore.open(dataDirectory);
      const counts = reopened.read((db) => ({
        revisions: Number(db.prepare('SELECT count(*) AS count FROM model_pricings WHERE channel_model_id=?').get('s7-pricing-channel-model').count),
        audits: Number(db.prepare("SELECT count(*) AS count FROM audit_log WHERE action='model.pricing.create'").get().count),
        ledger: Number(db.prepare("SELECT count(*) AS count FROM storage_commit_ledger WHERE operation='model_pricing.create_revision'").get().count),
      }));
      reopened.close();
      if (counts.revisions !== 1 || counts.audits !== 1 || counts.ledger !== 1 || first.revision !== 1) {
        throw new Error('Pricing operation did not commit exactly one revision, audit and ledger record.');
      }
      const output = {
        schemaVersion: 1, startedAt: new Date().toISOString(), host: { release: release(), node: process.version },
        fixtureSchemaVersion: 27,
        operation: 'ModelPricingCatalog.createRevisionInTransaction through a versioned Storage Write command',
        checks: { onePricingRevision: counts.revisions, oneAuditEntry: counts.audits, oneCommitLedgerEntry: counts.ledger,
          duplicateReturnedSameRevision: true, changedPayloadRejected: true, fullStoreReopenChecksPassed: true },
        limitation: 'The transaction family command is exercised through the Storage Writer in an isolated fixture. The production Admin route remains on the existing GatewayStore until the full single-writer cutover; no mixed writer path is enabled in the running Gateway.',
      };
      const outputPath = path.resolve(process.argv[2] ?? defaultResultPath);
      await writeFile(outputPath, JSON.stringify(output, null, 2) + '\n');
      console.log(JSON.stringify({ outputPath, checks: output.checks }, null, 2));
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGKILL'); });
      }
      await rm(root, { recursive: true, force: true });
    }
  }
  await main();
}

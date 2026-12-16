import { WorkerHost } from './host.js';
import { parseNativeMessage, type NativeMessage } from './protocol.js';
import { SupervisorProcessClient, type SupervisorRecoveryEvidenceRecord } from '../supervisor/client.js';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { ExecutionReceiptSpool } from '../modules/execution/receipt-spool.js';

const workerIdentity = process.env.QORKBOT_WORKER_IDENTITY;
if (!workerIdentity || workerIdentity.length > 256) process.exit(64);

const supervisorEntryPath = fileURLToPath(new URL(`../supervisor/index.${import.meta.url.endsWith('.ts') ? 'ts' : 'js'}`, import.meta.url));
const supervisor = new SupervisorProcessClient({ entryPath: supervisorEntryPath, deploymentId: 'qorkbot-local',
  engineBinaryPath: process.env.QORKBOT_ENGINE_BINARY_PATH });
const receiptSpoolDirectory = process.env.QORKBOT_EXECUTION_RECEIPT_SPOOL_DIR;
const receiptSpool = receiptSpoolDirectory ? new ExecutionReceiptSpool(receiptSpoolDirectory, undefined, undefined, true) : undefined;
let recoveryContext: { executionId: string; evidence: SupervisorRecoveryEvidenceRecord[]; receipt?: import('../modules/execution/receipts.js').SignedExecutionReceipt } | undefined;
let backendReady = false;
const backend = { dispatch: async (message: NativeMessage): Promise<NativeMessage> => {
  if (!backendReady) throw new Error('supervisor_not_ready');
  if (message.type === 'execution.prepare') {
    const execution = message.payload.execution as import('../supervisor/sandboxed-engine-session.js').SandboxExecutionPrepare;
    const evidence = await supervisor.prepareExecution(execution);
    recoveryContext = { executionId: message.executionId, evidence: [{ id: randomUUID(), evidence }] };
    return { ...message, type: 'execution.prepared', payload: { evidence: [evidence] } };
  }
  if (message.type === 'execution.launch') {
    const authorization = message.payload.authorization;
    if (!authorization || typeof authorization !== 'object' || Array.isArray(authorization)
      || typeof (authorization as Record<string, unknown>).requestId !== 'string') throw new Error('launch_authorization_invalid');
    // Worker IPC request IDs are unique per message; Supervisor launch reuses the consumed authorization ID.
    const supervisorMessage = { ...message, requestId: (authorization as Record<string, string>).requestId };
    const result = await supervisor.launchExecution(supervisorMessage);
    if (recoveryContext?.executionId === message.executionId) recoveryContext.evidence.push({ id: randomUUID(), evidence: result.evidence });
    return { ...message, type: 'execution.launch_consumed', payload: { evidence: result.evidence, response: result.response } };
  }
  if (message.type === 'execution.mutation_ack') {
    return await supervisor.acknowledgeMutation(message);
  }
  if (message.type === 'execution.stop') {
    const evidence = await supervisor.stopExecution(message.executionId);
    if (recoveryContext?.executionId === message.executionId) {
      recoveryContext.evidence.push(...evidence.map((item) => ({ id: randomUUID(), evidence: item })));
    }
    return { ...message, type: 'execution.stop_evidence', payload: { evidence } };
  }
  if (message.type === 'execution.receipt_available') {
    const evidenceReferences = message.payload.evidenceReferences;
    if (!Array.isArray(evidenceReferences) || evidenceReferences.some((id) => typeof id !== 'string')) throw new Error('receipt_references_invalid');
    const receipt = await supervisor.createExecutionReceipt(message.executionId, evidenceReferences as string[]);
    if (!receiptSpool) throw new Error('worker_receipt_spool_unconfigured');
    await receiptSpool.persist(receipt);
    const durableReceiptMarker = process.env.NODE_ENV === 'test' && process.env.QORKBOT_TEST_RECEIPT_DURABLE_MARKER;
    if (durableReceiptMarker) {
      await writeFile(durableReceiptMarker, JSON.stringify({ executionId: message.executionId }), { flag: 'wx', mode: 0o600 });
      await new Promise<void>(() => {});
    }
    if (recoveryContext?.executionId === message.executionId) recoveryContext.receipt = receipt;
    return { ...message, type: 'execution.commit_ack', payload: { receipt } };
  }
  if (message.type === 'execution.revoke') return { ...message, type: 'execution.revoke_ack', payload: { revoked: true } };
  throw new Error('unsupported_execution_operation');
} };
const host = new WorkerHost(workerIdentity, backend);
let shutdownPromise: Promise<void> | undefined;
const send = (message: unknown): void => {
  if (!process.send || shutdownPromise) return;
  try {
    process.send(message, (error) => { if (error && !shutdownPromise) process.exit(70); });
  } catch {
    if (!shutdownPromise) process.exit(70);
  }
};

process.on('message', (raw: unknown) => {
  if (raw && typeof raw === 'object' && 'type' in raw && raw.type === 'worker.interrupt_bash') {
    if ('executionId' in raw && typeof raw.executionId === 'string' && recoveryContext?.executionId === raw.executionId) {
      supervisor.interruptBash(raw.executionId);
    }
    return;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)
    && (raw as Record<string, unknown>).type === 'worker.isolation_probe') {
    const requestId = (raw as Record<string, unknown>).requestId;
    if (Object.keys(raw).length !== 2 || typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,256}$/.test(requestId)
      || !backendReady || shutdownPromise) { process.exit(65); return; }
    void supervisor.runIsolationProbe().then((report) => {
      send({ type: 'worker.isolation_probe_result', requestId, report });
    }).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message.slice(0, 256) : 'probe_failed';
      send({ type: 'worker.isolation_probe_error', requestId, reason });
    });
    return;
  }
  let message;
  try { message = parseNativeMessage(JSON.stringify(raw)); }
  catch { process.exit(65); return; }
  if (message.workerIdentity !== workerIdentity) { process.exit(65); return; }
  void host.dispatch(message).then(send).catch(() => {
    if (!shutdownPromise) process.exit(70);
  });
});
void supervisor.ready().then((supervisorIdentity) => {
  backendReady = true;
  send({ type: 'worker.ready', protocolVersion: 1, workerIdentity, supervisorIdentity });
}).catch(() => process.exit(70));
const shutdown = (gatewayDisconnected = false): void => {
  if (shutdownPromise) return;
  shutdownPromise = host.drain().then(async () => {
    if (gatewayDisconnected && recoveryContext && !recoveryContext.receipt) {
      if (!receiptSpool) throw new Error('worker_recovery_spool_unconfigured');
      const handoff = await supervisor.closeForRecovery(recoveryContext.executionId, recoveryContext.evidence, 10_000);
      await receiptSpool.persistRecoveryHandoff({
        version: 1, workerIdentity, createdAt: Date.now(), handoff,
      });
      return;
    }
    await supervisor.close(5_000);
  }).then(() => { process.exit(0); }, () => { process.exit(70); });
};
process.once('SIGTERM', () => shutdown(true));
process.once('disconnect', () => shutdown(true));

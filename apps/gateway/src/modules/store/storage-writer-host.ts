import pino from 'pino';
import { appendFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { GatewayConfig } from '../../config.js';
import { GatewayStore, StoreCommitUncertainError, StoreRollbackError } from './sqlite-store.js';
import { StorageWriteCommandProcessor } from './storage-write-processor.js';
import { StorageWriteCommandQueue } from './storage-write-command-queue.js';
import { registerStorageWriterCommands } from './storage-writer-command-registry.js';

type HostInit = { config: GatewayConfig };
type IpcMessage = Record<string, unknown>;

let initialized = false;
let stopping = false;
let failed = false;
let store: GatewayStore | undefined;
let writes: StorageWriteCommandQueue | undefined;

function send(message: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.connected || !process.send) return reject(new Error('storage_writer_ipc_disconnected'));
    process.send(message, (error) => error ? reject(error) : resolve());
  });
}

async function shutdown(exitCode: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  try { await writes?.close(); } catch { failed = true; }
  store?.close();
  store = undefined;
  if (process.connected) process.disconnect?.();
  process.exitCode = exitCode;
}

async function initialize(value: unknown): Promise<void> {
  if (initialized) throw new Error('storage_writer_already_initialized');
  if (!value || typeof value !== 'object' || !('config' in value)) throw new Error('storage_writer_invalid_init');
  const config = (value as HostInit).config;
  if (!config || typeof config !== 'object' || typeof config.dataDir !== 'string' || !config.dataDir) {
    throw new Error('storage_writer_invalid_config');
  }
  const logger = pino({ level: config.logLevel ?? 'info' });
  store = await GatewayStore.open(config.dataDir);
  const processor = new StorageWriteCommandProcessor(store);
  commandProcessor = processor;
  writes = new StorageWriteCommandQueue(processor);
  registerStorageWriterCommands({ store, config, logger, processor, writes });
  initialized = true;
  await send({ type: 'ready', schemaVersion: store.getDiagnostics().schemaVersion });
}

async function handle(message: IpcMessage): Promise<void> {
  if (message.type === 'init') {
    try { await initialize(message.payload); }
    catch (error) {
      try { await send({ type: 'startup.error', error: error instanceof Error ? error.message : 'storage_writer_start_failed' }); }
      finally { await shutdown(1); }
    }
    return;
  }
  if (!initialized || !store || !writes) {
    if (Number.isSafeInteger(message.id)) await send({ type: 'storage.error', id: message.id, outcome: 'rejected', error: 'storage_writer_not_initialized', errorName: 'StorageWriterHostError' });
    return;
  }
  if (message.type === 'stop') {
    stopping = true;
    try { await writes.close(); } catch { failed = true; }
    store.close();
    store = undefined;
    await send({ type: 'stopped' }).catch(() => {});
    if (process.connected) process.disconnect?.();
    process.exitCode = failed ? 1 : 0;
    return;
  }
  if (!Number.isSafeInteger(message.id)) return;
  const id = Number(message.id);
  if (message.type === 'backup_to') {
    if (typeof message.destination !== 'string' || !isAbsolute(message.destination)) {
      await send({ type: 'backup_to.error', id, error: 'invalid_backup_destination' });
      return;
    }
    try {
      const pages = await store.backupTo(message.destination);
      await send({ type: 'backup_to.result', id, pages });
    } catch (error) {
      await send({ type: 'backup_to.error', id, error: error instanceof Error ? error.message.slice(0, 1_000) : 'storage_writer_backup_failed' });
    }
    return;
  }
  if (message.type === 'checkpoint_wal') {
    if (message.mode !== 'PASSIVE' && message.mode !== 'TRUNCATE') {
      await send({ type: 'checkpoint_wal.error', id, error: 'invalid_checkpoint_mode' });
      return;
    }
    try {
      const result = await store.checkpointWal(message.mode);
      await send({ type: 'checkpoint_wal.result', id, result });
    } catch (error) {
      await send({ type: 'checkpoint_wal.error', id, error: error instanceof Error ? error.message : 'storage_writer_checkpoint_failed' });
      if (!store.isHealthy) {
        failed = true;
        await shutdown(1);
      }
    }
    return;
  }
  if (message.type !== 'write_frame' || typeof message.frame !== 'string') {
    await send({ type: 'storage.error', id, outcome: 'rejected', error: 'storage_writer_invalid_message', errorName: 'StorageWriterHostError' });
    return;
  }
  if (failed || stopping) {
    await send({ type: 'storage.error', id, outcome: 'rejected', error: 'storage_writer_unavailable', errorName: 'StorageWriterHostError' });
    return;
  }
  try {
    const frame = processorFrame(message.frame);
    await send({ type: 'storage.result', id, frame });
  } catch (error) {
    const outcome = error instanceof StoreCommitUncertainError || error instanceof StoreRollbackError ? 'unknown' : 'rejected';
    await send({ type: 'storage.error', id, outcome, error: error instanceof Error ? error.message.slice(0, 1_000) : 'storage_command_failed',
      errorName: error instanceof Error ? (error.constructor.name || error.name).slice(0, 100) : 'Error',
      errorCode: error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code.slice(0, 100) : undefined,
      errorStatus: error && typeof error === 'object' && 'status' in error && Number.isSafeInteger(error.status) ? error.status : undefined });
    if (outcome === 'unknown' || !store.isHealthy) {
      failed = true;
      await shutdown(1);
    }
  }
}

function processorFrame(frame: string): string {
  // The processor exists only for this process and owns the same Store connection.
  const timingPath = process.env.QORKBOT_S7_TX_TIMING_PATH;
  if (typeof timingPath !== 'string' || !timingPath.startsWith('/')) return commandProcessor!.executeFrame(frame);
  const started = process.hrtime.bigint();
  const result = commandProcessor!.executeFrame(frame);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  try {
    let operation = 'unknown';
    let operationId: string | undefined;
    let priority: 'critical' | 'streaming' | 'background' | undefined;
    try {
      const parsed = JSON.parse(frame) as { operation?: unknown; operationId?: unknown; priority?: unknown };
      if (typeof parsed.operation === 'string') operation = parsed.operation.slice(0, 128);
      if (typeof parsed.operationId === 'string') operationId = parsed.operationId;
      if (parsed.priority === 'critical' || parsed.priority === 'streaming' || parsed.priority === 'background') priority = parsed.priority;
    } catch { /* Timing must not change the command result. */ }
    appendFileSync(timingPath, JSON.stringify({ operation, ...(operationId ? { operationId } : {}), ...(priority ? { priority } : {}), ms }) + '\n');
  } catch { /* Measurement output must not fail a committed command. */ }
  return result;
}

let commandProcessor: StorageWriteCommandProcessor | undefined;
process.on('message', (message: unknown) => {
  if (!message || typeof message !== 'object') return;
  void handle(message as IpcMessage).catch(async (error: unknown) => {
    failed = true;
    try {
      await send({ type: 'storage.error', id: (message as IpcMessage).id, outcome: 'unknown', error: error instanceof Error ? error.message : 'storage_writer_fatal_error',
        errorName: error instanceof Error ? (error.constructor.name || error.name).slice(0, 100) : 'Error',
        errorCode: error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code.slice(0, 100) : undefined,
        errorStatus: error && typeof error === 'object' && 'status' in error && Number.isSafeInteger(error.status) ? error.status : undefined });
    } catch { /* The parent will observe the process exit and reconcile the operation ID. */ }
    await shutdown(1);
  });
});

const onSignal = () => { void shutdown(failed ? 1 : 0); };
process.once('SIGTERM', onSignal);
process.once('SIGINT', onSignal);
process.once('disconnect', () => { void shutdown(failed ? 1 : 0); });

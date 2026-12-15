import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { encodeStorageWriteRequest, parseStorageWriteRequest, parseStorageWriteResult, storagePayloadSha256 } from '../src/modules/store/async-writer-protocol.js';
import { StorageWriteQueueFullError } from '../src/modules/store/async-writer-queue.js';
import { StorageWriterProcessClient, StorageWriterProcessError, StorageWriterProcessSupervisor } from '../src/modules/store/storage-writer-process-client.js';

const fixtureEntry = fileURLToPath(new URL('./fixtures/storage-writer-process-fixture.mjs', import.meta.url));
const payloadSchema = z.strictObject({ marker: z.string().min(1) });

function makeClient(mode = 'normal', options: { maxItems?: number; startupTimeoutMs?: number; shutdownTimeoutMs?: number } = {}) {
  return new StorageWriterProcessClient({
    entry: fixtureEntry,
    args: [mode],
    execArgv: ['--import', 'tsx'],
    expectedSchemaVersion: 27,
    maxItems: options.maxItems,
    startupTimeoutMs: options.startupTimeoutMs,
    shutdownTimeoutMs: options.shutdownTimeoutMs,
    validateFrame(frame) {
      const request = parseStorageWriteRequest(frame);
      if (request.operation !== 'test.fixture') throw new Error('storage_operation_not_allowed');
      payloadSchema.parse(request.payload);
      return request;
    },
  });
}

function frame(priority: 'critical' | 'streaming' | 'background' = 'critical'): string {
  const payload = { marker: 'process-client-test' };
  return encodeStorageWriteRequest({
    protocolVersion: 1, operationId: randomUUID(), operation: 'test.fixture', payload,
    payloadSha256: storagePayloadSha256(payload), priority,
  });
}

describe('StorageWriterProcessClient', () => {
  it('starts a Writer, validates an ACK and shuts it down cleanly', async () => {
    const client = makeClient();
    await client.start();
    expect(client.state).toBe('ready');
    const result = parseStorageWriteResult(await client.submitFrame(frame()));
    expect(result.result).toEqual({ accepted: true });
    await client.close();
    expect(client.state).toBe('closed');
  });

  it('drains accepted critical work at close and enforces queue capacity', async () => {
    const client = makeClient('delayed', { maxItems: 2 });
    await client.start();
    const first = client.submitFrame(frame());
    const second = client.submitFrame(frame());
    await expect(client.submitFrame(frame())).rejects.toBeInstanceOf(StorageWriteQueueFullError);
    const closing = client.close();
    await expect(first).resolves.toContain('"accepted":true');
    await expect(second).resolves.toContain('"accepted":true');
    await closing;
    expect(client.state).toBe('closed');
  });

  it('reports an in-flight command as outcome-unknown when the Writer exits', async () => {
    const client = makeClient('crash-on-write');
    await client.start();
    const firstFrame = frame();
    const operationId = parseStorageWriteRequest(firstFrame).operationId;
    const inFlight = client.submitFrame(firstFrame);
    const queued = client.submitFrame(frame());
    await expect(inFlight).rejects.toMatchObject({
      name: 'StorageWriterProcessError', outcome: 'unknown', operationId,
    } satisfies Partial<StorageWriterProcessError>);
    await expect(queued).rejects.toMatchObject({ message: 'storage_writer_failed_closed', outcome: 'rejected' });
    expect(client.queue.diagnostics.closed).toBe(true);
    expect(client.state).toBe('failed');
    await client.close();
  });

  it('replays the exact operation ID after commit succeeds but its ACK is lost', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qorkbot-writer-supervisor-'));
    const ledgerPath = join(directory, 'fixture-ledger.json');
    const availability: boolean[] = [];
    let fatal: StorageWriterProcessError | undefined;
    const supervisor = new StorageWriterProcessSupervisor({
      entry: fixtureEntry,
      args: ['commit-then-exit-once', ledgerPath],
      execArgv: ['--import', 'tsx'],
      expectedSchemaVersion: 27,
      validateFrame(frameValue) {
        const request = parseStorageWriteRequest(frameValue);
        if (request.operation !== 'test.fixture') throw new Error('storage_operation_not_allowed');
        payloadSchema.parse(request.payload);
        return request;
      },
      onAvailabilityChange: (available) => availability.push(available),
      onFatal: (error) => { fatal = error; },
    });
    try {
      await supervisor.start();
      const requestFrame = frame();
      const operationId = parseStorageWriteRequest(requestFrame).operationId;
      const result = parseStorageWriteResult(await supervisor.queue.submitFrame(requestFrame));
      expect(result).toMatchObject({ operationId, outcome: 'committed', result: { accepted: true } });
      const ledger = JSON.parse(await readFile(ledgerPath, 'utf8')) as {
        operationId: string; observedOperationIds: string[];
      };
      expect(ledger.operationId).toBe(operationId);
      expect(ledger.observedOperationIds).toEqual([operationId, operationId]);
      expect(availability).toContain(false);
      expect(availability.at(-1)).toBe(true);
      expect(fatal).toBeUndefined();
      expect(supervisor.state).toBe('ready');
    } finally {
      await supervisor.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('fails closed after a replay also has an unknown outcome', async () => {
    const availability: boolean[] = [];
    let fatal: StorageWriterProcessError | undefined;
    let resolveFatal!: (error: StorageWriterProcessError) => void;
    const fatalized = new Promise<StorageWriterProcessError>((resolve) => { resolveFatal = resolve; });
    const supervisor = new StorageWriterProcessSupervisor({
      entry: fixtureEntry,
      args: ['crash-on-every-write'],
      execArgv: ['--import', 'tsx'],
      expectedSchemaVersion: 27,
      validateFrame(frameValue) {
        const request = parseStorageWriteRequest(frameValue);
        if (request.operation !== 'test.fixture') throw new Error('storage_operation_not_allowed');
        payloadSchema.parse(request.payload);
        return request;
      },
      onAvailabilityChange: (available) => availability.push(available),
      onFatal: (error) => { fatal = error; resolveFatal(error); },
    });
    try {
      await supervisor.start();
      const requestFrame = frame();
      const operationId = parseStorageWriteRequest(requestFrame).operationId;
      await expect(supervisor.queue.submitFrame(requestFrame)).rejects.toMatchObject({
        name: 'StorageWriterProcessError', outcome: 'unknown', operationId,
      });
      await fatalized;
      expect(fatal).toBeInstanceOf(StorageWriterProcessError);
      expect(supervisor.diagnostics.fatal).toBe(true);
      expect(availability.at(-1)).toBe(false);
      await expect(supervisor.queue.submitFrame(frame())).rejects.toMatchObject({ outcome: 'rejected' });
    } finally {
      await supervisor.close();
    }
  });

  it('fails startup if the child exits before sending its ready handshake', async () => {
    const client = makeClient('startup-failure');
    await expect(client.start()).rejects.toBeInstanceOf(Error);
    expect(client.state).toBe('failed');
    await client.close();
  });

  it('forces down a Writer that misses the graceful stop deadline and reports timeout', async () => {
    const client = makeClient('hang-on-stop', { shutdownTimeoutMs: 100 });
    await client.start();
    await expect(client.close()).rejects.toThrow('storage_writer_stop_timeout');
    expect(client.state).toBe('closed');
  });
});

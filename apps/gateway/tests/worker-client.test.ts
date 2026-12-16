import { closeSync, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { fork, spawnSync, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { WorkerProcessClient, WorkerProcessError } from '../src/worker/client.js';
import { createReadOnlySandboxProfile } from '../src/modules/execution/sandbox-profile.js';
import { ExecutionReceiptSpool } from '../src/modules/execution/receipt-spool.js';
import { mutationPlanDigest, type NativeMessage } from '../src/worker/protocol.js';

const fixture = fileURLToPath(new URL('./fixtures/worker-process-fixture.mjs', import.meta.url));
const nativeWorkerEntry = fileURLToPath(new URL('../dist/worker/index.js', import.meta.url));
const nativeEngineBinary = fileURLToPath(new URL('../native/bin/qorkbot-engine', import.meta.url));

function waitForChildMessage(child: ChildProcess, predicate: (value: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.off('message', onMessage);
      reject(new Error('Worker process message timed out.'));
    }, 10_000);
    const onMessage = (raw: unknown): void => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const value = raw as Record<string, unknown>;
      if (!predicate(value)) return;
      clearTimeout(timer);
      child.off('message', onMessage);
      resolve(value);
    };
    child.on('message', onMessage);
  });
}
const neverReadyFixture = fileURLToPath(new URL('./fixtures/worker-never-ready.mjs', import.meta.url));
const supervisorKeyPair = generateKeyPairSync('ed25519');
const supervisorPublicKey = supervisorKeyPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const fixtureSupervisorPrivateKey = supervisorKeyPair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

function request(requestId: string, mode = 'ok'): NativeMessage {
  return {
    type: 'execution.prepare', protocolVersion: 1,
    requestId, executionId: 'execution-1', workerIdentity: 'worker-test',
    botId: 'bot-1', runId: 'run-1', toolCallId: 'tool-call-1', purpose: 'tool_attempt',
    permissionProfileId: 'profile-1', permissionDigest: 'a'.repeat(64),
    sandboxProfileDigest: 'b'.repeat(64), payload: {
      mode, supervisorPublicKey, resourceGroupKey: 'resource-group-1', fixtureSupervisorPrivateKey,
    },
  };
}

function launchRequest(requestId: string, mode = 'ok'): NativeMessage {
  const message = request(requestId);
  return {
    ...message,
    type: 'execution.launch',
    payload: {
      ...message.payload,
      mode,
      authorization: {
        version: 1, executionId: message.executionId, requestId: 'authorization-1', workerIdentity: message.workerIdentity,
        requestDigest: 'c'.repeat(64), permissionDigest: message.permissionDigest,
        sandboxProfileDigest: message.sandboxProfileDigest, latestStartAt: 4_102_440_000_000,
        executionDeadlineAt: 4_102_444_800_000, status: 'consumed', issuedAt: 1_790_000_000_000, consumedAt: 1_790_000_001_000,
      },
    },
  };
}

function stopRequest(requestId: string): NativeMessage {
  const message = request(requestId);
  return { ...message, type: 'execution.stop', payload: { mode: 'signed-stop', resourceGroupKey: 'resource-group-1' } };
}

function receiptRequest(requestId: string): NativeMessage {
  const message = request(requestId);
  return { ...message, type: 'execution.receipt_available', payload: { evidenceReferences: ['evidence-one', 'evidence-two'] } };
}

describe('Gateway Worker process client', () => {
  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(nativeEngineBinary))(
    'persists a signed recovery handoff and closes a prepared execution after Gateway IPC disconnect', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'qorkbot-worker-disconnect-'));
      writeFileSync(join(workspace, 'probe.txt'), 'disconnect cleanup probe\n', { mode: 0o400 });
      const workerIdentity = randomUUID();
      const unitKey = randomUUID();
      const receiptDirectory = join(workspace, 'receipts');
      const worker = fork(nativeWorkerEntry, [], {
        execArgv: [],
        env: {
          QORKBOT_WORKER_IDENTITY: workerIdentity,
          QORKBOT_EXECUTION_RECEIPT_SPOOL_DIR: receiptDirectory,
          ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
          ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
          ...(process.env.SYSTEMD_BUS_ADDRESS ? { SYSTEMD_BUS_ADDRESS: process.env.SYSTEMD_BUS_ADDRESS } : {}),
        },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'json',
      });
      let exit: Promise<number | null> | undefined;
      try {
        const ready = await waitForChildMessage(worker, (value) => value.type === 'worker.ready');
        const supervisorIdentity = ready.supervisorIdentity as Record<string, unknown>;
        const executionId = randomUUID();
        const spool = new ExecutionReceiptSpool(receiptDirectory, undefined, undefined, true);
        await spool.reserveExecution(executionId);
        const requestId = randomUUID();
        const args = { path: 'probe.txt' };
        const requestDigest = createHash('sha256').update(JSON.stringify(args)).digest('hex');
        const permissionDigest = 'a'.repeat(64);
        const { profile, sandboxProfileDigest, effectiveProfileDigest } = createReadOnlySandboxProfile();
        const anchor = {
          deploymentId: supervisorIdentity.deploymentId,
          executionId,
          backend: supervisorIdentity.backend,
          hostBootId: supervisorIdentity.hostBootId,
          resourceGroupKey: unitKey,
          workerIdentity,
          supervisorPid: supervisorIdentity.supervisorPid,
          supervisorStartTime: supervisorIdentity.supervisorStartTime,
          supervisorPublicKey: supervisorIdentity.supervisorPublicKey,
        };
        const anchorDigest = createHash('sha256').update(JSON.stringify(Object.fromEntries(
          Object.entries(anchor).sort(([a], [b]) => a.localeCompare(b)),
        ))).digest('hex');
        const message = {
          type: 'execution.prepare' as const, protocolVersion: 1 as const, requestId, executionId, workerIdentity,
          botId: 'bot-disconnect-test', runId: randomUUID(), toolCallId: randomUUID(), purpose: 'tool_attempt' as const,
          permissionProfileId: 'profile-disconnect-test', permissionDigest, sandboxProfileDigest,
          payload: {
            supervisorPublicKey: supervisorIdentity.supervisorPublicKey,
            resourceGroupKey: unitKey,
            execution: {
              executionId, requestId, botId: 'bot-disconnect-test', runId: 'run-placeholder', toolCallId: 'tool-placeholder',
              workerIdentity, purpose: 'tool_attempt', permissionProfileId: 'profile-disconnect-test', resourceGroupKey: unitKey,
              workspacePath: workspace, requestDigest, permissionDigest, sandboxProfileDigest,
              effectiveProfileDigest, anchorDigest, profile,
            },
          },
        };
        message.payload.execution.runId = message.runId;
        message.payload.execution.toolCallId = message.toolCallId;
        const prepared = waitForChildMessage(worker, (value) => value.type === 'execution.prepared');
        worker.send(message);
        await prepared;
        exit = new Promise((resolve) => worker.once('exit', (code) => resolve(code)));
        worker.disconnect();
        await expect(exit).resolves.toBe(0);
        const handoffs = await spool.listRecoveryHandoffs();
        expect(handoffs).toHaveLength(1);
        expect(handoffs[0]).toMatchObject({
          workerIdentity,
          handoff: {
            executionId,
            evidence: expect.arrayContaining([
              expect.objectContaining({ evidence: expect.objectContaining({ evidenceType: 'resource_prepared' }) }),
              expect.objectContaining({ evidence: expect.objectContaining({ evidenceType: 'launch_gate_closed' }) }),
              expect.objectContaining({ evidence: expect.objectContaining({ evidenceType: 'resource_group_closed' }) }),
              expect.objectContaining({ evidence: expect.objectContaining({ evidenceType: 'process_stopped' }) }),
            ]),
            receipt: { executionId, outcome: 'not_started', effectStatus: 'none' },
          },
        });
        const inactive = spawnSync('/usr/bin/systemctl', ['--user', 'is-active', 'qorkbot-exec-' + unitKey + '.service'], { encoding: 'utf8' });
        expect(inactive.error).toBeUndefined();
        expect([3, 4]).toContain(inactive.status);
      } finally {
        if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
        spawnSync('/usr/bin/systemctl', ['--user', 'stop', 'qorkbot-exec-' + unitKey + '.service'], { encoding: 'utf8' });
        rmSync(workspace, { recursive: true, force: true });
      }
    },
    30_000,
  );


  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(nativeEngineBinary))(
    'stops the Engine unit when its Worker and Supervisor are killed without a graceful handoff', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'qorkbot-worker-kill-'));
      writeFileSync(join(workspace, 'probe.txt'), 'worker kill cleanup probe\n', { mode: 0o400 });
      const workerIdentity = randomUUID();
      const unitKey = randomUUID();
      const worker = fork(nativeWorkerEntry, [], {
        execArgv: [],
        env: {
          QORKBOT_WORKER_IDENTITY: workerIdentity,
          QORKBOT_EXECUTION_RECEIPT_SPOOL_DIR: join(workspace, 'receipts'),
          ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
          ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
          ...(process.env.SYSTEMD_BUS_ADDRESS ? { SYSTEMD_BUS_ADDRESS: process.env.SYSTEMD_BUS_ADDRESS } : {}),
        },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'json',
      });
      try {
        const ready = await waitForChildMessage(worker, (value) => value.type === 'worker.ready');
        const supervisorIdentity = ready.supervisorIdentity as Record<string, unknown>;
        const executionId = randomUUID();
        const requestId = randomUUID();
        const permissionDigest = 'a'.repeat(64);
        const { profile, sandboxProfileDigest, effectiveProfileDigest } = createReadOnlySandboxProfile();
        const args = { path: 'probe.txt' };
        const requestDigest = createHash('sha256').update(JSON.stringify(args)).digest('hex');
        const anchor = {
          deploymentId: supervisorIdentity.deploymentId,
          executionId,
          backend: supervisorIdentity.backend,
          hostBootId: supervisorIdentity.hostBootId,
          resourceGroupKey: unitKey,
          workerIdentity,
          supervisorPid: supervisorIdentity.supervisorPid,
          supervisorStartTime: supervisorIdentity.supervisorStartTime,
          supervisorPublicKey: supervisorIdentity.supervisorPublicKey,
        };
        const anchorDigest = createHash('sha256').update(JSON.stringify(Object.fromEntries(
          Object.entries(anchor).sort(([a], [b]) => a.localeCompare(b)),
        ))).digest('hex');
        const message = {
          type: 'execution.prepare' as const, protocolVersion: 1 as const, requestId, executionId, workerIdentity,
          botId: 'bot-kill-test', runId: randomUUID(), toolCallId: randomUUID(), purpose: 'tool_attempt' as const,
          permissionProfileId: 'profile-kill-test', permissionDigest, sandboxProfileDigest,
          payload: {
            supervisorPublicKey: supervisorIdentity.supervisorPublicKey,
            resourceGroupKey: unitKey,
            execution: {
              executionId, requestId, botId: 'bot-kill-test', runId: 'run-placeholder', toolCallId: 'tool-placeholder',
              workerIdentity, purpose: 'tool_attempt', permissionProfileId: 'profile-kill-test', resourceGroupKey: unitKey,
              workspacePath: workspace, requestDigest, permissionDigest, sandboxProfileDigest,
              effectiveProfileDigest, anchorDigest, profile,
            },
          },
        };
        message.payload.execution.runId = message.runId;
        message.payload.execution.toolCallId = message.toolCallId;
        const prepared = waitForChildMessage(worker, (value) => value.type === 'execution.prepared');
        worker.send(message);
        await prepared;

        const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
          worker.once('exit', (code, signal) => resolve({ code, signal })));
        const supervisorPid = Number(supervisorIdentity.supervisorPid);
        expect(Number.isSafeInteger(supervisorPid)).toBe(true);
        process.kill(supervisorPid, 'SIGKILL');
        worker.kill('SIGKILL');
        await expect(exit).resolves.toEqual({ code: null, signal: 'SIGKILL' });

        const unit = 'qorkbot-exec-' + unitKey + '.service';
        const deadline = Date.now() + 10_000;
        let status: number | null = null;
        while (Date.now() < deadline) {
          const result = spawnSync('/usr/bin/systemctl', ['--user', 'is-active', unit], { encoding: 'utf8' });
          if (result.error) throw result.error;
          status = result.status;
          if (status !== 0) break;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        }
        expect([3, 4]).toContain(status);
      } finally {
        if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
        spawnSync('/usr/bin/systemctl', ['--user', 'stop', 'qorkbot-exec-' + unitKey + '.service'], { encoding: 'utf8' });
        rmSync(workspace, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it('starts with an allowlisted environment and correlates lifecycle responses', async () => {
    const oldSecret = process.env.QORKBOT_PARENT_SECRET;
    process.env.QORKBOT_PARENT_SECRET = 'fixture-only-secret';
    const worker = new WorkerProcessClient({ entryPath: fixture, workerIdentity: 'worker-test' });
    try {
      await worker.ready();
      const response = await worker.request(request('request-ok'));
      expect(response.type).toBe('execution.prepared');
      expect(response.payload).toMatchObject({ mode: 'ok', parentSecretVisible: false });
      await expect(worker.close()).rejects.toMatchObject({ code: 'worker_active' });
      await expect(worker.request(stopRequest('request-cleanup'))).resolves.toMatchObject({ type: 'execution.stop_evidence' });
      await expect(worker.request(receiptRequest('request-receipt'))).resolves.toMatchObject({ type: 'execution.commit_ack' });
    } finally {
      await worker.close();
      if (oldSecret === undefined) delete process.env.QORKBOT_PARENT_SECRET;
      else process.env.QORKBOT_PARENT_SECRET = oldSecret;
    }
  });

  it('keeps execution IPC exclusive while a signed startup probe is running', async () => {
    const worker = new WorkerProcessClient({ entryPath: fixture, workerIdentity: 'worker-test' });
    try {
      await worker.ready();
      const probing = worker.runIsolationProbe();
      await expect(worker.request(request('request-during-probe')))
        .rejects.toMatchObject({ code: 'worker_probe_active' });
      await expect(probing).resolves.toMatchObject({
        version: 1,
        probeId: 'fixture-probe',
        checks: { fixture: true },
      });
      await expect(worker.request(request('request-after-probe')))
        .resolves.toMatchObject({ type: 'execution.prepared' });
      await worker.request(stopRequest('request-probe-cleanup'));
      await worker.request(receiptRequest('request-probe-receipt'));
    } finally {
      await worker.close();
    }
  });

  it('does not inherit an unrelated parent file descriptor', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'qorkbot-worker-fd-'));
    const sentinelPath = join(directory, 'synthetic-parent-secret.txt');
    writeFileSync(sentinelPath, 'synthetic-fd-secret', { mode: 0o600 });
    const descriptor = openSync(sentinelPath, 'r');
    const worker = new WorkerProcessClient({ entryPath: fixture, workerIdentity: 'worker-test' });
    try {
      expect(descriptor).toBeGreaterThan(3);
      await worker.ready();
      const message = request('request-fd-probe', 'fd-probe');
      message.payload = { ...message.payload, mode: 'fd-probe', descriptor, sentinelPath };
      const response = await worker.request(message);
      expect(response.payload).toMatchObject({ inheritedFdMatchesSentinel: false, parentSecretVisible: false });
      await worker.request(stopRequest('request-fd-cleanup'));
      await worker.request(receiptRequest('request-fd-receipt'));
    } finally {
      await worker.close();
      closeSync(descriptor);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('retires a Worker after request timeout instead of reusing an uncertain execution', async () => {
    const worker = new WorkerProcessClient({ entryPath: fixture, workerIdentity: 'worker-test', requestTimeoutMs: 30, maxInFlightRequests: 1 });
    try {
      await worker.ready();
      const pending = worker.request(request('request-timeout', 'timeout'));
      await expect(worker.request(request('request-timeout', 'timeout'))).rejects.toMatchObject({ code: 'duplicate_request' });
      await expect(pending).rejects.toMatchObject({ code: 'request_timeout' });
      await expect(worker.request(request('request-after-timeout'))).rejects.toMatchObject({ code: 'worker_not_ready' });
    } finally {
      await worker.close();
    }
  });

  it('binds later requests to the prepared Execution and rejects unsigned closure evidence', async () => {
    const worker = new WorkerProcessClient({ entryPath: fixture, workerIdentity: 'worker-test' });
    try {
      await worker.ready();
      await expect(worker.request(request('request-prepare'))).resolves.toMatchObject({ type: 'execution.prepared' });
      const mismatched = { ...launchRequest('request-mismatch'), toolCallId: 'other-tool-call' };
      await expect(worker.request(mismatched)).rejects.toMatchObject({ code: 'protocol_violation' });
      const stop = { ...request('request-stop'), type: 'execution.stop' as const, payload: { evidence: [] } };
      await expect(worker.request(stop)).rejects.toMatchObject({ code: 'protocol_violation' });
      await expect(worker.request(request('request-after-forged-stop'))).rejects.toMatchObject({ code: 'worker_not_ready' });
    } finally {
      await worker.close();
    }
  });

  it('keeps a closed Worker reserved until a signed receipt is acknowledged', async () => {
    const worker = new WorkerProcessClient({ entryPath: fixture, workerIdentity: 'worker-test' });
    try {
      await worker.ready();
      await worker.request(request('request-prepare'));
      await worker.request(launchRequest('request-launch'));
      await expect(worker.request(launchRequest('request-launch-replay'))).rejects.toMatchObject({ code: 'protocol_violation' });
      const stopped = await worker.request({
        ...request('request-stop'), type: 'execution.stop', payload: { mode: 'signed-stop' },
      });
      expect(stopped.type).toBe('execution.stop_evidence');
      await expect(worker.request({
        ...request('request-prepare-next'), executionId: 'execution-2',
      })).rejects.toMatchObject({ code: 'protocol_violation' });
      await worker.request(receiptRequest('request-receipt'));
      await expect(worker.request({
        ...request('request-prepare-next'), executionId: 'execution-2',
      })).resolves.toMatchObject({ type: 'execution.prepared' });
      await worker.request({
        ...stopRequest('request-stop-next'), executionId: 'execution-2',
      });
      await worker.request({ ...receiptRequest('request-receipt-next'), executionId: 'execution-2' });
    } finally {
      await worker.close();
    }
  });

  it('requires the exact planned digest before accepting a mutation ACK', async () => {
    const worker = new WorkerProcessClient({ entryPath: fixture, workerIdentity: 'worker-test' });
    try {
      await worker.ready();
      await worker.request(request('mutation-prepare'));
      const planned = await worker.request(launchRequest('mutation-launch', 'mutation-plan'));
      expect(planned.type).toBe('execution.mutation_planned');
      const planDigest = mutationPlanDigest(planned);
      await expect(worker.request({ ...request('mutation-ack-wrong'), type: 'execution.mutation_ack',
        payload: { planDigest: 'f'.repeat(64) } })).rejects.toMatchObject({ code: 'protocol_violation' });
      await expect(worker.request({ ...request('mutation-ack'), type: 'execution.mutation_ack', payload: { planDigest } }))
        .resolves.toMatchObject({ type: 'execution.mutation_applied', payload: { planDigest, receipt: { appliedMarker: true } } });
      await worker.request(stopRequest('mutation-stop'));
      await worker.request(receiptRequest('mutation-receipt'));
    } finally {
      await worker.close();
    }
  });

  it('kills a Worker that does not complete the startup handshake', async () => {
    const worker = new WorkerProcessClient({ entryPath: neverReadyFixture, workerIdentity: 'worker-test', startupTimeoutMs: 30 });
    await expect(worker.ready()).rejects.toMatchObject({ code: 'worker_not_ready' });
    await worker.close();
  });

  it('fails closed and clears requests after an invalid Worker response or process exit', async () => {
    for (const [id, mode] of [
      ['request-forged-worker', 'wrong-worker'],
      ['request-forged-run', 'wrong-run'],
      ['request-forged-digest', 'wrong-digest'],
      ['request-wrong-response', 'wrong-response'],
    ] as const) {
      const worker = new WorkerProcessClient({ entryPath: fixture, workerIdentity: 'worker-test' });
      await worker.ready();
      await expect(worker.request(request(id, mode))).rejects.toBeInstanceOf(WorkerProcessError);
      await worker.close();
    }

    const crashing = new WorkerProcessClient({ entryPath: fixture, workerIdentity: 'worker-test' });
    await crashing.ready();
    await expect(crashing.request(request('request-crash', 'crash'))).rejects.toMatchObject({ code: 'worker_exited' });
    await crashing.close();
  });
});

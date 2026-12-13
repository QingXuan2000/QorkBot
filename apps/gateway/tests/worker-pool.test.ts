import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { WorkerPool, WorkerPoolError } from '../src/worker/pool.js';
import type { NativeMessage } from '../src/worker/protocol.js';

const fixture = fileURLToPath(new URL('./fixtures/worker-process-fixture.mjs', import.meta.url));
const sourceWorker = fileURLToPath(new URL('../src/worker/index.ts', import.meta.url));

function message(workerIdentity: string, requestId: string, type: NativeMessage['type'], executionId = 'execution-1'): NativeMessage {
  const signer = generateKeyPairSync('ed25519');
  return {
    type, protocolVersion: 1, requestId, executionId, workerIdentity,
    botId: 'bot-1', runId: 'run-1', toolCallId: 'tool-call-1', purpose: 'tool_attempt',
    permissionProfileId: 'profile-1', permissionDigest: 'a'.repeat(64), sandboxProfileDigest: 'b'.repeat(64),
    payload: {
      mode: type === 'execution.stop' ? 'signed-stop' : 'ok',
      ...(type === 'execution.receipt_available' ? { evidenceReferences: ['evidence-one', 'evidence-two'] } : {}),
      ...(type === 'execution.launch' ? { authorization: {
        version: 1, executionId, requestId: 'authorization-1', workerIdentity,
        requestDigest: 'c'.repeat(64), permissionDigest: 'a'.repeat(64), sandboxProfileDigest: 'b'.repeat(64),
        latestStartAt: 4_102_440_000_000, executionDeadlineAt: 4_102_444_800_000, status: 'consumed', issuedAt: 1_790_000_000_000, consumedAt: 1_790_000_001_000,
      } } : {}),
      ...(type === 'execution.prepare' ? {
        execution: {},
        supervisorPublicKey: signer.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
        resourceGroupKey: 'resource-group-1',
        fixtureSupervisorPrivateKey: signer.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      } : {}),
    },
  };
}

describe('Gateway Worker pool', () => {
  it('leases a Worker exclusively and reuses it only after signed closure evidence', async () => {
    const pool = new WorkerPool({ entryPath: fixture, maxWorkers: 1, maxQueuedAcquires: 1, idleTimeoutMs: 1_000 });
    try {
      const first = await pool.acquire();
      expect(pool.activeCount).toBe(1);
      const queuedLease = pool.acquire();
      expect(pool.queuedCount).toBe(1);
      await first.request(message(first.workerIdentity, 'prepare-1', 'execution.prepare'));
      expect(() => first.release()).toThrow(WorkerPoolError);
      await first.request(message(first.workerIdentity, 'launch-1', 'execution.launch'));
      const stop = await first.request(message(first.workerIdentity, 'stop-1', 'execution.stop'));
      expect(stop.type).toBe('execution.stop_evidence');
      await first.request(message(first.workerIdentity, 'receipt-1', 'execution.receipt_available'));
      first.release();
      expect(pool.activeCount).toBe(1);

      const second = await queuedLease;
      expect(second.workerIdentity).toBe(first.workerIdentity);
      second.release();
    } finally {
      await pool.close();
    }
  });

  it('bounds queued acquisitions and removes a caller canceled while waiting', async () => {
    const pool = new WorkerPool({ entryPath: fixture, maxWorkers: 1, maxQueuedAcquires: 1, idleTimeoutMs: 1_000 });
    try {
      const lease = await pool.acquire();
      const controller = new AbortController();
      const waiting = pool.acquire(controller.signal);
      expect(pool.queuedCount).toBe(1);
      await expect(pool.acquire()).rejects.toMatchObject({ code: 'queue_full' });
      controller.abort();
      await expect(waiting).rejects.toMatchObject({ code: 'acquire_aborted' });
      expect(pool.queuedCount).toBe(0);
      lease.release();
    } finally {
      await pool.close();
    }
  });

  it('retires idle Workers and replaces their identity after the configured idle period', async () => {
    const pool = new WorkerPool({ entryPath: fixture, maxWorkers: 1, idleTimeoutMs: 10 });
    try {
      const first = await pool.acquire();
      first.release();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(pool.size).toBe(0);
      const second = await pool.acquire();
      expect(second.workerIdentity).not.toBe(first.workerIdentity);
      second.release();
    } finally {
      await pool.close();
    }
  });

  it('starts the TypeScript Worker entry used by Gateway development mode', async () => {
    const pool = new WorkerPool({ entryPath: sourceWorker, maxWorkers: 1, idleTimeoutMs: 1_000 });
    try {
      const lease = await pool.acquire();
      const response = await lease.request(message(lease.workerIdentity, 'native-disabled', 'execution.prepare'));
      lease.release();
      expect(response.type).toBe('execution.error');
      expect(response.payload).toMatchObject({ code: 'sandbox_profile_policy_mismatch' });
    } finally {
      await pool.close();
    }
  });

  it('refuses pool shutdown while a Worker lease or Execution remains open', async () => {
    const pool = new WorkerPool({ entryPath: fixture, maxWorkers: 1, idleTimeoutMs: 1_000 });
    const lease = await pool.acquire();
    await lease.request(message(lease.workerIdentity, 'prepare-active', 'execution.prepare'));
    await expect(pool.close()).rejects.toMatchObject({ code: 'worker_active' });
    await lease.request(message(lease.workerIdentity, 'stop-active', 'execution.stop'));
    await lease.request(message(lease.workerIdentity, 'receipt-active', 'execution.receipt_available'));
    lease.release();
    await pool.close();
    await expect(pool.acquire()).rejects.toMatchObject({ code: 'pool_closed' });
  });
});

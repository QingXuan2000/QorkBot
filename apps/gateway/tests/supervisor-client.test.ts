import { createHash, randomUUID } from 'node:crypto';
import { fork, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SupervisorProcessClient, SupervisorProcessError } from '../src/supervisor/client.js';
import { createReadOnlySandboxProfile } from '../src/modules/execution/sandbox-profile.js';
import { canonicalJson } from '../src/supervisor/evidence.js';

const supervisorEntry = fileURLToPath(new URL('../dist/supervisor/index.js', import.meta.url));
const forgedProofEntry = fileURLToPath(new URL('./fixtures/supervisor-forged-proof.mjs', import.meta.url));
const noCloseAckEntry = fileURLToPath(new URL('./fixtures/supervisor-no-close-ack.mjs', import.meta.url));
const ignoreShutdownEntry = fileURLToPath(new URL('./fixtures/supervisor-ignore-shutdown.mjs', import.meta.url));
const neverReadyEntry = fileURLToPath(new URL('./fixtures/worker-never-ready.mjs', import.meta.url));
const engineBinary = fileURLToPath(new URL('../native/bin/qorkbot-engine', import.meta.url));

function waitForMessage(child: ChildProcess): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Supervisor fixture message timed out.')), 5_000);
    child.once('message', (message: unknown) => {
      clearTimeout(timer);
      resolve(message as Record<string, unknown>);
    });
  });
}

function waitForExit(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => child.once('exit', (code) => resolve(code)));
}

function spawnSupervisorFixture(): ChildProcess {
  return fork(supervisorEntry, [], {
    execArgv: [],
    env: { QORKBOT_SUPERVISOR_ID: randomUUID() },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'json',
  });
}

describe('Gateway Supervisor process handshake', () => {
  it('pins a direct child Ed25519 key only after a challenge proof and records its Linux identity', async () => {
    const oldSecret = process.env.QORKBOT_PARENT_SECRET;
    process.env.QORKBOT_PARENT_SECRET = 'fixture-only-secret';
    const supervisor = new SupervisorProcessClient({ entryPath: supervisorEntry, deploymentId: 'deployment-test' });
    try {
      const identity = await supervisor.ready();
      expect(identity).toMatchObject({ deploymentId: 'deployment-test', backend: 'linux_systemd_bubblewrap' });
      expect(identity.supervisorPid).toBeGreaterThan(0);
      expect(identity.supervisorStartTime).toMatch(/^\d+$/);
      expect(identity.hostBootId).toMatch(/^[a-f0-9-]{36}$/);
      expect(Buffer.from(identity.supervisorPublicKey, 'base64')).toHaveLength(44);
    } finally {
      await supervisor.close();
      if (oldSecret === undefined) delete process.env.QORKBOT_PARENT_SECRET;
      else process.env.QORKBOT_PARENT_SECRET = oldSecret;
    }
  });

  it('rejects a child that advertises a key but cannot prove possession', async () => {
    const supervisor = new SupervisorProcessClient({ entryPath: forgedProofEntry, deploymentId: 'deployment-test' });
    await expect(supervisor.ready()).rejects.toMatchObject({ code: 'protocol_violation' });
    await supervisor.close();
  });

  it('does not report a post-handshake Supervisor exit as clean without shutdown acknowledgement', async () => {
    const supervisor = new SupervisorProcessClient({ entryPath: noCloseAckEntry, deploymentId: 'deployment-test' });
    await supervisor.ready();
    await expect(supervisor.close()).rejects.toMatchObject({ code: 'protocol_violation' });
  });

  it('reports a forced post-handshake kill when the Supervisor ignores shutdown', async () => {
    const supervisor = new SupervisorProcessClient({ entryPath: ignoreShutdownEntry, deploymentId: 'deployment-test' });
    await supervisor.ready();
    await expect(supervisor.close(25)).rejects.toMatchObject({ code: 'close_timeout' });
  });

  it('rejects unbounded shutdown grace values while leaving the Supervisor closable', async () => {
    const supervisor = new SupervisorProcessClient({ entryPath: supervisorEntry, deploymentId: 'deployment-test' });
    await supervisor.ready();
    await expect(supervisor.close(Number.MAX_SAFE_INTEGER)).rejects.toMatchObject({ code: 'invalid_configuration' });
    await expect(supervisor.close()).resolves.toEqual([]);
  });

  it('rejects an isolation probe before the challenge handshake completes', async () => {
    const child = spawnSupervisorFixture();
    const ready = await waitForMessage(child);
    const exited = waitForExit(child);
    child.send({ type: 'supervisor.probe', protocolVersion: 1,
      supervisorIdentity: ready.supervisorIdentity, requestId: randomUUID() });
    await expect(exited).resolves.toBe(65);
  });

  it('does not enable probes until the parent acknowledges the verified challenge proof', async () => {
    const child = spawnSupervisorFixture();
    const ready = await waitForMessage(child);
    const proofPromise = waitForMessage(child);
    const nonce = 'b'.repeat(64);
    child.send({ type: 'supervisor.challenge', protocolVersion: 1,
      supervisorIdentity: ready.supervisorIdentity, nonce });
    await expect(proofPromise).resolves.toMatchObject({ type: 'supervisor.challenge_proof', nonce });
    const exited = waitForExit(child);
    child.send({ type: 'supervisor.probe', protocolVersion: 1,
      supervisorIdentity: ready.supervisorIdentity, requestId: randomUUID() });
    await expect(exited).resolves.toBe(65);
  });

  it('rejects a repeated challenge after the one-time identity proof', async () => {
    const child = spawnSupervisorFixture();
    const ready = await waitForMessage(child);
    const proofPromise = waitForMessage(child);
    const challenge = { type: 'supervisor.challenge', protocolVersion: 1,
      supervisorIdentity: ready.supervisorIdentity, nonce: 'a'.repeat(64) };
    child.send(challenge);
    await expect(proofPromise).resolves.toMatchObject({ type: 'supervisor.challenge_proof', nonce: challenge.nonce });
    const exited = waitForExit(child);
    child.send(challenge);
    await expect(exited).resolves.toBe(65);
  });

  it('fails and stops a child that does not complete the key handshake', async () => {
    const supervisor = new SupervisorProcessClient({ entryPath: neverReadyEntry, deploymentId: 'deployment-test', startupTimeoutMs: 30 });
    await expect(supervisor.ready()).rejects.toBeInstanceOf(SupervisorProcessError);
    await supervisor.close();
  });

  it('rejects readiness immediately when closed before the child completes its key handshake', async () => {
    const supervisor = new SupervisorProcessClient({ entryPath: neverReadyEntry, deploymentId: 'deployment-test', startupTimeoutMs: 10_000 });
    const readiness = expect(supervisor.ready()).rejects.toMatchObject({ code: 'process_exited' });
    await supervisor.close(5);
    await readiness;
  });

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary))('probes real systemd, cgroup, Bubblewrap and Engine dispatch', async () => {
    const supervisor = new SupervisorProcessClient({ entryPath: supervisorEntry, deploymentId: 'native-probe-test' });
    try {
      const report = await supervisor.runIsolationProbe(25_000);
      expect(Object.values(report.checks).every(Boolean)).toBe(true);
      expect(report.checks).toMatchObject({
        systemdUserUnitActive: true,
        systemdControlGroupPopulated: true,
        bubblewrapPidNamespace: true,
        bubblewrapNetworkNamespace: true,
        bubblewrapUserNamespace: true,
        noNewPrivileges: true,
        memoryMaxApplied: true,
        tasksMaxApplied: true,
        openFileLimitApplied: true,
        runtimeMaxApplied: true,
        cpuQuotaApplied: true,
        temporaryFilesystemBounded: true,
        systemdUnitAndCgroupClosed: true,
        engineReadDispatch: true,
        engineSingleExecutionProcessExit: true,
        engineSystemdUnitClosed: true,
        mutationWorkspaceWritable: true,
        probeCompletedWithinBound: true,
      });
    } finally {
      await supervisor.close();
    }
  }, 30_000);

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary))('executes a prepared stat through the signed Supervisor IPC session and verifies closure', async () => {
    const workspace = mkdtempSync(`${tmpdir()}/qorkbot-supervisor-exec-`);
    const content = 'signed supervisor execution works\n';
    writeFileSync(`${workspace}/hello.txt`, content, { mode: 0o400 });
    const supervisor = new SupervisorProcessClient({ entryPath: supervisorEntry, deploymentId: 'native-execution-test' });
    const ids = { executionId: randomUUID(), requestId: randomUUID(), botId: 'bot-test', runId: randomUUID(),
      toolCallId: randomUUID(), workerIdentity: randomUUID(), permissionProfileId: 'profile-test', resourceGroupKey: randomUUID() };
    const args = { path: 'hello.txt' };
    const requestDigest = createHash('sha256').update(JSON.stringify(args)).digest('hex');
    const permissionDigest = 'a'.repeat(64);
    const { profile, sandboxProfileDigest, effectiveProfileDigest } = createReadOnlySandboxProfile();
    let preparedExecutionId: string | undefined;
    try {
      const identity = await supervisor.ready();
      const anchor = { deploymentId: identity.deploymentId, executionId: ids.executionId, backend: identity.backend,
        hostBootId: identity.hostBootId, resourceGroupKey: ids.resourceGroupKey, workerIdentity: ids.workerIdentity,
        supervisorPid: identity.supervisorPid, supervisorStartTime: identity.supervisorStartTime,
        supervisorPublicKey: identity.supervisorPublicKey };
      const preparedEvidence = await supervisor.prepareExecution({ ...ids, purpose: 'tool_attempt', workspacePath: workspace,
        requestDigest, permissionDigest, sandboxProfileDigest, effectiveProfileDigest,
        anchorDigest: createHash('sha256').update(canonicalJson(anchor)).digest('hex'), profile });
      preparedExecutionId = ids.executionId;
      expect(preparedEvidence).toMatchObject({ evidenceType: 'resource_prepared', payload: { boundaryVerified: true } });
      const now = Date.now();
      const message = {
        type: 'execution.launch' as const, protocolVersion: 1 as const,
        requestId: ids.requestId, executionId: ids.executionId, workerIdentity: ids.workerIdentity,
        botId: ids.botId, runId: ids.runId, toolCallId: ids.toolCallId, purpose: 'tool_attempt' as const,
        permissionProfileId: ids.permissionProfileId, permissionDigest, sandboxProfileDigest,
        payload: { tool: 'stat', arguments: args, authorization: {
          version: 1 as const, executionId: ids.executionId, requestId: ids.requestId, workerIdentity: ids.workerIdentity,
          requestDigest, permissionDigest, sandboxProfileDigest, latestStartAt: now + 10_000,
          executionDeadlineAt: now + 15_000, status: 'consumed' as const, issuedAt: now - 1, consumedAt: now,
        } },
      };
      const launched = await supervisor.launchExecution(message);
      expect(launched.evidence).toMatchObject({ evidenceType: 'process_started', payload: { processIdentityVerified: true } });
      expect(launched.response).toMatchObject({ type: 'execution.result', payload: { kind: 'file', bytes: Buffer.byteLength(content) } });
      const closed = await supervisor.stopExecution(ids.executionId);
      preparedExecutionId = undefined;
      expect(closed.map((item) => item.evidenceType)).toEqual(expect.arrayContaining(['launch_gate_closed', 'resource_group_closed', 'process_stopped']));
      const receipt = await supervisor.createExecutionReceipt(ids.executionId, ['evidence-started', 'evidence-stopped', 'evidence-launch-closed', 'evidence-group-closed']);
      expect(receipt).toMatchObject({ executionId: ids.executionId, requestId: ids.requestId,
        outcome: 'succeeded', effectStatus: 'none', result: { kind: 'file', bytes: Buffer.byteLength(content) } });

      const unstarted = { executionId: randomUUID(), requestId: randomUUID(), botId: ids.botId, runId: randomUUID(),
        toolCallId: randomUUID(), workerIdentity: ids.workerIdentity, permissionProfileId: ids.permissionProfileId,
        resourceGroupKey: randomUUID() };
      const unstartedAnchor = { deploymentId: identity.deploymentId, executionId: unstarted.executionId,
        backend: identity.backend, hostBootId: identity.hostBootId, resourceGroupKey: unstarted.resourceGroupKey,
        workerIdentity: unstarted.workerIdentity, supervisorPid: identity.supervisorPid,
        supervisorStartTime: identity.supervisorStartTime, supervisorPublicKey: identity.supervisorPublicKey };
      await supervisor.prepareExecution({ ...unstarted, purpose: 'tool_attempt', workspacePath: workspace,
        requestDigest, permissionDigest, sandboxProfileDigest, effectiveProfileDigest,
        anchorDigest: createHash('sha256').update(canonicalJson(unstartedAnchor)).digest('hex'), profile });
      preparedExecutionId = unstarted.executionId;
      const unstartedClosure = await supervisor.stopExecution(unstarted.executionId);
      preparedExecutionId = undefined;
      expect(unstartedClosure.map((item) => item.evidenceType)).toEqual(expect.arrayContaining([
        'launch_gate_closed', 'resource_group_closed', 'process_stopped',
      ]));
      const unstartedReceipt = await supervisor.createExecutionReceipt(unstarted.executionId, [
        'unstarted-prepared', 'unstarted-launch-closed', 'unstarted-resource-closed', 'unstarted-process-stopped',
      ]);
      expect(unstartedReceipt).toMatchObject({ executionId: unstarted.executionId, outcome: 'not_started', effectStatus: 'none' });

      const shutdownExecution = { executionId: randomUUID(), requestId: randomUUID(), botId: ids.botId,
        runId: randomUUID(), toolCallId: randomUUID(), workerIdentity: ids.workerIdentity,
        permissionProfileId: ids.permissionProfileId, resourceGroupKey: randomUUID() };
      const shutdownAnchor = { deploymentId: identity.deploymentId, executionId: shutdownExecution.executionId,
        backend: identity.backend, hostBootId: identity.hostBootId, resourceGroupKey: shutdownExecution.resourceGroupKey,
        workerIdentity: shutdownExecution.workerIdentity, supervisorPid: identity.supervisorPid,
        supervisorStartTime: identity.supervisorStartTime, supervisorPublicKey: identity.supervisorPublicKey };
      const shutdownPreparedEvidence = await supervisor.prepareExecution({ ...shutdownExecution, purpose: 'tool_attempt', workspacePath: workspace,
        requestDigest, permissionDigest, sandboxProfileDigest, effectiveProfileDigest,
        anchorDigest: createHash('sha256').update(canonicalJson(shutdownAnchor)).digest('hex'), profile });
      preparedExecutionId = shutdownExecution.executionId;
      const shutdownHandoff = await supervisor.closeForRecovery(shutdownExecution.executionId,
        [{ id: randomUUID(), evidence: shutdownPreparedEvidence }], 10_000);
      preparedExecutionId = undefined;
      expect(shutdownHandoff.evidence.map((record) => record.evidence.evidenceType)).toEqual(expect.arrayContaining([
        'resource_prepared', 'launch_gate_closed', 'resource_group_closed', 'process_stopped',
      ]));
      expect(shutdownHandoff.receipt).toMatchObject({
        executionId: shutdownExecution.executionId, outcome: 'not_started', effectStatus: 'none',
      });
      const inactive = spawnSync('/usr/bin/systemctl', ['--user', 'is-active',
        'qorkbot-exec-' + shutdownExecution.resourceGroupKey + '.service'], { encoding: 'utf8' });
      expect(inactive.error).toBeUndefined();
      expect([3, 4]).toContain(inactive.status);

      const receiptFailureSupervisor = new SupervisorProcessClient({ entryPath: supervisorEntry, deploymentId: 'native-receipt-failure-test' });
      let receiptFailureExecutionId: string | undefined;
      try {
        const receiptFailureIdentity = await receiptFailureSupervisor.ready();
        const receiptFailureExecution = { executionId: randomUUID(), requestId: randomUUID(), botId: ids.botId,
          runId: randomUUID(), toolCallId: randomUUID(), workerIdentity: ids.workerIdentity,
          permissionProfileId: ids.permissionProfileId, resourceGroupKey: randomUUID() };
        const receiptFailureAnchor = { deploymentId: receiptFailureIdentity.deploymentId, executionId: receiptFailureExecution.executionId,
          backend: receiptFailureIdentity.backend, hostBootId: receiptFailureIdentity.hostBootId, resourceGroupKey: receiptFailureExecution.resourceGroupKey,
          workerIdentity: receiptFailureExecution.workerIdentity, supervisorPid: receiptFailureIdentity.supervisorPid,
          supervisorStartTime: receiptFailureIdentity.supervisorStartTime, supervisorPublicKey: receiptFailureIdentity.supervisorPublicKey };
        const receiptFailurePrepared = await receiptFailureSupervisor.prepareExecution({ ...receiptFailureExecution,
          purpose: 'tool_attempt', workspacePath: workspace, requestDigest, permissionDigest, sandboxProfileDigest,
          effectiveProfileDigest, anchorDigest: createHash('sha256').update(canonicalJson(receiptFailureAnchor)).digest('hex'), profile });
        receiptFailureExecutionId = receiptFailureExecution.executionId;
        receiptFailureSupervisor.createExecutionReceipt = async () => {
          throw new SupervisorProcessError('protocol_violation', 'simulated invalid receipt response');
        };
        const evidenceOnlyHandoff = await receiptFailureSupervisor.closeForRecovery(receiptFailureExecution.executionId,
          [{ id: randomUUID(), evidence: receiptFailurePrepared }], 10_000);
        receiptFailureExecutionId = undefined;
        expect(evidenceOnlyHandoff.receipt).toBeUndefined();
        expect(evidenceOnlyHandoff.evidence.map((record) => record.evidence.evidenceType)).toEqual(expect.arrayContaining([
          'resource_prepared', 'launch_gate_closed', 'resource_group_closed', 'process_stopped',
        ]));
      } finally {
        if (receiptFailureExecutionId) await receiptFailureSupervisor.stopExecution(receiptFailureExecutionId).catch(() => undefined);
        await receiptFailureSupervisor.close(10_000);
      }
    } finally {
      if (preparedExecutionId) await supervisor.stopExecution(preparedExecutionId).catch(() => undefined);
      await supervisor.close(10_000);
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 45_000);

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary))('runs the compiled Engine JSONL boundary inside a bounded Bubblewrap systemd service', () => {
    const workspace = mkdtempSync(`${tmpdir()}/qorkbot-engine-workspace-`);
    writeFileSync(`${workspace}/hello.txt`, 'isolated read works\n');
    try {
    const request = {
      type: 'execution.launch', protocolVersion: 1,
      requestId: 'engine-isolation-' + randomUUID(), executionId: 'execution-probe', workerIdentity: 'worker-probe',
      botId: 'bot-probe', runId: 'run-probe', toolCallId: 'tool-call-probe', purpose: 'tool_attempt',
      permissionProfileId: 'profile-probe', permissionDigest: 'a'.repeat(64),
      sandboxProfileDigest: 'b'.repeat(64), payload: { tool: 'read', arguments: { path: 'hello.txt' }, authorization: {
        version: 1, executionId: 'execution-probe', requestId: 'authorization-probe', workerIdentity: 'worker-probe',
        requestDigest: 'c'.repeat(64), permissionDigest: 'a'.repeat(64), sandboxProfileDigest: 'b'.repeat(64),
        latestStartAt: 4_102_440_000_000, executionDeadlineAt: 4_102_444_800_000,
        status: 'consumed', issuedAt: 1_790_000_000_000, consumedAt: 1_790_000_001_000,
      } },
    };
    const unit = `qorkbot-engine-probe-${randomUUID()}.service`;
    const replay = { ...request, requestId: 'engine-isolation-replay' };
    const systemdEnvironment = Object.fromEntries(['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'SYSTEMD_BUS_ADDRESS']
      .filter((name) => process.env[name]).map((name) => [name, process.env[name]!]));
    const result = spawnSync('/usr/bin/systemd-run', [
      '--user', '--quiet', '--wait', '--pipe', '--collect', `--unit=${unit}`, '--slice=qorkbot-engine-probe.slice',
      '--property=NoNewPrivileges=yes', '--property=MemoryMax=128M', '--property=MemorySwapMax=0',
      '--property=TasksMax=32', '--property=CPUQuota=50%', '--property=RuntimeMaxSec=15s',
      '--property=TimeoutStopSec=750ms', '--property=SendSIGKILL=yes', '--property=LimitNOFILE=64',
      '--property=KillMode=control-group', '--', '/usr/bin/bwrap',
      '--unshare-all', '--uid', '0', '--gid', '0', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--ro-bind', workspace, '/workspace/bot', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
      '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
      '--ro-bind', engineBinary, '/qorkbot-engine', '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin',
      '--', '/qorkbot-engine',
    ], {
      input: `${JSON.stringify(request)}\n${JSON.stringify(replay)}\n`, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', ...systemdEnvironment },
      timeout: 20_000, maxBuffer: 1_048_576,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const frames = result.stdout.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toEqual({ type: 'engine.ready', protocolVersion: 1 });
    expect(frames[1]).toEqual({ ...request, type: 'execution.result', payload: { content: 'isolated read works\n', bytesRead: 20 } });
    // The isolated Engine exits after its single launch, so the pipelined replay receives no second response.
    const unitState = spawnSync('/usr/bin/systemctl', ['--user', 'is-active', unit], {
      encoding: 'utf8', env: { PATH: '/usr/bin:/bin', ...systemdEnvironment }, timeout: 2_000,
    });
    expect(unitState.error).toBeUndefined();
    expect(unitState.stdout.trim()).not.toBe('active');
    expect(unitState.status).not.toBe(0);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);
});

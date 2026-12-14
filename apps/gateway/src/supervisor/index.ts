import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { supervisorProbeSigningBytes } from './evidence.js';
import { SUPERVISOR_PROTOCOL_VERSION, supervisorChallengeAckSchema, supervisorExecutionLaunchSchema, supervisorExecutionMutationAckSchema,
  supervisorExecutionPrepareSchema, supervisorExecutionReceiptSchema, supervisorExecutionStopSchema } from './protocol.js';
import { SandboxedEngineSession, type SandboxExecutionPrepare } from './sandboxed-engine-session.js';
import { parseNativeMessage } from '../worker/protocol.js';

const supervisorIdentity = process.env.QORKBOT_SUPERVISOR_ID;
if (!supervisorIdentity || supervisorIdentity.length > 256 || !process.send) process.exit(64);

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const engineBinaryPath = process.env.QORKBOT_ENGINE_BINARY_PATH
  ?? fileURLToPath(new URL('../../native/bin/qorkbot-engine', import.meta.url));
const executionSession = new SandboxedEngineSession(privateKey, engineBinaryPath);
const pid = process.pid;
const publicKeyDer = publicKey.export({ format: 'der', type: 'spki' });
let handshakeComplete = false;
let challengeConsumed = false;
let challengeNonce: string | undefined;
const write = (value: unknown, onSent?: () => void): void => {
  if (!process.send) process.exit(70);
  process.send(value, (error) => {
    if (error) process.exit(70);
    onSent?.();
  });
};

const systemdEnvironment = {
  PATH: '/usr/bin:/bin',
  ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
  ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
  ...(process.env.SYSTEMD_BUS_ADDRESS ? { SYSTEMD_BUS_ADDRESS: process.env.SYSTEMD_BUS_ADDRESS } : {}),
};

function systemdShow(unit: string, property: string): string {
  return execFileSync('/usr/bin/systemctl', ['--user', 'show', unit, `--property=${property}`, '--value'], {
    encoding: 'utf8', env: systemdEnvironment, timeout: 2_000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function probeEngineDispatch(): { read: boolean; singleExecutionProcessExit: boolean; unitClosed: boolean } {
  const enginePath = engineBinaryPath;
  const workspace = mkdtempSync(join(tmpdir(), 'qorkbot-engine-probe-'));
  const unit = `qorkbot-engine-probe-${randomUUID()}.service`;
  try {
    writeFileSync(join(workspace, 'probe.txt'), 'Supervisor launched the isolated Engine.\n', { mode: 0o400 });
    const now = Date.now();
    const authorizationRequestId = `authorization-${randomUUID()}`;
    const argumentsValue = { path: 'probe.txt' };
    const request = {
      type: 'execution.launch', protocolVersion: 1,
      requestId: authorizationRequestId, executionId: `execution-probe-${randomUUID()}`,
      workerIdentity: 'supervisor-probe', botId: 'probe', runId: 'probe-run', toolCallId: 'probe-tool',
      purpose: 'tool_attempt', permissionProfileId: 'probe-profile', permissionDigest: 'a'.repeat(64),
      sandboxProfileDigest: 'b'.repeat(64),
      payload: { tool: 'read', arguments: argumentsValue, authorization: {
        version: 1, executionId: '', requestId: authorizationRequestId, workerIdentity: 'supervisor-probe',
        requestDigest: createHash('sha256').update(JSON.stringify(argumentsValue)).digest('hex'),
        permissionDigest: 'a'.repeat(64), sandboxProfileDigest: 'b'.repeat(64),
        latestStartAt: now + 30_000, executionDeadlineAt: now + 60_000,
        status: 'consumed', issuedAt: now - 1, consumedAt: now,
      } },
    };
    request.payload.authorization.executionId = request.executionId;
    const frames = execFileSync('/usr/bin/systemd-run', [
      '--user', '--quiet', '--wait', '--pipe', '--collect', `--unit=${unit}`, '--slice=qorkbot-engine-probe.slice',
      '--property=NoNewPrivileges=yes', '--property=MemoryMax=128M', '--property=MemorySwapMax=0',
      '--property=TasksMax=32', '--property=CPUQuota=50%', '--property=RuntimeMaxSec=15s',
      '--property=TimeoutStopSec=750ms', '--property=SendSIGKILL=yes', '--property=LimitNOFILE=64',
      '--property=KillMode=control-group', '--', '/usr/bin/bwrap',
      '--unshare-all', '--uid', '0', '--gid', '0', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--ro-bind', workspace, '/workspace/bot',
      '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--proc', '/proc', '--dev', '/dev', '--size', '8388608', '--tmpfs', '/tmp', '--ro-bind', enginePath, '/qorkbot-engine',
      '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--', '/qorkbot-engine',
    ], {
      input: `${JSON.stringify(request)}\n`, encoding: 'utf8', env: systemdEnvironment,
      timeout: 15_000, maxBuffer: 1_048_576, stdio: ['pipe', 'pipe', 'pipe'],
    }).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    const read = frames.length === 2 && frames[0]?.type === 'engine.ready'
      && frames[1]?.type === 'execution.result' && frames[1]?.requestId === request.requestId
      && (frames[1]?.payload as Record<string, unknown> | undefined)?.content === 'Supervisor launched the isolated Engine.\n';
    const singleExecutionProcessExit = frames.length === 2 && frames[0]?.type === 'engine.ready'
      && frames[1]?.type === 'execution.result' && frames[1]?.requestId === request.requestId;
    const unitState = spawnSync('/usr/bin/systemctl', ['--user', 'is-active', unit], {
      encoding: 'utf8', env: systemdEnvironment, timeout: 2_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const unitClosed = !unitState.error && (unitState.status === 3 || unitState.status === 4);
    return { read, singleExecutionProcessExit, unitClosed };
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

/**
 * Verify the exact writable workspace mount used by the mutation profile on
 * disposable data. This probe never receives a Bot workspace path.
 */
function probeMutationWorkspaceWritable(): boolean {
  const workspace = mkdtempSync(join(tmpdir(), 'qorkbot-mutation-probe-'));
  const target = join(workspace, 'target.txt');
  const unit = `qorkbot-mutation-probe-${randomUUID()}.service`;
  try {
    writeFileSync(target, 'before', { mode: 0o400 });
    execFileSync('/usr/bin/systemd-run', [
      '--user', '--quiet', '--wait', '--pipe', '--collect', `--unit=${unit}`, '--slice=qorkbot-mutation-probe.slice',
      '--property=NoNewPrivileges=yes', '--property=MemoryMax=128M', '--property=MemorySwapMax=0',
      '--property=TasksMax=32', '--property=CPUQuota=50%', '--property=RuntimeMaxSec=15s',
      '--property=TimeoutStopSec=750ms', '--property=SendSIGKILL=yes', '--property=LimitNOFILE=64',
      '--property=LimitFSIZE=65536', '--property=KillMode=control-group', '--', '/usr/bin/bwrap',
      '--unshare-all', '--uid', '0', '--gid', '0', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--bind', workspace, '/workspace/bot', '--chdir', '/workspace/bot',
      '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--proc', '/proc', '--dev', '/dev', '--size', '8388608', '--tmpfs', '/tmp',
      '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--', '/usr/bin/sh', '-c',
      'printf after > /workspace/bot/.qorkbot-mutation-probe && /usr/bin/mv -f /workspace/bot/.qorkbot-mutation-probe /workspace/bot/target.txt',
    ], { encoding: 'utf8', env: systemdEnvironment, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
    const unitState = spawnSync('/usr/bin/systemctl', ['--user', 'is-active', unit], {
      encoding: 'utf8', env: systemdEnvironment, timeout: 2_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const unitClosed = !unitState.error && (unitState.status === 3 || unitState.status === 4);
    return unitClosed && readFileSync(target, 'utf8') === 'after';
  } catch {
    try { execFileSync('/usr/bin/systemctl', ['--user', 'stop', unit], { env: systemdEnvironment, timeout: 2_000, stdio: 'ignore' }); }
    catch { /* Verify the unit state below; unknown cleanup fails the whole probe. */ }
    const unitState = spawnSync('/usr/bin/systemctl', ['--user', 'is-active', unit], {
      encoding: 'utf8', env: systemdEnvironment, timeout: 2_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (unitState.error || unitState.status !== 3 && unitState.status !== 4) throw new Error('mutation_probe_cleanup_unverified');
    return false;
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

function probeIsolation(): Record<string, boolean> {
  const probeId = randomUUID();
  const unit = `qorkbot-supervisor-probe-${probeId}.service`;
  const unitStartedAt = Date.now();
  const checks: Record<string, boolean> = {};
  const run = (binary: string, args: string[], timeout = 3_000): string => execFileSync(binary, args, {
    encoding: 'utf8', env: systemdEnvironment, timeout, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const isLive = (cgroup: string): boolean => {
    if (!cgroup.startsWith('/')) return false;
    try { return readFileSync(`/sys/fs/cgroup${cgroup}/cgroup.procs`, 'utf8').trim().length > 0; }
    catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      throw error;
    }
  };
  const waitUntil = (predicate: () => boolean, timeoutMs: number): boolean => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    return predicate();
  };
  let cgroup = '';
  let attempted = false;
  try {
    attempted = true;
    run('/usr/bin/systemd-run', [
      '--user', `--unit=${unit}`, '--collect', '--no-block', '--slice=qorkbot-supervisor-probe.slice',
      '--property=NoNewPrivileges=yes', '--property=MemoryMax=128M', '--property=MemorySwapMax=0',
      '--property=TasksMax=32', '--property=CPUQuota=50%', '--property=RuntimeMaxSec=25s',
      '--property=TimeoutStopSec=750ms', '--property=SendSIGKILL=yes', '--property=LimitNOFILE=64',
      '--property=KillMode=control-group', '--', '/usr/bin/bwrap',
      '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net',
      '--uid', '0', '--gid', '0', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
      '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--size', '8388608', '--tmpfs', '/tmp',
      '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--', '/usr/bin/sleep', '60',
    ]);
    checks.systemdUserUnitActive = waitUntil(() => {
      try { return systemdShow(unit, 'ActiveState') === 'active'; } catch { return false; }
    }, 3_000);
    cgroup = systemdShow(unit, 'ControlGroup');
    if (!cgroup.startsWith('/')) throw new Error('probe_cgroup_missing');
    checks.systemdControlGroupPopulated = waitUntil(() => isLive(cgroup), 3_000);
    const hostPidNamespace = readlinkSync('/proc/self/ns/pid');
    const hostNetNamespace = readlinkSync('/proc/self/ns/net');
    const hostUserNamespace = readlinkSync('/proc/self/ns/user');
    const observedNamespaces = { pid: false, network: false, user: false, noNewPrivileges: false, temporaryFilesystemBounded: false };
    waitUntil(() => {
      const pids = readFileSync(`/sys/fs/cgroup${cgroup}/cgroup.procs`, 'utf8').trim().split(/\s+/).filter(Boolean);
      for (const candidate of pids) {
        try {
          const isolatedPid = readlinkSync(`/proc/${candidate}/ns/pid`) !== hostPidNamespace;
          const isolatedNetwork = readlinkSync(`/proc/${candidate}/ns/net`) !== hostNetNamespace;
          const isolatedUser = readlinkSync(`/proc/${candidate}/ns/user`) !== hostUserNamespace;
          const noNewPrivileges = /^(?:NoNewPrivs):\s+1$/m.test(readFileSync(`/proc/${candidate}/status`, 'utf8'));
          const mountInfo = readFileSync(`/proc/${candidate}/mountinfo`, 'utf8').split('\n');
          const tempMount = mountInfo.find((line) => line.split(' ')[4] === '/tmp');
          const mountFields = tempMount?.split(' ') ?? [];
          const mountSeparator = mountFields.indexOf('-');
          const mountOptions = `${mountFields[5] ?? ''},${mountFields.slice(mountSeparator + 3).join(',')}`;
          const temporaryFilesystemBounded = mountSeparator > 0 && mountFields[mountSeparator + 1] === 'tmpfs'
            && /(?:^|,)size=8192k(?:,|$)/.test(mountOptions);
          // All checks must describe one process. Combining namespace facts from
          // different cgroup members could otherwise produce a false positive.
          if (isolatedPid && isolatedNetwork && isolatedUser && noNewPrivileges && temporaryFilesystemBounded) {
            observedNamespaces.pid = true;
            observedNamespaces.network = true;
            observedNamespaces.user = true;
            observedNamespaces.noNewPrivileges = true;
            observedNamespaces.temporaryFilesystemBounded = true;
            return true;
          }
        } catch { /* a short-lived namespace helper may exit while it is inspected */ }
      }
      return false;
    }, 3_000);
    checks.bubblewrapPidNamespace = observedNamespaces.pid;
    checks.bubblewrapNetworkNamespace = observedNamespaces.network;
    checks.bubblewrapUserNamespace = observedNamespaces.user;
    checks.noNewPrivileges = observedNamespaces.noNewPrivileges;
    checks.temporaryFilesystemBounded = observedNamespaces.temporaryFilesystemBounded;
    checks.memoryMaxApplied = systemdShow(unit, 'MemoryMax') === '134217728';
    checks.tasksMaxApplied = systemdShow(unit, 'TasksMax') === '32';
    checks.openFileLimitApplied = systemdShow(unit, 'LimitNOFILE') === '64';
    checks.runtimeMaxApplied = systemdShow(unit, 'RuntimeMaxUSec') === '25s';
    checks.cpuQuotaApplied = systemdShow(unit, 'CPUQuotaPerSecUSec') === '500ms';
    const engineChecks = probeEngineDispatch();
    checks.engineReadDispatch = engineChecks.read;
    checks.engineSingleExecutionProcessExit = engineChecks.singleExecutionProcessExit;
    checks.engineSystemdUnitClosed = engineChecks.unitClosed;
    checks.mutationWorkspaceWritable = probeMutationWorkspaceWritable();
    const failedChecks = Object.entries(checks).filter(([name, passed]) => !passed && name !== 'mutationWorkspaceWritable').map(([name]) => name);
    if (failedChecks.length) throw new Error(`probe_checks_failed:${failedChecks.join(',')}`);
  } finally {
    if (attempted) {
      try { run('/usr/bin/systemctl', ['--user', 'stop', unit], 5_000); }
      catch { /* verify below; unknown cleanup is not reported as success */ }
      const empty = waitUntil(() => {
        if (cgroup) return !isLive(cgroup);
        try {
          const current = systemdShow(unit, 'ControlGroup');
          return current.length > 0 && !isLive(current);
        } catch { return false; }
      }, 5_000);
      checks.systemdUnitAndCgroupClosed = empty;
      if (!empty) throw new Error('probe_cleanup_unverified');
    }
  }
  checks.probeCompletedWithinBound = Date.now() - unitStartedAt < 15_000;
  if (!checks.probeCompletedWithinBound) throw new Error('probe_exceeded_bound');
  return checks;
}

function signedProbeReport(): Record<string, unknown> {
  const unsigned = { version: 1 as const, probeId: randomUUID(), createdAt: Date.now(), checks: probeIsolation() };
  return { ...unsigned, signature: sign(null, supervisorProbeSigningBytes(unsigned), privateKey).toString('base64') };
}

process.on('message', (raw: unknown) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return process.exit(65);
  const message = raw as Record<string, unknown>;
  if (message.protocolVersion !== SUPERVISOR_PROTOCOL_VERSION || message.supervisorIdentity !== supervisorIdentity) return process.exit(65);
  if (message.type === 'supervisor.interrupt_bash' && handshakeComplete && typeof message.executionId === 'string') {
    executionSession.interruptBash(message.executionId);
    return;
  }
  if (message.type === 'supervisor.shutdown' && message.requestId && typeof message.requestId === 'string') {
    void executionSession.close().then(() => write({ type: 'supervisor.closed', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
      supervisorIdentity, requestId: message.requestId }, () => {
      process.disconnect?.(); process.exit(0);
    })).catch(() => process.exit(70));
    return;
  }
  if (message.type === 'supervisor.execution.prepare' || message.type === 'supervisor.execution.launch'
    || message.type === 'supervisor.execution.mutation_ack'
    || message.type === 'supervisor.execution.stop' || message.type === 'supervisor.execution.receipt') {
    if (!handshakeComplete || typeof message.requestId !== 'string' || !/^[a-zA-Z0-9-]{1,256}$/.test(message.requestId)) return process.exit(65);
    const parsedRequest = message.type === 'supervisor.execution.prepare' ? supervisorExecutionPrepareSchema.safeParse(message)
      : message.type === 'supervisor.execution.launch' ? supervisorExecutionLaunchSchema.safeParse(message)
        : message.type === 'supervisor.execution.mutation_ack' ? supervisorExecutionMutationAckSchema.safeParse(message)
        : message.type === 'supervisor.execution.stop' ? supervisorExecutionStopSchema.safeParse(message)
          : supervisorExecutionReceiptSchema.safeParse(message);
    if (!parsedRequest.success || parsedRequest.data.supervisorIdentity !== supervisorIdentity) return process.exit(65);
    const operation = message.type === 'supervisor.execution.prepare' ? 'prepare'
      : message.type === 'supervisor.execution.launch' ? 'launch'
        : message.type === 'supervisor.execution.mutation_ack' ? 'mutation_ack'
        : message.type === 'supervisor.execution.stop' ? 'stop' : 'receipt';
    void (async () => {
      try {
        if (operation === 'prepare') {
          const execution = parsedRequest.data.type === 'supervisor.execution.prepare'
            ? parsedRequest.data.execution as unknown as SandboxExecutionPrepare : undefined;
          if (!execution) throw new Error('prepare_request_invalid');
          const evidence = await executionSession.prepare(execution);
          write({ type: 'supervisor.execution_result', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
            supervisorIdentity, requestId: message.requestId, operation, evidence: [evidence] });
        } else if (operation === 'launch') {
          const launch = parsedRequest.data.type === 'supervisor.execution.launch'
            ? parseNativeMessage(JSON.stringify(parsedRequest.data.message)) : undefined;
          if (!launch || launch.type !== 'execution.launch') throw new Error('launch_message_invalid');
          const result = await executionSession.launch(launch);
          write({ type: 'supervisor.execution_result', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
            supervisorIdentity, requestId: message.requestId, operation, evidence: [result.evidence], response: result.response });
        } else if (operation === 'stop') {
          const executionId = parsedRequest.data.type === 'supervisor.execution.stop' ? parsedRequest.data.executionId : undefined;
          if (!executionId) throw new Error('execution_id_invalid');
          const evidence = await executionSession.stop(executionId);
          write({ type: 'supervisor.execution_result', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
            supervisorIdentity, requestId: message.requestId, operation, evidence });
        } else if (operation === 'mutation_ack') {
          const ack = parsedRequest.data.type === 'supervisor.execution.mutation_ack'
            ? parseNativeMessage(JSON.stringify(parsedRequest.data.message)) : undefined;
          if (!ack || ack.type !== 'execution.mutation_ack') throw new Error('mutation_ack_message_invalid');
          const response = await executionSession.acknowledgeMutation(ack);
          write({ type: 'supervisor.execution_result', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
            supervisorIdentity, requestId: message.requestId, operation, evidence: [], response });
        } else {
          if (parsedRequest.data.type !== 'supervisor.execution.receipt') throw new Error('receipt_request_invalid');
          const receipt = executionSession.createReceipt(parsedRequest.data.executionId, parsedRequest.data.evidenceReferences);
          write({ type: 'supervisor.execution_result', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
            supervisorIdentity, requestId: message.requestId, operation, evidence: [], receipt });
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message.slice(0, 256) : 'execution_failed';
        write({ type: 'supervisor.execution_error', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
          supervisorIdentity, requestId: message.requestId, operation, reason });
      }
    })();
    return;
  }
  if (message.type === 'supervisor.probe' && typeof message.requestId === 'string'
    && /^[a-zA-Z0-9-]{1,256}$/.test(message.requestId)) {
    if (!handshakeComplete) return process.exit(65);
    try {
      write({ type: 'supervisor.probe_result', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
        supervisorIdentity, requestId: message.requestId, report: signedProbeReport() });
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 256) : 'probe_failed';
      write({ type: 'supervisor.probe_error', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
        supervisorIdentity, requestId: message.requestId, reason });
    }
    return;
  }
  if (message.type === 'supervisor.challenge_ack') {
    const acknowledgement = supervisorChallengeAckSchema.safeParse(message);
    if (!acknowledgement.success || !challengeConsumed || handshakeComplete
      || acknowledgement.data.supervisorIdentity !== supervisorIdentity
      || acknowledgement.data.nonce !== challengeNonce) return process.exit(65);
    handshakeComplete = true;
    write({ type: 'supervisor.handshake_complete', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
      supervisorIdentity, nonce: acknowledgement.data.nonce });
    return;
  }
  if (message.type !== 'supervisor.challenge' || typeof message.nonce !== 'string' || !/^[a-f0-9]{64}$/.test(message.nonce)) return process.exit(65);
  if (handshakeComplete || challengeConsumed) return process.exit(65);
  challengeConsumed = true;
  challengeNonce = message.nonce;
  const transcript = Buffer.from(JSON.stringify({
    version: SUPERVISOR_PROTOCOL_VERSION, supervisorIdentity, pid, nonce: message.nonce,
  }));
  write({
    type: 'supervisor.challenge_proof', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
    supervisorIdentity, pid, nonce: message.nonce, signature: sign(null, transcript, privateKey).toString('base64'),
  });
});

write({
  type: 'supervisor.ready', protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
  supervisorIdentity, pid, publicKey: publicKeyDer.toString('base64'),
});

const closeAfterTransportLoss = (): void => {
  void executionSession.close().then(() => process.exit(0), () => process.exit(70));
};

process.once('disconnect', closeAfterTransportLoss);
process.once('SIGTERM', closeAfterTransportLoss);

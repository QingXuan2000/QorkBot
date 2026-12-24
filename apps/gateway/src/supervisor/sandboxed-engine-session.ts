import { createHash, sign, type KeyObject } from 'node:crypto';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, closeSync, constants, fstatSync, openSync, realpathSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import { filePathPolicy } from '../modules/execution/path-policy.js';
import { fileURLToPath } from 'node:url';
import type { SandboxExecutionProfile } from '../modules/execution/sandbox-profile.js';
import { mutationPlanDigest, parseNativeMessage, type NativeMessage } from '../worker/protocol.js';
import { canonicalJson, supervisorEvidenceSigningBytes, type SignedSupervisorEvidence, type SupervisorEvidenceType } from './evidence.js';
import { verifyMutationAppliedReceipt } from './mutation-receipt.js';
import type { SignedExecutionReceipt } from '../modules/execution/receipts.js';
import { mutationTempNamespace } from '../modules/execution/mutation-temp.js';

const MAX_FRAME_BYTES = 1_048_576;
const ENGINE_READY_TIMEOUT_MS = 5_000;
const ENGINE_RESPONSE_TIMEOUT_MS = 20_000;

export interface SandboxExecutionPrepare {
  executionId: string;
  requestId: string;
  botId: string;
  runId: string;
  toolCallId: string;
  workerIdentity: string;
  purpose: 'tool_attempt' | 'reconciliation';
  permissionProfileId: string;
  resourceGroupKey: string;
  workspacePath: string;
  externalFile?: { workspacePath: string; targetPath: string };
  approvedSensitivePath?: string;
  requestDigest: string;
  permissionDigest: string;
  sandboxProfileDigest: string;
  effectiveProfileDigest: string;
  anchorDigest: string;
  profile: SandboxExecutionProfile;
}

interface ConsumedAuthorization {
  executionId: string;
  requestId: string;
  workerIdentity: string;
  requestDigest: string;
  permissionDigest: string;
  sandboxProfileDigest: string;
  latestStartAt: number;
  executionDeadlineAt: number;
  status: 'consumed';
  issuedAt: number;
  consumedAt: number;
}

interface ActiveSandboxExecution {
  request: SandboxExecutionPrepare;
  workspaceRoot: string;
  unit: string;
  cgroup: string;
  enginePid: number;
  engineStartTime: string;
  mutationNamespace: string;
  child: ChildProcess;
  exitPromise: Promise<number | null>;
  nextLine(): Promise<string>;
  sendLine(line: string): void;
  closeLineReader(): void;
  launched: boolean;
  gateClosed: boolean;
  pendingMutationPlanDigest?: string;
  pendingMutationPlan?: NativeMessage;
  response?: NativeMessage;
  stopPromise?: Promise<SignedSupervisorEvidence[]>;
}

export class SandboxedEngineSession {
  #active?: ActiveSandboxExecution;
  #closed?: { request: SandboxExecutionPrepare; launched: boolean; response?: NativeMessage; receipt?: SignedExecutionReceipt };
  #executionSliceCgroupPath?: string;

  constructor(private readonly privateKey: KeyObject, private readonly engineBinaryPath = fileURLToPath(new URL('../../native/bin/qorkbot-engine', import.meta.url))) {}

  async prepare(request: SandboxExecutionPrepare): Promise<SignedSupervisorEvidence> {
    if (this.#active) throw new Error('execution_session_busy');
    const started = process.hrtime.bigint();
    let profileValidatedAt = started;
    let pathsValidatedAt = started;
    let processSpawnedAt = started;
    let engineReadyAt = started;
    this.#validatePrepare(request);
    const nativeBinding = await import('@qorkbot/native-binding');
    const validated = JSON.parse(nativeBinding.validateSandboxProfile(JSON.stringify(request.profile))) as {
      profileDigest?: unknown; enforcement?: unknown;
    };
    if (validated.profileDigest !== request.sandboxProfileDigest || validated.enforcement !== 'unavailable') {
      throw new Error('sandbox_profile_mismatch');
    }
    profileValidatedAt = process.hrtime.bigint();

    const workspacePath = realpathSync(request.workspacePath);
    if (workspacePath === '/' || !statSync(workspacePath).isDirectory()) throw new Error('workspace_path_invalid');
    if (request.externalFile && (typeof request.externalFile.workspacePath !== 'string'
      || typeof request.externalFile.targetPath !== 'string' || dirname(request.externalFile.targetPath) !== workspacePath)) {
      throw new Error('external_target_invalid');
    }
    if (request.externalFile) {
      const policy = filePathPolicy('read', { path: request.externalFile.targetPath }, request.externalFile.workspacePath);
      if (!policy.outsideWorkspace || policy.protectedPath || policy.resolvedPath !== request.externalFile.targetPath) {
        throw new Error('external_target_invalid');
      }
    }
    let sensitiveRelative: string | undefined;
    if (request.approvedSensitivePath) {
      const originalRoot = request.externalFile?.workspacePath ?? workspacePath;
      const policy = filePathPolicy('read', { path: request.approvedSensitivePath }, originalRoot);
      if (!policy.sensitive || policy.protectedPath || policy.resolvedPath !== request.approvedSensitivePath
        || (request.externalFile ? request.externalFile.targetPath !== request.approvedSensitivePath : policy.outsideWorkspace)) {
        throw new Error('sensitive_target_invalid');
      }
      sensitiveRelative = relative(workspacePath, request.approvedSensitivePath).split(sep).join('/');
    }
    const enginePath = realpathSync(this.engineBinaryPath);
    if (!statSync(enginePath).isFile()) throw new Error('engine_binary_unavailable');
    const mutationNamespace = mutationTempNamespace(request.executionId);
    pathsValidatedAt = process.hrtime.bigint();
    const unit = `qorkbot-exec-${request.resourceGroupKey}.service`;
    // A read-only external access mounts exactly the approved file. A mutation keeps
    // its parent directory because the Engine creates a temporary sibling and renames it.
    const singleFileMount = request.externalFile && request.profile.filesystem.writableRoots.length === 0
      ? { hostPath: request.externalFile.targetPath, name: basename(request.externalFile.targetPath) } : undefined;
    // Pin the approved target and verify the sandbox mounted that same inode.
    const targetFd = !request.externalFile ? undefined
      : singleFileMount
        ? openSync(singleFileMount.hostPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        : openSync(workspacePath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const child = spawn('/usr/bin/systemd-run', this.#systemdRunArgs(unit, workspacePath, enginePath, request.profile, mutationNamespace, sensitiveRelative, singleFileMount), {
      stdio: ['pipe', 'pipe', 'pipe'], env: this.#systemdEnvironment(),
    });
    processSpawnedAt = process.hrtime.bigint();
    const exitPromise = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    const lines = this.#boundedLineReader(child, request.profile.output.maxStdoutBytes);
    let active: ActiveSandboxExecution | undefined;
    try {
      const readyFrame = JSON.parse(await this.#withTimeout(lines.nextLine(), ENGINE_READY_TIMEOUT_MS)) as Record<string, unknown>;
      if (readyFrame.type !== 'engine.ready' || readyFrame.protocolVersion !== 1) throw new Error('engine_handshake_invalid');
      engineReadyAt = process.hrtime.bigint();
      const observed = this.#verifyBoundary(unit, enginePath, request.profile);
      if (targetFd !== undefined) {
        const pinned = fstatSync(targetFd);
        const mounted = statSync(singleFileMount
          ? `/proc/${observed.pid}/root/workspace/bot/${singleFileMount.name}`
          : `/proc/${observed.pid}/root/workspace/bot`);
        if (pinned.dev !== mounted.dev || pinned.ino !== mounted.ino) throw new Error('external_mount_identity_mismatch');
      }
      active = {
        request, workspaceRoot: workspacePath, unit, cgroup: observed.cgroup, enginePid: observed.pid,
        engineStartTime: observed.startTime, mutationNamespace, child, exitPromise, nextLine: lines.nextLine, sendLine: lines.sendLine,
        closeLineReader: lines.close, launched: false, gateClosed: false,
      };
      this.#active = active;
      const timingPath = process.env.QORKBOT_PREP_TIMINGS_PATH;
      if (timingPath?.startsWith('/')) {
        const ms = (a: bigint, b: bigint) => Number(b - a) / 1e6;
        appendFileSync(timingPath, JSON.stringify({
          profileValidationMs: ms(started, profileValidatedAt),
          pathValidationMs: ms(profileValidatedAt, pathsValidatedAt),
          engineSpawnToReadyMs: ms(processSpawnedAt, engineReadyAt),
          boundaryVerificationMs: ms(engineReadyAt, process.hrtime.bigint()),
          totalMs: ms(started, process.hrtime.bigint()),
        }) + '\n', { mode: 0o600 });
      }
      return this.#signedEvidence(request.executionId, 'resource_prepared', {
        executionId: request.executionId, workerIdentity: request.workerIdentity,
        resourceGroupKey: request.resourceGroupKey, boundaryVerified: true,
        processIdentityVerified: true, systemdUnit: unit, cgroup: observed.cgroup,
        enginePid: observed.pid, engineStartTime: observed.startTime,
        ...(!request.profile.process.allowProcessExecution && request.profile.filesystem.writableRoots.length === 1
          ? { singleFileLimitBytes: request.profile.resources.maxSingleFileBytes } : {}),
      });
    } catch (error) {
      lines.close();
      try { this.#stopUnit(unit); } catch { /* process termination and cgroup inspection below decide whether cleanup is proven */ }
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      const exited = await this.#withTimeout(exitPromise, 5_000).then(() => true, () => false);
      if (!exited || !this.#verifyUnitClosed(unit)) throw new Error('execution_close_unverified');
      throw error;
    } finally { if (targetFd !== undefined) closeSync(targetFd); }
  }

  async launch(message: NativeMessage): Promise<{ response: NativeMessage; evidence: SignedSupervisorEvidence }> {
    const active = this.#requireActive(message.executionId);
    if (active.gateClosed || active.launched || message.type !== 'execution.launch') throw new Error('launch_gate_closed');
    if (!this.#matches(active.request, message)) throw new Error('execution_identity_mismatch');
    const payload = message.payload;
    const tool = payload.tool;
    const args = payload.arguments;
    const rawAuthorization = payload.authorization;
    if (!['read','stat','list','glob','grep','write','edit'].includes(String(tool)) || !args || typeof args !== 'object' || Array.isArray(args)
      || !rawAuthorization || typeof rawAuthorization !== 'object' || Array.isArray(rawAuthorization)) {
      throw new Error('tool_request_invalid');
    }
    const mutationProfile = !active.request.profile.process.allowProcessExecution
      && active.request.profile.filesystem.writableRoots.length === 1;
    const mutationTool = tool === 'write' || tool === 'edit';
    if (active.request.profile.process.allowProcessExecution
      || mutationProfile !== mutationTool) {
      throw new Error('native_profile_mismatch');
    }
    const authorization = rawAuthorization as ConsumedAuthorization;
    const now = Date.now();
    const requestDigest = createHash('sha256').update(JSON.stringify(args)).digest('hex');
    if (authorization.status !== 'consumed' || authorization.executionId !== message.executionId
      || authorization.workerIdentity !== message.workerIdentity || authorization.requestId !== message.requestId
      || requestDigest !== active.request.requestDigest || authorization.requestDigest !== active.request.requestDigest
      || authorization.permissionDigest !== message.permissionDigest
      || authorization.sandboxProfileDigest !== message.sandboxProfileDigest
      || !Number.isSafeInteger(authorization.consumedAt) || authorization.issuedAt > authorization.consumedAt
      || authorization.consumedAt > now || authorization.latestStartAt < now
      || authorization.executionDeadlineAt <= now || authorization.executionDeadlineAt <= authorization.latestStartAt) {
      throw new Error('launch_authorization_invalid');
    }
    let engineMessage = message;
    if (active.request.externalFile) {
      const file = active.request.externalFile;
      if (!['read','write','edit','grep'].includes(String(tool)) || typeof (args as Record<string, unknown>).path !== 'string') {
        throw new Error('external_target_invalid');
      }
      const policy = filePathPolicy(String(tool), args as Record<string, unknown>, file.workspacePath);
      if (!policy.outsideWorkspace || policy.protectedPath || policy.resolvedPath !== file.targetPath
        || policy.sensitive && active.request.approvedSensitivePath !== policy.resolvedPath
        || dirname(file.targetPath) !== active.workspaceRoot) throw new Error('external_target_changed');
      engineMessage = { ...message, payload: { ...payload, arguments: { ...args as Record<string, unknown>, path: basename(file.targetPath) } } };
    } else if (['read','write','edit','grep'].includes(String(tool)) && typeof (args as Record<string, unknown>).path === 'string') {
      const policy = filePathPolicy(String(tool), args as Record<string, unknown>, active.workspaceRoot);
      if (policy.outsideWorkspace || policy.protectedPath || !policy.resolvedPath
        || policy.sensitive && active.request.approvedSensitivePath !== policy.resolvedPath) throw new Error('workspace_target_changed');
      const path = relative(active.workspaceRoot, policy.resolvedPath).split(sep).join('/') || '.';
      engineMessage = { ...message, payload: { ...payload, arguments: { ...args as Record<string, unknown>, path } } };
    }
    active.launched = true;
    const startedAt = Date.now();
    const evidence = this.#signedEvidence(message.executionId, 'process_started', {
      executionId: message.executionId, workerIdentity: message.workerIdentity,
      resourceGroupKey: active.request.resourceGroupKey, processIdentityVerified: true,
      processId: active.enginePid, processStartTime: active.engineStartTime, startedAt,
    }, startedAt);
    active.sendLine(JSON.stringify(engineMessage));
    let response = parseNativeMessage(await this.#withTimeout(active.nextLine(), ENGINE_RESPONSE_TIMEOUT_MS));
    if (engineMessage !== message && response.type === 'execution.result' && response.payload.noOp === true) {
      response = { ...response, payload: { ...response.payload, path: (args as Record<string, unknown>).path } };
    }
    if (response.requestId !== message.requestId || response.executionId !== message.executionId
      || response.workerIdentity !== message.workerIdentity || response.botId !== message.botId
      || response.runId !== message.runId || response.toolCallId !== message.toolCallId
      || response.permissionDigest !== message.permissionDigest || response.sandboxProfileDigest !== message.sandboxProfileDigest
      || !['execution.result', 'execution.error', 'execution.mutation_planned'].includes(response.type)) {
      throw new Error('engine_response_mismatch');
    }
    if (response.type === 'execution.mutation_planned') {
      if (active.pendingMutationPlanDigest || response.requestId !== active.request.requestId) throw new Error('mutation_plan_identity_mismatch');
      active.pendingMutationPlanDigest = mutationPlanDigest(response);
      active.pendingMutationPlan = response;
    } else active.response = response;
    return { response, evidence };
  }

  async acknowledgeMutation(message: NativeMessage): Promise<NativeMessage> {
    const active = this.#requireActive(message.executionId);
    if (active.gateClosed || !active.launched || message.type !== 'execution.mutation_ack'
      || !active.pendingMutationPlanDigest || message.payload.planDigest !== active.pendingMutationPlanDigest
      || message.workerIdentity !== active.request.workerIdentity || message.botId !== active.request.botId
      || message.runId !== active.request.runId || message.toolCallId !== active.request.toolCallId
      || message.purpose !== active.request.purpose || message.permissionProfileId !== active.request.permissionProfileId
      || message.permissionDigest !== active.request.permissionDigest
      || message.sandboxProfileDigest !== active.request.sandboxProfileDigest) {
      throw new Error('mutation_ack_without_plan');
    }
    active.sendLine(JSON.stringify(message));
    const response = parseNativeMessage(await this.#withTimeout(active.nextLine(), ENGINE_RESPONSE_TIMEOUT_MS));
    if (response.type !== 'execution.mutation_applied' || response.payload.planDigest !== active.pendingMutationPlanDigest
      || response.requestId !== message.requestId || response.executionId !== message.executionId
      || response.workerIdentity !== message.workerIdentity || response.botId !== message.botId
      || response.runId !== message.runId || response.toolCallId !== message.toolCallId
      || response.purpose !== message.purpose || response.permissionProfileId !== message.permissionProfileId
      || response.permissionDigest !== message.permissionDigest
      || response.sandboxProfileDigest !== message.sandboxProfileDigest) {
      throw new Error('mutation_applied_mismatch');
    }
    if (!active.pendingMutationPlan) throw new Error('mutation_plan_missing');
    verifyMutationAppliedReceipt(active.pendingMutationPlan, response);
    active.pendingMutationPlanDigest = undefined;
    active.pendingMutationPlan = undefined;
    active.response = response;
    return response;
  }

  createReceipt(executionId: string, evidenceReferences: string[]): SignedExecutionReceipt {
    if (!this.#closed || this.#closed.request.executionId !== executionId) throw new Error('execution_not_closed');
    if (this.#closed.receipt) return this.#closed.receipt;
    if (!Array.isArray(evidenceReferences) || evidenceReferences.length < 2 || evidenceReferences.length > 128
      || evidenceReferences.some((id) => typeof id !== 'string' || !id.trim() || id.length > 256 || id.includes('\0'))
      || new Set(evidenceReferences).size !== evidenceReferences.length) throw new Error('receipt_references_invalid');
    const request = this.#closed.request;
    const response = this.#closed.response;
    const outcome: SignedExecutionReceipt['outcome'] = !this.#closed.launched ? 'not_started'
      : response?.type === 'execution.result' ? 'succeeded'
        : response?.type === 'execution.mutation_applied' ? 'succeeded'
        : response?.type === 'execution.error' ? 'failed' : 'unknown';
    if (outcome === 'unknown') throw new Error('execution_outcome_unknown');
    const effectStatus = response?.type === 'execution.mutation_applied' ? 'confirmed' as const : 'none' as const;
    const result = outcome === 'not_started' ? undefined : response?.payload;
    const unsigned = {
      version: 1 as const, executionId, requestId: request.requestId,
      anchorDigest: request.anchorDigest, profileDigest: request.effectiveProfileDigest,
      outcome, effectStatus,
      ...(result === undefined ? {} : { result }),
      resultDigest: createHash('sha256').update(canonicalJson(result === undefined ? null : result)).digest('hex'),
      evidenceReferences, createdAt: Date.now(),
    };
    const receipt: SignedExecutionReceipt = {
      ...unsigned,
      signature: sign(null, Buffer.from(canonicalJson(unsigned)), this.privateKey).toString('base64'),
    };
    this.#closed.receipt = receipt;
    return receipt;
  }

  async stop(executionId: string): Promise<SignedSupervisorEvidence[]> {
    const active = this.#requireActive(executionId);
    if (active.stopPromise) return active.stopPromise;
    active.gateClosed = true;
    active.stopPromise = this.#stop(active);
    return active.stopPromise;
  }

  async close(): Promise<void> {
    if (this.#active) await this.stop(this.#active.request.executionId);
  }

  #validatePrepare(request: SandboxExecutionPrepare): void {
    if (![request.executionId, request.requestId, request.botId, request.runId, request.toolCallId,
      request.workerIdentity, request.permissionProfileId, request.resourceGroupKey].every((value) =>
      typeof value === 'string' && value.length > 0 && value.length <= 256 && !value.includes('\0'))
      || ![request.requestDigest, request.permissionDigest, request.sandboxProfileDigest,
        request.effectiveProfileDigest, request.anchorDigest].every((value) => /^[a-f0-9]{64}$/i.test(value))
      || !/^[a-zA-Z0-9-]{1,200}$/.test(request.resourceGroupKey)
      || !request.workspacePath.startsWith('/')
      || request.profile.filesystem.workspaceRoot !== '/workspace/bot'
      || request.profile.filesystem.readableRoots.length !== 1
      || request.profile.filesystem.readableRoots[0] !== '/workspace/bot'
      || request.profile.filesystem.writableRoots.length > 1
      || (request.profile.filesystem.writableRoots.length === 1 && request.profile.filesystem.writableRoots[0] !== '/workspace/bot')
      || request.profile.process.allowProcessExecution !== false
      || request.profile.filesystem.runtimeRoots.length !== 1
      || request.profile.filesystem.runtimeRoots[0] !== '/usr'
      || !request.profile.filesystem.privateTemporaryDirectory
      || request.profile.filesystem.maxTemporaryDirectoryBytes !== 8_388_608
      || request.profile.filesystem.allowExternalFilesystem
      || typeof request.profile.process.allowProcessExecution !== 'boolean' || !request.profile.process.noNewPrivileges
      || !request.profile.process.isolatedPidNamespace
      || request.profile.network.mode !== 'none' || !request.profile.network.independentNamespace
      || request.profile.environment.inheritHostEnvironment || Object.keys(request.profile.environment.allowedVariables).length !== 0
      || request.profile.resources.maxMemoryBytes !== 134_217_728 || request.profile.resources.maxProcesses !== 32
      || request.profile.resources.cpuQuotaPercent !== 50 || request.profile.resources.maxDurationMs !== 15_000
      || request.profile.resources.maxOpenFiles !== 64 || request.profile.resources.maxSingleFileBytes !== 65_536
      || request.profile.output.maxStdoutBytes !== 1_048_576 || request.profile.output.maxStderrBytes !== 262_144
      || request.profile.output.maxResultBytes !== 1_048_576) {
      throw new Error('sandbox_profile_policy_mismatch');
    }
    if (createHash('sha256').update(canonicalJson(request.profile)).digest('hex') !== request.effectiveProfileDigest) {
      throw new Error('effective_profile_digest_mismatch');
    }
  }

  #systemdRunArgs(unit: string, workspace: string, engine: string, profile: SandboxExecutionProfile, mutationNamespace: string,
    sensitiveRelative?: string, externalFile?: { hostPath: string; name: string }): string[] {
    const r = profile.resources;
    const processMode = profile.process.allowProcessExecution;
    const mutationMode = !processMode && profile.filesystem.writableRoots.length === 1;
    return [
      '--user', '--quiet', '--wait', '--pipe', '--collect', `--unit=${unit}`, '--slice=qorkbot-executions.slice',
      '--property=NoNewPrivileges=yes', `--property=MemoryMax=${r.maxMemoryBytes}`, '--property=MemorySwapMax=0',
      `--property=TasksMax=${r.maxProcesses}`, `--property=CPUQuota=${r.cpuQuotaPercent}%`,
      `--property=RuntimeMaxSec=${Math.ceil(r.maxDurationMs / 1000)}s`, '--property=TimeoutStopSec=750ms',
      '--property=SendSIGKILL=yes', `--property=LimitNOFILE=${r.maxOpenFiles}`, '--property=KillMode=control-group',
      ...(mutationMode ? [`--property=LimitFSIZE=${r.maxSingleFileBytes}`] : []),
      '--', '/usr/bin/bwrap', '--unshare-all', ...(profile.network.mode === 'full' ? ['--share-net'] : []),
      '--uid', '0', '--gid', '0', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', ...(processMode
        ? ['--overlay-src', workspace, '--tmp-overlay', '/workspace/bot', '--chdir', '/workspace/bot', '--new-session',
          '--ro-bind', process.execPath, '/opt/node/bin/node',
          '--ro-bind-try', resolve(dirname(process.execPath), '../lib/node_modules/npm'), '/opt/node/lib/node_modules/npm',
          '--symlink', '../lib/node_modules/npm/bin/npm-cli.js', '/opt/node/bin/npm',
          '--symlink', '../lib/node_modules/npm/bin/npx-cli.js', '/opt/node/bin/npx']
        : mutationMode
          ? ['--bind', workspace, '/workspace/bot', '--chdir', '/workspace/bot']
          : externalFile
            ? ['--dir', '/workspace/bot', '--ro-bind', externalFile.hostPath, '/workspace/bot/' + externalFile.name]
            : ['--ro-bind', workspace, '/workspace/bot']),
      '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      ...(processMode ? [] : ['--proc', '/proc']), '--dev', '/dev', '--size', String(profile.filesystem.maxTemporaryDirectoryBytes),
      '--tmpfs', '/tmp', '--ro-bind', engine, '/qorkbot-engine',
      '--clearenv', '--setenv', 'PATH', processMode ? '/opt/node/bin:/usr/bin:/bin' : '/usr/bin:/bin',
      '--setenv', 'HOME', '/workspace/bot', '--setenv', 'QORKBOT_MUTATION_NAMESPACE', mutationNamespace,
      ...(sensitiveRelative ? ['--setenv', 'QORKBOT_APPROVED_FILE', sensitiveRelative] : []),
      '--', '/qorkbot-engine',
    ];
  }

  #verifyBoundary(unit: string, enginePath: string, profile: SandboxExecutionProfile): { cgroup: string; pid: number; startTime: string } {
    const expectedExecutable = statSync(enginePath);
    const mutationMode = !profile.process.allowProcessExecution && profile.filesystem.writableRoots.length === 1;
    let pid: number | undefined;
    const cgroupRoot = this.#executionSliceCgroupPath
      ?? (this.#executionSliceCgroupPath = this.#systemdShow('qorkbot-executions.slice', 'ControlGroup'));
    if (!cgroupRoot.startsWith('/')) throw new Error('systemd_cgroup_missing');
    const cgroup = `${cgroupRoot}/${unit}`;
    const cgroupPath = `/sys/fs/cgroup${cgroup}`;
    const cgroupProcesses = readFileSync(`${cgroupPath}/cgroup.procs`, 'utf8').trim().split(/\s+/).filter(Boolean);
    for (const rawPid of cgroupProcesses) {
      const candidate = Number(rawPid);
      try {
        const executable = statSync(`/proc/${candidate}/exe`);
        if (executable.dev !== expectedExecutable.dev || executable.ino !== expectedExecutable.ino) continue;
        const candidateCgroup = readFileSync(`/proc/${candidate}/cgroup`, 'utf8').split('\n').find((line) => line.startsWith('0::'))?.slice(3);
        if (candidateCgroup !== cgroup) continue;
        pid = candidate;
        break;
      } catch { /* process may exit while /proc is inspected */ }
    }
    if (!pid) throw new Error('engine_process_not_verified');

    // Read the kernel-applied cgroup and rlimit values directly. The verified
    // Engine PID, cgroup membership, namespace facts, and limits now come from
    // one live process and its controlling cgroup, without a systemctl subprocess.
    const memory = readFileSync(`${cgroupPath}/memory.max`, 'utf8').trim();
    const memorySwap = readFileSync(`${cgroupPath}/memory.swap.max`, 'utf8').trim();
    const tasks = readFileSync(`${cgroupPath}/pids.max`, 'utf8').trim();
    const [cpuQuotaRaw, cpuPeriodRaw] = readFileSync(`${cgroupPath}/cpu.max`, 'utf8').trim().split(/\s+/);
    const cpuQuota = Number(cpuQuotaRaw);
    const cpuPeriod = Number(cpuPeriodRaw);
    if (memory !== String(profile.resources.maxMemoryBytes) || memorySwap !== '0'
      || tasks !== String(profile.resources.maxProcesses) || !Number.isSafeInteger(cpuQuota)
      || !Number.isSafeInteger(cpuPeriod) || cpuPeriod < 1
      || cpuQuota * 100 !== cpuPeriod * profile.resources.cpuQuotaPercent) throw new Error('systemd_limits_mismatch');
    const hostPidNs = readlinkSync('/proc/self/ns/pid');
    const hostNetNs = readlinkSync('/proc/self/ns/net');
    const hostUserNs = readlinkSync('/proc/self/ns/user');
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const noNewPrivileges = /^NoNewPrivs:\s+1$/m.test(status);
    const limits = readFileSync(`/proc/${pid}/limits`, 'utf8').split('\n');
    const openFileLimits = limits.find((line) => line.startsWith('Max open files'))?.trim().split(/\s+/).slice(3, 5) ?? [];
    const singleFileLimits = limits.find((line) => line.startsWith('Max file size'))?.trim().split(/\s+/).slice(3, 5) ?? [];
    const mountInfo = readFileSync(`/proc/${pid}/mountinfo`, 'utf8').split('\n');
    const workspaceMount = mountInfo.find((line) => line.split(' ')[4] === '/workspace/bot');
    const workspaceMountFields = workspaceMount?.split(' ') ?? [];
    const workspaceMountOptions = workspaceMountFields[5]?.split(',') ?? [];
    if (!profile.process.allowProcessExecution && profile.filesystem.writableRoots.length === 1
      && (!workspaceMountOptions.includes('rw') || workspaceMount?.includes(' - overlay '))) {
      throw new Error('mutation_workspace_mount_not_verified');
    }
    if (!profile.process.allowProcessExecution && profile.filesystem.writableRoots.length === 0
      && !workspaceMountOptions.includes('ro')) {
      throw new Error('read_only_workspace_mount_not_verified');
    }
    const tempMount = mountInfo.find((line) => line.split(' ')[4] === '/tmp');
    const mountFields = tempMount?.split(' ') ?? [];
    const mountSeparator = mountFields.indexOf('-');
    const mountOptions = `${mountFields[5] ?? ''},${mountFields.slice(mountSeparator + 3).join(',')}`;
    const tempFilesystemBounded = mountSeparator > 0 && mountFields[mountSeparator + 1] === 'tmpfs'
      && new RegExp(`(?:^|,)size=${profile.filesystem.maxTemporaryDirectoryBytes / 1024}k(?:,|$)`).test(mountOptions);
    const networkIsolated = profile.network.mode === 'full'
      ? readlinkSync(`/proc/${pid}/ns/net`) === hostNetNs
      : readlinkSync(`/proc/${pid}/ns/net`) !== hostNetNs;
    const namespacesIsolated = readlinkSync(`/proc/${pid}/ns/pid`) !== hostPidNs
      && networkIsolated
      && readlinkSync(`/proc/${pid}/ns/user`) !== hostUserNs;
    if (!noNewPrivileges || openFileLimits[0] !== String(profile.resources.maxOpenFiles)
      || openFileLimits[1] !== String(profile.resources.maxOpenFiles)
      || mutationMode && (singleFileLimits[0] !== String(profile.resources.maxSingleFileBytes)
        || singleFileLimits[1] !== String(profile.resources.maxSingleFileBytes))
      || !namespacesIsolated || !tempFilesystemBounded) {
      throw new Error('sandbox_boundary_mismatch');
    }
    return { cgroup, pid, startTime: this.#processStartTime(pid) };
  }

  async #stop(active: ActiveSandboxExecution): Promise<SignedSupervisorEvidence[]> {
    active.closeLineReader();
    active.child.stdin?.end();
    let exit = await this.#withTimeout(active.exitPromise, 2_000).catch(() => null);
    if (exit === null) {
      this.#stopUnit(active.unit);
      exit = await this.#withTimeout(active.exitPromise, 5_000).catch(() => null);
    }
    if (exit === null) throw new Error('execution_close_timeout');
    const empty = this.#waitForCgroupEmpty(active.cgroup, 3_000);
    if (empty) {
      const mutationPath = active.pendingMutationPlan?.payload.relativePath;
      if (typeof mutationPath === 'string') {
        const nativeBinding = await import('@qorkbot/native-binding');
        if (nativeBinding.cleanupMutationTemp(active.workspaceRoot, mutationPath, active.mutationNamespace)) {
          active.pendingMutationPlan = undefined;
          active.pendingMutationPlanDigest = undefined;
        }
      }
    }
    // systemd-run uses --wait and --collect: its exit means the transient unit
    // has deactivated. The empty cgroup check independently proves no process
    // remains, so a second systemctl subprocess adds latency without new evidence.
    if (exit !== 0 || !empty) {
      throw new Error('execution_close_unverified');
    }
    const now = Date.now();
    const common = { executionId: active.request.executionId, workerIdentity: active.request.workerIdentity,
      resourceGroupKey: active.request.resourceGroupKey };
    const evidence = [
      this.#signedEvidence(active.request.executionId, 'launch_gate_closed', {
        ...common, authorizationInvalidated: true, noPendingLaunchActions: true,
      }, now),
      this.#signedEvidence(active.request.executionId, 'resource_group_closed', {
        ...common, resourcesClosed: true, systemdUnitInactive: true, processStopped: true,
      }, now),
    ];
    // The Engine process starts during prepare and must be independently proven stopped even when launch never happened.
    evidence.push(this.#signedEvidence(active.request.executionId, 'process_stopped', {
      ...common, processStopped: true, toolLaunchAttempted: active.launched, stoppedAt: now,
    }, now));
    this.#closed = { request: active.request, launched: active.launched,
      ...(active.response ? { response: active.response } : {}) };
    this.#active = undefined;
    return evidence;
  }

  #requireActive(executionId: string): ActiveSandboxExecution {
    if (!this.#active || this.#active.request.executionId !== executionId) throw new Error('execution_not_prepared');
    return this.#active;
  }

  #matches(request: SandboxExecutionPrepare, message: NativeMessage): boolean {
    return message.executionId === request.executionId && message.workerIdentity === request.workerIdentity
      && message.requestId === request.requestId && message.botId === request.botId && message.runId === request.runId
      && message.toolCallId === request.toolCallId && message.purpose === request.purpose
      && message.permissionProfileId === request.permissionProfileId
      && message.permissionDigest === request.permissionDigest
      && message.sandboxProfileDigest === request.sandboxProfileDigest;
  }

  #signedEvidence(executionId: string, evidenceType: SupervisorEvidenceType, payload: Record<string, unknown>, createdAt = Date.now()): SignedSupervisorEvidence {
    const unsigned = { version: 1 as const, executionId, evidenceType, createdAt, payload };
    return { ...unsigned, signature: sign(null, supervisorEvidenceSigningBytes(executionId, evidenceType, createdAt, payload), this.privateKey).toString('base64') };
  }

  #systemdShow(unit: string, property: string): string {
    return execFileSync('/usr/bin/systemctl', ['--user', 'show', unit, `--property=${property}`, '--value'], {
      encoding: 'utf8', env: this.#systemdEnvironment(), timeout: 2_000, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  #systemdEnvironment(): NodeJS.ProcessEnv {
    return {
      PATH: '/usr/bin:/bin',
      ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
      ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
      ...(process.env.SYSTEMD_BUS_ADDRESS ? { SYSTEMD_BUS_ADDRESS: process.env.SYSTEMD_BUS_ADDRESS } : {}),
    };
  }

  #processStartTime(pid: number): string {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    const startTime = stat.slice(close + 2).trim().split(/\s+/)[19];
    if (!startTime || !/^\d+$/.test(startTime)) throw new Error('process_identity_unavailable');
    return startTime;
  }

  #waitForCgroupEmpty(cgroup: string, timeoutMs: number): boolean {
    const deadline = Date.now() + timeoutMs;
    do {
      try {
        const processes = readFileSync(`/sys/fs/cgroup${cgroup}/cgroup.procs`, 'utf8').trim();
        if (!processes) return true;
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        if (code === 'ENOENT' || code === 'ENOTDIR') return true;
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    } while (Date.now() < deadline);
    return false;
  }

  #stopUnit(unit: string): void {
    const result = spawnSync('/usr/bin/systemctl', ['--user', 'stop', unit], {
      encoding: 'utf8', env: this.#systemdEnvironment(), timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.error || result.status !== 0) throw new Error('execution_stop_failed');
  }

  #verifyUnitClosed(unit: string): boolean {
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const state = spawnSync('/usr/bin/systemctl', ['--user', 'is-active', unit], {
        encoding: 'utf8', env: this.#systemdEnvironment(), timeout: 1_000, stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (state.error) return false;
      if (state.status === 4) return true;
      if (state.status === 3) {
        try {
          const cgroup = this.#systemdShow(unit, 'ControlGroup');
          if (!cgroup.startsWith('/') || !this.#waitForCgroupEmpty(cgroup, 100)) return false;
        } catch { return false; }
        return true;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    return false;
  }

  #boundedLineReader(child: ChildProcess, maxBytes: number): {
    nextLine(): Promise<string>; sendLine(line: string): void; close(): void;
  } {
    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    const queue: string[] = [];
    const waiters: Array<{ resolve(line: string): void; reject(error: Error): void; timer: NodeJS.Timeout }> = [];
    let outputBytes = 0;
    let failure: Error | undefined;
    lines.on('line', (line) => {
      if (Buffer.byteLength(line) > MAX_FRAME_BYTES) { fail(new Error('engine_frame_too_large')); return; }
      const waiter = waiters.shift();
      if (waiter) { clearTimeout(waiter.timer); waiter.resolve(line); }
      else queue.push(line);
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > maxBytes) fail(new Error('engine_output_limit_exceeded'));
    });
    let stderrBytes = 0;
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > 262_144) fail(new Error('engine_stderr_limit_exceeded'));
    });
    child.once('error', (error) => fail(error));
    child.once('exit', () => fail(new Error('engine_exited')));
    const fail = (error: Error) => {
      failure ??= error;
      for (const waiter of waiters.splice(0)) { clearTimeout(waiter.timer); waiter.reject(failure); }
    };
    return {
      nextLine: () => {
        const line = queue.shift();
        if (line !== undefined) return Promise.resolve(line);
        if (failure) return Promise.reject(failure);
        return new Promise((resolve, reject) => {
          const waiter = { resolve, reject, timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            reject(new Error('engine_response_timeout'));
          }, ENGINE_RESPONSE_TIMEOUT_MS) };
          waiter.timer.unref();
          waiters.push(waiter);
        });
      },
      sendLine: (line) => {
        if (!child.stdin || child.stdin.destroyed) throw new Error('engine_input_unavailable');
        child.stdin.write(`${line}\n`, (error) => { if (error) fail(error); });
      },
      close: () => lines.close(),
    };
  }

  #withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    return Promise.race([promise, new Promise<T>((_, reject) => {
      const timer = setTimeout(() => reject(new Error('execution_timeout')), timeoutMs);
      timer.unref();
    })]);
  }
}

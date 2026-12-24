import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { filePathPolicy, isSafeWorkspaceRoot } from './path-policy.js';
import type { GatewayStore } from '../store/sqlite-store.js';
import type { WorkerPool } from '../../worker/pool.js';
import type { NativeMessage } from '../../worker/protocol.js';
import type { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import { canonicalJson } from '../../supervisor/evidence.js';
import { ExecutionReceiptSpool } from './receipt-spool.js';
import { createMutationSandboxProfile, createReadOnlySandboxProfile } from './sandbox-profile.js';
import { createExecutionWriteQueue } from './storage-commands.js';
import { persistMutationPlanAndAcknowledge } from './mutation-acknowledger.js';
import { decideToolPermission } from './tool-permission-engine.js';
import { validReadArguments, validGrepArguments } from './file-tool-arguments.js';
import { resolveBotWorkDirectory } from '../workspace/bot-workspace.js';

type Row = Record<string, unknown>;
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

export interface NativeReadInput {
  toolCallId: string;
  signal?: AbortSignal;
  authorizeTool?: boolean;
}

export type NativeMutationResult = { executionId: string; toolName: 'write' | 'edit'; path: string; contentDigest: string; noOp: boolean; planDigest?: string };

export type NativeExecutionResult = NativeReadResult | NativeMutationResult;

export type NativeReadResult =
  | { executionId: string; toolName: 'read'; content: string; bytesRead: number }
  | { executionId: string; toolName: 'stat'; kind: 'file' | 'directory'; bytes: number }
  | { executionId: string; toolName: 'list'; entries: Array<{ name: string; kind: 'file' | 'directory'; bytes: number }> }
  | { executionId: string; toolName: 'glob'; matches: string[] }
  | { executionId: string; toolName: 'grep'; matches: Array<{ path: string; line: number; text: string }> };

/** Executes one authorized read-only workspace tool through Registry, Supervisor and the durable Receipt path. */
export class NativeReadExecutor {
  readonly supportsAuthorizationMerge = true;
  readonly #receiptSpool: ExecutionReceiptSpool;
  private readonly modelWrites: StorageWriteCommandQueue;
  constructor(private readonly store: GatewayStore, private readonly dataDirectory: string, private readonly workerPool: WorkerPool,
    modelWrites?: StorageWriteCommandQueue) {
    this.modelWrites = modelWrites ?? createExecutionWriteQueue(store);
    this.#receiptSpool = new ExecutionReceiptSpool(`${dataDirectory}/execution/receipts`);
  }

  async execute(input: NativeReadInput): Promise<NativeReadResult> {
    return await this.#execute(input, false) as NativeReadResult;
  }

  async executeMutation(input: NativeReadInput): Promise<NativeMutationResult> {
    const result = await this.#execute(input, true);
    if (result.toolName !== 'write' && result.toolName !== 'edit') throw new Error('native_mutation_result_invalid');
    return result;
  }

  async #execute(input: NativeReadInput, allowMutations: boolean): Promise<NativeExecutionResult> {
    input.signal?.throwIfAborted();
    const tool = this.store.read((db) => db.prepare(`SELECT t.id AS toolCallId,t.bot_id AS botId,t.run_id AS runId,
        t.tool_name AS toolName,t.arguments,t.request_digest AS requestDigest,t.status AS toolStatus,
        t.current_execution_id AS currentExecutionId,r.permission_profile_id AS permissionProfileId,
        r.status AS runStatus,r.deadline_at AS runDeadline,r.cancellation_intent AS cancellationIntent,
        b.workspace_path AS workspacePath,b.lifecycle_status AS botStatus,b.current_permission_profile_id AS currentProfileId,
        p.version AS permissionProfileVersion,p.profile AS permissionProfile
      FROM tool_calls t JOIN runs r ON r.id=t.run_id AND r.bot_id=t.bot_id
      JOIN bots b ON b.id=t.bot_id JOIN permission_profiles p ON p.bot_id=b.id AND p.id=r.permission_profile_id
      WHERE t.id=?`).get(input.toolCallId) as Row | undefined);
    const pendingAuthorization = input.authorizeTool === true && tool?.toolStatus !== 'intent_committed';
    const acceptableStatuses = pendingAuthorization ? ['proposed', 'evaluating'] : ['intent_committed'];
    if (!tool || !['read','stat','list','glob','grep', ...(allowMutations ? ['write','edit'] : [])].includes(String(tool.toolName))
      || !acceptableStatuses.includes(String(tool.toolStatus))
      || tool.runStatus !== 'running' || tool.cancellationIntent !== null || tool.botStatus !== 'enabled'
      || tool.currentProfileId !== tool.permissionProfileId || typeof tool.workspacePath !== 'string'
      || typeof tool.permissionProfile !== 'string' || typeof tool.permissionProfileId !== 'string') {
      throw new Error('native_execution_not_authorized');
    }
    const botRoot = String(tool.workspacePath);
    if (!isSafeWorkspaceRoot(botRoot, this.dataDirectory)) throw new Error('workspace_boundary_denied');
    const workspaceDirectory = resolveBotWorkDirectory(botRoot);
    let args: unknown;
    let permissionProfile: unknown;
    try { args = JSON.parse(String(tool.arguments)) as unknown; permissionProfile = JSON.parse(tool.permissionProfile) as unknown; }
    catch { throw new Error('native_execution_snapshot_invalid'); }
    const isPattern = tool.toolName === 'glob' || tool.toolName === 'grep';
    const isMutation = tool.toolName === 'write' || tool.toolName === 'edit';
    if (!args || typeof args !== 'object' || Array.isArray(args)
      || (tool.toolName === 'read' ? !validReadArguments(args as Row)
        : tool.toolName === 'grep' ? !validGrepArguments(args as Row)
        : isPattern
        ? typeof (args as Row).pattern !== 'string' || Object.keys(args).some((key) => key !== 'pattern')
        : tool.toolName === 'edit'
          ? typeof (args as Row).path !== 'string' || typeof (args as Row).old !== 'string' || !(args as Row).old
            || typeof (args as Row).new !== 'string' || Buffer.byteLength((args as Row).new as string) > 65_536
            || Object.keys(args).some(key => !['path','old','new'].includes(key))
        : isMutation
          ? typeof (args as Row).path !== 'string' || typeof (args as Row).content !== 'string'
            || Object.keys(args).some((key) => key !== 'path' && key !== 'content')
            || Buffer.byteLength((args as Row).content as string, 'utf8') > 65_536
          : typeof (args as Row).path !== 'string' || Object.keys(args).some((key) => key !== 'path'))
      || !permissionProfile || typeof permissionProfile !== 'object' || Array.isArray(permissionProfile)) {
      throw new Error('native_execution_request_invalid');
    }
    const policy = permissionProfile as Row;
    const pathPolicy = filePathPolicy(String(tool.toolName), args as Row, workspaceDirectory);
    const verdict = decideToolPermission({ name: String(tool.toolName), args: args as Row, profile: policy, ...pathPolicy, interactive: true });
    const toolAllowed = verdict.decision === 'allow';
    // An approved request remains bound to this exact call and permission profile.
    const approved = !toolAllowed && this.store.read((db) => Boolean(db.prepare(
      `SELECT 1 FROM approvals WHERE tool_call_id=? AND run_id=? AND bot_id=?
       AND permission_profile_id=? AND request_digest=? AND status='consumed' AND decision='approved'
       AND resolved_target_path IS ?`
    ).get(input.toolCallId, String(tool.runId), String(tool.botId), String(tool.permissionProfileId), String(tool.requestDigest),
      pathPolicy.resolvedPath ?? null)));
    if (!toolAllowed && !(approved && verdict.decision === 'ask')) throw new Error('native_execution_permission_denied');
    let externalFile: { workspacePath: string; targetPath: string } | undefined;
    if (pathPolicy.outsideWorkspace) {
      if (process.platform !== 'linux' || !approved || !pathPolicy.resolvedPath || pathPolicy.protectedPath) throw new Error('external_path_denied');
      const targetPath = pathPolicy.resolvedPath;
      const dataRoot = realpathSync(this.dataDirectory);
      const dataRelative = relative(dataRoot, targetPath);
      if (!dataRelative || (!dataRelative.startsWith('..' + sep) && dataRelative !== '..' && !isAbsolute(dataRelative))) throw new Error('external_path_protected');
      if (dirname(targetPath) === '/') throw new Error('external_root_denied');
      externalFile = { workspacePath: workspaceDirectory, targetPath };
    }
    const runDeadline = Number(tool.runDeadline);
    if (!Number.isSafeInteger(runDeadline) || runDeadline <= Date.now()) throw new Error('native_execution_deadline_expired');

    const executionId = randomUUID();
    const requestId = randomUUID();
    const effectiveProfile = isMutation ? createMutationSandboxProfile() : createReadOnlySandboxProfile();
    const permissionDigest = sha256(canonicalJson({
      permissionProfileId: tool.permissionProfileId,
      permissionProfileVersion: tool.permissionProfileVersion,
      permissionProfile: policy,
    }));
    await this.#receiptSpool.reserveExecution(executionId);
    let lease: Awaited<ReturnType<WorkerPool['acquire']>>;
    try { lease = await this.workerPool.acquire(input.signal); }
    catch (error) {
      await this.#receiptSpool.releaseExecutionReservation(executionId);
      throw error;
    }
    let committed = false;
    let executionMayExist = false;
    let workerPrepared = false;
    let launchDispatched = false;
    let executionEnvelope: Omit<NativeMessage, 'type' | 'payload'> | undefined;
    try {
      const executionNow = Date.now();
      if (runDeadline <= executionNow) throw new Error('native_execution_deadline_expired');
      const latestStartAt = Math.min(executionNow + 10_000, runDeadline - 1);
      const executionDeadlineAt = Math.min(executionNow + 15_000, runDeadline);
      if (latestStartAt <= executionNow || executionDeadlineAt <= latestStartAt) {
        throw new Error('native_execution_deadline_expired');
      }
      const identity = lease.supervisorIdentity;
      input.signal?.throwIfAborted();
      const workerIdentity = lease.workerIdentity;
      const resourceGroupKey = randomUUID();
      const anchor = {
        deploymentId: identity.deploymentId, executionId, backend: identity.backend, hostBootId: identity.hostBootId,
        resourceGroupKey, workerIdentity, supervisorPid: identity.supervisorPid,
        supervisorStartTime: identity.supervisorStartTime, supervisorPublicKey: identity.supervisorPublicKey,
      };
      const anchorDigest = sha256(canonicalJson(anchor));
      const attemptOrdinal = this.store.read((db) => Number(db.prepare(`SELECT COALESCE(MAX(attempt_ordinal),0)+1 AS next
        FROM execution_instances WHERE tool_call_id=? AND purpose='tool_attempt'`).get(input.toolCallId)?.next ?? 1));
      await this.modelWrites.submitCommand('execution.prepare.register', {
        executionId, requestId, botId: String(tool.botId), toolCallId: input.toolCallId,
        workerIdentity, purpose: 'tool_attempt', attemptOrdinal,
        permissionProfileId: String(tool.permissionProfileId), effectiveProfile: effectiveProfile.profile as unknown as Record<string, unknown>,
        effectiveProfileDigest: effectiveProfile.effectiveProfileDigest, permissionDigest,
        sandboxProfileDigest: effectiveProfile.sandboxProfileDigest,
        anchor, latestStartAt, executionDeadlineAt, now: executionNow,
        ...(pendingAuthorization ? { authorize: true } : {}),
      });
      const envelope = {
        protocolVersion: 1 as const, requestId, executionId, workerIdentity,
        botId: String(tool.botId), runId: String(tool.runId), toolCallId: input.toolCallId,
        purpose: 'tool_attempt' as const, permissionProfileId: String(tool.permissionProfileId), permissionDigest,
        sandboxProfileDigest: effectiveProfile.sandboxProfileDigest,
      };
      executionEnvelope = envelope;
      executionMayExist = true;
      const prepared = await lease.request({
        ...envelope, type: 'execution.prepare', payload: {
          supervisorPublicKey: identity.supervisorPublicKey, resourceGroupKey,
          execution: {
            executionId, requestId, botId: String(tool.botId), runId: String(tool.runId), toolCallId: input.toolCallId,
            workerIdentity, purpose: 'tool_attempt', permissionProfileId: String(tool.permissionProfileId), resourceGroupKey,
            workspacePath: externalFile ? dirname(externalFile.targetPath) : workspaceDirectory,
            ...(externalFile ? { externalFile } : {}), requestDigest: String(tool.requestDigest), permissionDigest,
            ...(approved && pathPolicy.sensitive && pathPolicy.resolvedPath ? { approvedSensitivePath: pathPolicy.resolvedPath } : {}),
            sandboxProfileDigest: effectiveProfile.sandboxProfileDigest,
            effectiveProfileDigest: effectiveProfile.effectiveProfileDigest, anchorDigest, profile: effectiveProfile.profile,
          },
        },
      });
      if (prepared.type !== 'execution.prepared') {
        // Supervisor.prepare closes and verifies its unit before returning an explicit error.
        if (prepared.type === 'execution.error') executionMayExist = false;
        const code = typeof prepared.payload.code === 'string' ? prepared.payload.code : 'unknown';
        throw new Error(`native_execution_prepare_failed:${code}`);
      }
      workerPrepared = true;
      if (!Array.isArray(prepared.payload.evidence) || prepared.payload.evidence.length !== 1) {
        throw new Error('native_execution_prepare_evidence_invalid');
      }
      const preparedEvidence = prepared.payload.evidence[0] as import('../../supervisor/evidence.js').SignedSupervisorEvidence;
      const authorizeAck = await this.modelWrites.submitCommand('execution.prepare.authorize', {
        executionId,
        evidence: { evidenceType: preparedEvidence.evidenceType, payload: preparedEvidence.payload,
          signature: preparedEvidence.signature, now: preparedEvidence.createdAt },
        input: { requestId, workerIdentity, requestDigest: String(tool.requestDigest), permissionDigest,
          sandboxProfileDigest: effectiveProfile.sandboxProfileDigest },
      });
      input.signal?.throwIfAborted();
      const consumed = (authorizeAck.result as { authorization: import('./registry.js').LaunchAuthorization }).authorization;
      input.signal?.throwIfAborted();
      const launch: NativeMessage = {
        ...envelope, requestId: randomUUID(), type: 'execution.launch',
        payload: { tool: String(tool.toolName), arguments: args as Record<string, unknown>, authorization: consumed },
      };
      launchDispatched = true;
      const launched = await lease.request(launch);
      if (launched.type !== 'execution.launch_consumed' || !launched.payload.evidence
        || typeof launched.payload.evidence !== 'object' || !launched.payload.response
        || typeof launched.payload.response !== 'object') throw new Error('native_execution_launch_failed');
      const launchEvidence = launched.payload.evidence as import('../../supervisor/evidence.js').SignedSupervisorEvidence;
      let launchResponse = launched.payload.response as NativeMessage;
      await this.modelWrites.submitCommand('execution.start.commit', { executionId, evidence: { evidenceType: launchEvidence.evidenceType,
        payload: launchEvidence.payload, signature: launchEvidence.signature, now: launchEvidence.createdAt } });
      if (launchResponse.type === 'execution.mutation_planned') {
        if (input.signal?.aborted) {
          await lease.request({ ...envelope, requestId: randomUUID(), type: 'execution.stop', payload: {} });
          throw input.signal.reason ?? new Error('permission_revoked');
        }
        const mutation = await persistMutationPlanAndAcknowledge({
          launch,
          launchResponse: launched,
          writer: this.modelWrites,
          worker: { request: (message) => lease.request(message) },
        });
        launchResponse = mutation.applied;
      }
      const stopped = await lease.request({ ...envelope, requestId: randomUUID(), type: 'execution.stop', payload: {} });
      if (stopped.type !== 'execution.stop_evidence' || !Array.isArray(stopped.payload.evidence)) throw new Error('native_execution_stop_unverified');
      const closure = stopped.payload.evidence as import('../../supervisor/evidence.js').SignedSupervisorEvidence[];
      const successful = launchResponse.type === 'execution.result' || launchResponse.type === 'execution.mutation_applied';
      await this.modelWrites.submitCommand('execution.close.with_evidence', { executionId, evidence: closure.map((evidence) => ({
        evidenceType: evidence.evidenceType, payload: evidence.payload, signature: evidence.signature, now: evidence.createdAt,
      })), input: { outcome: successful ? 'succeeded' : 'failed',
        effectStatus: launchResponse.type === 'execution.mutation_applied' ? 'confirmed' : 'none' } });
      const evidenceIds = this.store.read((db) => (db.prepare(`SELECT id FROM execution_evidence
        WHERE execution_id=? AND source='supervisor' ORDER BY created_at,id`).all(executionId) as Array<{ id: string }>).map((row) => row.id));
      const acknowledged = await lease.request({ ...envelope, requestId: randomUUID(), type: 'execution.receipt_available', payload: { evidenceReferences: evidenceIds } });
      if (acknowledged.type !== 'execution.commit_ack' || !acknowledged.payload.receipt
        || typeof acknowledged.payload.receipt !== 'object') {
        const code = typeof acknowledged.payload.code === 'string' ? acknowledged.payload.code : 'unknown';
        throw new Error(`native_execution_receipt_missing:${acknowledged.type}:${code}`);
      }
      const receipt = acknowledged.payload.receipt as import('./receipts.js').SignedExecutionReceipt;
      await this.#receiptSpool.verifyPersisted(receipt);
      if (successful) {
        await this.#receiptSpool.importAndAdoptFromSpool(this.store, executionId, Date.now(), this.modelWrites);
        committed = true;
        await this.#receiptSpool.acknowledgeAdopted(this.store, executionId, Date.now(), this.modelWrites);
        const result = launchResponse.payload;
        if (tool.toolName === 'write' || tool.toolName === 'edit') {
          if (launchResponse.type === 'execution.result' && result.noOp === true
            && Object.keys(result).sort().join(',') === 'contentDigest,noOp,path'
            && result.path === (args as Row).path && typeof result.contentDigest === 'string'
            && /^[a-f0-9]{64}$/.test(result.contentDigest)
            && (tool.toolName === 'edit' || result.contentDigest === sha256((args as Row).content as string))) {
            return { executionId, toolName: tool.toolName, path: String(result.path),
              contentDigest: String(result.contentDigest), noOp: true };
          }
          if (launchResponse.type === 'execution.mutation_applied' && Object.keys(result).sort().join(',') === 'planDigest,receipt'
            && typeof result.planDigest === 'string' && /^[a-f0-9]{64}$/i.test(result.planDigest)
            && result.receipt && typeof result.receipt === 'object' && !Array.isArray(result.receipt)
            && (result.receipt as Row).tool === tool.toolName
            && typeof (result.receipt as Row).relativePath === 'string'
            && typeof (result.receipt as Row).afterContentDigest === 'string') {
            return { executionId, toolName: tool.toolName, path: String((args as Row).path),
              contentDigest: String((result.receipt as Row).afterContentDigest), noOp: false, planDigest: result.planDigest };
          }
          throw new Error('native_mutation_result_invalid');
        }
        if (tool.toolName === 'read') {
          if (typeof result.content !== 'string' || !Number.isSafeInteger(result.bytesRead)) throw new Error('native_read_result_invalid');
          return { executionId, toolName: 'read', content: result.content, bytesRead: Number(result.bytesRead) };
        }
        if (tool.toolName === 'glob' && Array.isArray(result.matches) && result.matches.length <= 128
          && Object.keys(result).sort().join(',') === 'matches') {
          const matches: string[] = [];
          let previous: string | undefined;
          for (const match of result.matches) {
            if (typeof match !== 'string' || match.length === 0 || match.startsWith('/') || match.includes('\0')
              || Buffer.byteLength(match, 'utf8') > 4096
              || match.split('/').some((part) => part === '' || part === '.' || part === '..')
              || (previous !== undefined && Buffer.compare(Buffer.from(previous), Buffer.from(match)) >= 0)) {
              throw new Error('native_glob_result_invalid');
            }
            previous = match;
            matches.push(match);
          }
          if (Buffer.byteLength(JSON.stringify({ matches }), 'utf8') > 65_536) throw new Error('native_glob_result_invalid');
          return { executionId, toolName: 'glob', matches };
        }
        if (tool.toolName === 'grep' && Array.isArray(result.matches) && result.matches.length <= 128
          && Object.keys(result).sort().join(',') === 'matches') {
          const matches: Array<{ path: string; line: number; text: string }> = [];
          let previousPath: string | undefined;
          let previousLine = 0;
          for (const match of result.matches) {
            if (!match || typeof match !== 'object' || Array.isArray(match)
              || Object.keys(match).sort().join(',') !== 'line,path,text'
              || typeof match.path !== 'string' || match.path.length === 0 || match.path.startsWith('/')
              || match.path.includes('\0') || Buffer.byteLength(match.path, 'utf8') > 4096
              || match.path.split('/').some((part: string) => part === '' || part === '.' || part === '..')
              || !Number.isSafeInteger(match.line) || Number(match.line) < 1
              || typeof match.text !== 'string' || match.text.includes('\0')
              || Buffer.byteLength(match.text, 'utf8') > 8192) {
              throw new Error('native_grep_result_invalid');
            }
            if (previousPath !== undefined) {
              const pathOrder = Buffer.compare(Buffer.from(previousPath), Buffer.from(match.path));
              if (pathOrder > 0 || (pathOrder === 0 && Number(match.line) <= previousLine)) {
                throw new Error('native_grep_result_invalid');
              }
            }
            previousPath = match.path;
            previousLine = Number(match.line);
            matches.push({ path: match.path, line: Number(match.line), text: match.text });
          }
          if (Buffer.byteLength(JSON.stringify({ matches }), 'utf8') > 65_536) throw new Error('native_grep_result_invalid');
          return { executionId, toolName: 'grep', matches };
        }
        if (tool.toolName === 'stat' && (result.kind === 'file' || result.kind === 'directory')
          && Number.isSafeInteger(result.bytes) && Number(result.bytes) >= 0) {
          return { executionId, toolName: 'stat', kind: result.kind, bytes: Number(result.bytes) };
        }
        if (tool.toolName === 'list' && Array.isArray(result.entries) && result.entries.length <= 128) {
          const entries: Array<{ name: string; kind: 'file' | 'directory'; bytes: number }> = [];
          let previousName: string | undefined;
          for (const entry of result.entries) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)
              || Object.keys(entry).sort().join(',') !== 'bytes,kind,name'
              || typeof entry.name !== 'string' || entry.name.length === 0 || entry.name.includes('/')
              || entry.name === '.' || entry.name === '..' || entry.name.includes('\0')
              || (entry.kind !== 'file' && entry.kind !== 'directory')
              || !Number.isSafeInteger(entry.bytes) || Number(entry.bytes) < 0
              || (previousName !== undefined && entry.name <= previousName)) {
              throw new Error('native_list_result_invalid');
            }
            previousName = entry.name;
            entries.push({ name: entry.name, kind: entry.kind, bytes: Number(entry.bytes) });
          }
          if (Buffer.byteLength(JSON.stringify({ entries }), 'utf8') > 65_536) throw new Error('native_list_result_invalid');
          return { executionId, toolName: 'list', entries };
        }
        throw new Error(tool.toolName === 'list' ? 'native_list_result_invalid'
          : tool.toolName === 'glob' ? 'native_glob_result_invalid'
            : tool.toolName === 'grep' ? 'native_grep_result_invalid' : 'native_stat_result_invalid');
      }
      // A closed read-only failure can be returned to the model after its signed
      // receipt is adopted. Uncertain effects remain on the recovery path.
      const readOnlyFailure = !isMutation;
      if (readOnlyFailure) {
        await this.#receiptSpool.importAndAdoptFromSpool(this.store, executionId, Date.now(), this.modelWrites);
      } else {
        await this.#receiptSpool.importFromSpool(this.store, executionId, Date.now(), this.modelWrites);
      }
      committed = true;
      if (readOnlyFailure) await this.#receiptSpool.acknowledgeAdopted(this.store, executionId, Date.now(), this.modelWrites);
      const failureCode = launchResponse.type === 'execution.error' && typeof launchResponse.payload.code === 'string'
        && /^[a-z0-9_]+$/.test(launchResponse.payload.code) ? launchResponse.payload.code : 'unknown';
      throw new Error(`native_file_tool_failed:${failureCode}`);
    } catch (error) {
      if (workerPrepared && !launchDispatched && executionEnvelope) {
        try {
          const authorizationStatus = String(this.store.read((db) => db.prepare(
            'SELECT launch_status FROM execution_instances WHERE id=?',
          ).get(executionId)?.launch_status ?? 'unknown'));
          if (['pending', 'issued', 'consumed'].includes(authorizationStatus)) {
            await this.modelWrites.submitCommand('execution.launch.revoke', { executionId });
          }
          const closed = await lease.request({ ...executionEnvelope, requestId: randomUUID(),
            type: 'execution.stop', payload: {} });
          if (closed.type !== 'execution.stop_evidence' || !Array.isArray(closed.payload.evidence)) {
            throw new Error('prelaunch_close_unverified');
          }
          for (const evidence of closed.payload.evidence as import('../../supervisor/evidence.js').SignedSupervisorEvidence[]) {
            await this.modelWrites.submitCommand('execution.evidence.record', { executionId, evidence: { evidenceType: evidence.evidenceType,
              payload: evidence.payload, signature: evidence.signature, now: evidence.createdAt } });
          }
          await this.modelWrites.submitCommand('execution.close', { executionId, input: { outcome: 'not_started', effectStatus: 'none' } });
          const evidenceIds = this.store.read((db) => (db.prepare(`SELECT id FROM execution_evidence
            WHERE execution_id=? AND source='supervisor' ORDER BY created_at,id`).all(executionId) as Array<{ id: string }>).map((row) => row.id));
          const acknowledgement = await lease.request({ ...executionEnvelope, requestId: randomUUID(),
            type: 'execution.receipt_available', payload: { evidenceReferences: evidenceIds } });
          if (acknowledgement.type !== 'execution.commit_ack' || !acknowledgement.payload.receipt
            || typeof acknowledgement.payload.receipt !== 'object') throw new Error('prelaunch_receipt_missing');
          await this.#receiptSpool.verifyPersisted(acknowledgement.payload.receipt as import('./receipts.js').SignedExecutionReceipt);
          await this.#receiptSpool.importFromSpool(this.store, executionId, Date.now(), this.modelWrites);
          committed = true;
        } catch {
          // Keep the Worker reserved when any compensation fact or Receipt remains uncertain.
        }
      }
      throw error;
    } finally {
      if (committed || !executionMayExist) {
        await this.#receiptSpool.releaseExecutionReservation(executionId);
        // A lost or still-busy Worker must not replace the execution outcome in flight.
        try { lease.release(); } catch { /* the Worker stays retired or reserved for recovery */ }
      }
      // An uncertain or unreceipted execution keeps its Worker unavailable for recovery.
    }
  }
}

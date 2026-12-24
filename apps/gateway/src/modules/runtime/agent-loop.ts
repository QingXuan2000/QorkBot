import { RunEvents, type RunStreamEvent } from './run-events.js';
import { RuntimeTelemetry } from './runtime-telemetry.js';
import type { Logger } from 'pino';
import { z } from 'zod';
import { ContextLimitError } from '../model/context-builder.js';
import { StorageWriterProcessError } from '../store/storage-writer-process-client.js';
import { performance } from 'node:perf_hooks';
import type { GatewayStore } from '../store/sqlite-store.js';
import type { BotRuntime, ClaimResult } from './bot-runtime.js';
import type { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import { RecoveryGate } from '../recovery/recovery-gate.js';
import type { ModelInvocationService } from '../model/model-invocation.js';
import { parseRunInputSnapshot } from '../model/model-invocation-storage.js';
import type { MockTools } from '../execution/mock-tools.js';
import type { NativeReadExecutor } from '../execution/native-read-executor.js';
import type { NativeMutationExecutor } from '../execution/native-mutation-executor.js';
import type { GatewayConfig } from '../../config.js';
import { isToolCapabilityAvailable, nativeToolDescriptor } from '../execution/capabilities.js';
import { toolArgumentFeedback } from '../plugins/tool-argument-feedback.js';
import type { PluginToolRegistry } from '../plugins/tool-registry.js';
import { decideToolPermission } from '../execution/tool-permission-engine.js';
import { filePathPolicy } from '../execution/path-policy.js';
import { resolveBotWorkDirectory } from '../workspace/bot-workspace.js';
import { canonicalToolName } from '../model/permitted-tools.js';
import { delegationTools } from '../model/delegation-permissions.js';
import { validReadArguments, validGrepArguments } from '../execution/file-tool-arguments.js';

type Row = Record<string, unknown>;
type Status = 'completed' | 'failed' | 'aborted' | 'awaiting_approval' | 'manual_review' | 'recovering' | 'capacity_blocked';
export interface AgentLoopResult { runId: string; status: Status; finalContent?: string }

export class AgentLoop {
  readonly #controllers = new Map<string, AbortController>();
  get capacityBlockedRunCount(): number { return this.#capacityBlockedRunIds.size; }
  readonly #capacityBlockedRunIds = new Set<string>();
  readonly #queueDrains = new Map<string, Promise<void>>();
  // Runs whose loop is starting or active. Populated synchronously so a sweep can
  // never race the asynchronous storage reservation at the head of #start.
  readonly #startingRuns = new Set<string>();
  readonly #queueDrainRequested = new Set<string>();
  readonly #runFinishes = new Map<string, Promise<void>>();
  readonly #cancellationWrites = new Map<string, Promise<void>>();
  readonly #approvalTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #events = new RunEvents();
  readonly telemetry: RuntimeTelemetry;
  #stopping = false;
  constructor(
    private readonly store: GatewayStore,
    _runtime: BotRuntime,
    private readonly model: ModelInvocationService,
    private readonly tools: MockTools,
    private readonly storageWrites: StorageWriteCommandQueue,
    private readonly now: () => number = Date.now,
    private readonly maxModelCalls = 32,
    private readonly maxToolCalls = 64,
    private readonly maxDenied = 3,
    private readonly approvalTimeoutMs = 60_000,
    private readonly recoveryGate = new RecoveryGate(store, now),
    private readonly nativeReadExecutor?: NativeReadExecutor,
    private readonly toolMode: GatewayConfig['tools']['mode'] = 'mock',
    private readonly nativeMutationExecutor?: NativeMutationExecutor,
    private readonly pluginTools?: PluginToolRegistry,
    private readonly logger?: Logger,
  ) {
    this.telemetry = new RuntimeTelemetry(logger);
    if (!Number.isSafeInteger(approvalTimeoutMs) || approvalTimeoutMs < 1) throw new RangeError('Approval deadline must be a positive integer.');
  }

  async cancel(runId: string, reason = 'requested'): Promise<void> {
    await this.#requestCancellation(runId, reason);
    this.#clearApprovalTimer(runId);
    const controller = this.#controllers.get(runId);
    if (controller) controller.abort(reason);
    else if (this.#state(runId)?.status === 'cancelling') {
      await this.#cancelPending(runId);
      await this.#settleAbortedAfterRecovery(runId);
    }
  }

  subscribeRunEvents(runId: string, listener: (event: RunStreamEvent) => void) {
    return this.#events.subscribe(runId, listener);
  }
  runTextSnapshot(runId: string) { return this.#events.snapshot(runId); }
  subscribeTextDeltas(runId: string, listener: (text: string) => void) {
    return this.subscribeRunEvents(runId, event => { if (event.type === 'text') listener(event.text); });
  }

  async run(runId: string, signal?: AbortSignal): Promise<AgentLoopResult> {
    return this.#run(runId, signal, false);
  }

  async #run(runId: string, signal: AbortSignal | undefined, storageReservationChecked: boolean): Promise<AgentLoopResult> {
    if (this.#stopping) return { runId, status: 'failed' };
    if (this.#startingRuns.has(runId)) throw new Error('Run already has an active Agent Loop.');
    this.#startingRuns.add(runId);
    try {
      return await this.#start(runId, signal, storageReservationChecked);
    } finally {
      this.#startingRuns.delete(runId);
    }
  }

  async #start(runId: string, signal: AbortSignal | undefined, storageReservationChecked: boolean): Promise<AgentLoopResult> {
    const initialState = this.#state(runId);
    if (!initialState) return { runId, status: 'failed' };
    const reserved = storageReservationChecked || await this.#reserveStorageForRun(runId);
    // Shutdown may begin while the reservation is being committed.
    if (this.#stopping) return { runId, status: 'failed' };
    if (!reserved) {
      this.#capacityBlockedRunIds.add(runId);
      return { runId, status: 'capacity_blocked' };
    }
    this.#capacityBlockedRunIds.delete(runId);
    if (this.#controllers.has(runId)) throw new Error('Run already has an active Agent Loop.');
    const controller = new AbortController();
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    this.#runFinishes.set(runId, finished);
    this.#controllers.set(runId, controller);
    this.#clearApprovalTimer(runId);
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    // The deadline is immutable after Admission; reuse the initial Run snapshot instead of
    // synchronously querying SQLite again during every model request.
    const deadline = Number(initialState.deadline_at);
    const wallBase = Date.now();
    const monotonicBase = performance.now();
    const finishTelemetry = this.telemetry.start('run', { runId });
    this.#events.publish(runId, { type: 'status', status: String(initialState.status) });
    const monitor = setInterval(() => {
      const expectedWall = wallBase + (performance.now() - monotonicBase);
      if (!Number.isFinite(deadline) || Math.abs(Date.now() - expectedWall) > 2_000) void this.cancel(runId, 'system_clock_untrusted').catch(() => {});
      else if (Date.now() >= deadline) void this.cancel(runId, 'run_deadline_exceeded').catch(() => {});
    }, 250);
    monitor.unref();
    try {
      if (!Number.isFinite(deadline)) await this.cancel(runId, 'run_deadline_missing');
      else if (wallBase >= deadline) await this.cancel(runId, 'run_deadline_exceeded');
      return await this.#drive(runId, controller.signal);
    } catch (error) {
      const run = this.#state(runId);
      if (controller.signal.aborted || run?.status === 'cancelling' || run?.cancellation_intent) {
        if (run && run.status !== 'cancelling') await this.#requestCancellation(runId, 'agent_loop_cancelled');
        await this.#cancelPending(runId);
        if (this.#state(runId)?.status === 'cancelling' && !await this.#settleAbortedAfterRecovery(runId)) {
          return { runId, status: 'manual_review' };
        }
        return { runId, status: this.#state(runId)?.status === 'manual_review' ? 'manual_review' : 'aborted' };
      }
      if (run?.status === 'running') {
          const unresolvedExecution = this.store.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM tool_calls WHERE run_id=? AND (current_execution_id IS NOT NULL OR (status='executing' AND (tool_name IN ('read','stat','list','glob','grep','bash','shell') OR tool_name GLOB 'terminal.*' OR tool_name GLOB 'bash.*' OR tool_name GLOB 'mcp.*')))").get(runId)?.count ?? 0)) > 0;
        if (unresolvedExecution) {
          await this.recoveryGate.beginRecovery(runId);
          const decision = await this.recoveryGate.reconcile(runId);
          if (decision.kind === 'manual_review') return { runId, status: 'manual_review' };
        }
        const failureCode = isContextLimitExceeded(error) ? 'context_limit_exceeded'
          : error instanceof StorageWriterProcessError && error.remoteErrorCode === 'model_budget_exceeded' ? 'model_budget_exceeded' : undefined;
        await this.#settleRun({ runId, target: 'failed', ...(failureCode ? { failureCode } : {}) });
      }
      return { runId, status: 'failed' };
    } finally {
      clearInterval(monitor);
      signal?.removeEventListener('abort', abort);
      this.#controllers.delete(runId);
      this.#runFinishes.delete(runId);
      finish();
      // Telemetry must never prevent ownership cleanup if storage is unavailable.
      let status: unknown;
      try { status = this.#state(runId)?.status; } catch { /* State unavailable. */ }
      if (typeof status === 'string') this.#events.publish(runId, { type: 'status', status });
      this.#events.clear(runId);
      finishTelemetry(['failed', 'manual_review', 'aborted'].includes(String(status)));
    }
  }

  async recoverOwnedRuns(): Promise<AgentLoopResult[]> {
    const runs = this.store.read((db) => db.prepare("SELECT id,status FROM runs WHERE status IN ('running','awaiting_approval','cancelling','recovering') ORDER BY created_at,id").all()) as Row[];
    const out: AgentLoopResult[] = [];
    for (const row of runs) out.push(await this.#recoverOwnedRun(String(row.id), String(row.status)));
    return out;
  }

  /** Re-enters an owned Run whose in-process loop disappeared while nobody was driving it,
   * for example after a settlement write failed. Without this sweep such a Run keeps Bot
   * Ownership forever and every queued Run for that Bot stalls until a restart. */
  async sweepOwnedRuns(): Promise<AgentLoopResult[]> {
    if (this.#stopping) return [];
    const runs = this.store.read((db) => db.prepare(`SELECT r.id AS runId,r.bot_id AS botId,r.status FROM runs r
      JOIN bots b ON b.id=r.bot_id AND b.active_run_id=r.id
      WHERE r.status IN ('running','recovering','cancelling') ORDER BY r.created_at,r.id`).all()) as Row[];
    const out: AgentLoopResult[] = [];
    for (const row of runs) {
      const id = String(row.runId);
      if (this.#startingRuns.has(id) || this.#controllers.has(id) || this.#queueDrains.has(String(row.botId))) continue;
      try {
        out.push(await this.#recoverOwnedRun(id, String(row.status)));
      } catch (error) {
        this.logger?.error({ event: 'gateway.run.sweep_failed', runId: id, err: error }, 'Owned Run sweep failed');
      }
    }
    return out;
  }

  async #recoverOwnedRun(id: string, status: string): Promise<AgentLoopResult> {
    if (status === 'running') await this.recoveryGate.beginRecovery(id);
    const decision = await this.recoveryGate.reconcile(id);
    if (decision.kind === 'safe_failure') {
      await this.#settleRun({ runId: id, target: 'failed' });
      return { runId: id, status: 'failed' };
    }
    if (decision.kind === 'manual_review') return { runId: id, status: 'manual_review' };
    if (decision.kind === 'safe_abort' && this.#state(id)?.status !== 'cancelling') {
      await this.#requestCancellation(id, 'recovery_gate_cancellation');
    }
    return this.run(id);
  }

  /** Re-enters a reviewed Run only when the Recovery Gate proves the durable facts safe. */
  async reconcileRecoveryReview(reviewId: string, reason: string): Promise<AgentLoopResult> {
    const decision = await this.recoveryGate.reconcileReview(reviewId, reason);
    if (decision.kind !== 'resume') return { runId: decision.runId, status: 'manual_review' };
    return this.run(decision.runId);
  }

  async retryCapacityBlockedRuns(): Promise<AgentLoopResult[]> {
    if (this.#stopping) return [];
    const out: AgentLoopResult[] = [];
    for (const id of [...this.#capacityBlockedRunIds]) {
      if (this.#controllers.has(id)) continue;
      if (!this.#state(id)) {
        this.#capacityBlockedRunIds.delete(id);
        continue;
      }
      if (!await this.#reserveStorageForRun(id)) continue;
      const decision = await this.recoveryGate.reconcile(id);
      if (decision.kind === 'safe_failure') {
        await this.#settleRun({ runId: id, target: 'failed' });
        this.#capacityBlockedRunIds.delete(id);
        out.push({ runId: id, status: 'failed' });
        continue;
      }
      if (decision.kind === 'manual_review') {
        this.#capacityBlockedRunIds.delete(id);
        out.push({ runId: id, status: 'manual_review' });
        continue;
      }
      if (decision.kind === 'safe_abort' && this.#state(id)?.status !== 'cancelling') {
        await this.#requestCancellation(id, 'recovery_gate_cancellation');
      }
      out.push(await this.run(id));
    }
    return out;
  }

  enqueueBot(botId: string): Promise<void> {
    const existing = this.#queueDrains.get(botId);
    if (existing) {
      this.#queueDrainRequested.add(botId);
      return existing;
    }
    // Let Admission handlers write their response before Claim and model preparation do synchronous Store work.
    let resolveTask!: () => void;
    let rejectTask!: (error: unknown) => void;
    const task = new Promise<void>((resolve, reject) => {
      resolveTask = resolve;
      rejectTask = reject;
    });
    this.#queueDrains.set(botId, task);
    setImmediate(() => {
      void (async () => {
        try {
          do {
            this.#queueDrainRequested.delete(botId);
            await this.#drainBotQueue(botId);
          } while (this.#queueDrainRequested.has(botId) && !this.#stopping);
          if (this.#queueDrains.get(botId) === task) {
            this.#queueDrains.delete(botId);
            this.#queueDrainRequested.delete(botId);
          }
          resolveTask();
        } catch (error) {
          if (this.#queueDrains.get(botId) === task) {
            this.#queueDrains.delete(botId);
            this.#queueDrainRequested.delete(botId);
          }
          rejectTask(error);
        }
      })();
    });
    return task;
  }

  async dispatchQueuedRuns(): Promise<void> {
    if (this.#stopping) return;
    const botIds = this.store.read((db) => db.prepare("SELECT bot_id AS botId FROM runs WHERE status='queued' GROUP BY bot_id ORDER BY MIN(created_at),bot_id").all()) as Row[];
    for (const row of botIds) {
      const botId = String(row.botId);
      if (this.#queueDrains.has(botId)) continue;
      // Dispatch is complete once drains are scheduled; their lifetimes may
      // include model calls and approval waits. Shutdown still joins drains.
      void this.enqueueBot(botId).catch((error: unknown) => {
        this.logger?.error({ event: 'gateway.run.queue_drain_failed', botId, err: error }, 'Bot queue drain failed');
      });
    }
  }

  async shutdown(reason = 'gateway_shutdown'): Promise<void> {
    this.#stopping = true;
    for (const timer of this.#approvalTimers.values()) clearTimeout(timer);
    this.#approvalTimers.clear();
    for (const runId of this.#controllers.keys()) void this.cancel(runId, reason).catch(() => {});
    await Promise.allSettled([...this.#runFinishes.values()]);
    await Promise.allSettled([...this.#queueDrains.values()]);
  }

  async #drainBotQueue(botId: string): Promise<void> {
    while (!this.#stopping) {
      const claimed = await this.#claimNext(botId);
      if (!claimed) return;
      // Claim committed the storage reservation in the same Writer transaction.
      // Rechecking immediately would add another serialized IPC write with no new fact.
      await this.#run(claimed.runId, undefined, true);
    }
  }

  async #drive(runId: string, signal: AbortSignal): Promise<AgentLoopResult> {
    while (true) {
      signal.throwIfAborted();
      const run = this.#state(runId);
      if (!run) throw new Error('Run not found.');
      if (run.status === 'awaiting_approval') {
        const checkpoint = run.checkpoint as Row;
        const approvalDeadline = Number(checkpoint.approvalDeadlineAt);
        if (!Number.isFinite(approvalDeadline) || this.now() < approvalDeadline) {
          if (Number.isFinite(approvalDeadline)) this.#scheduleApprovalTimeout(runId, approvalDeadline);
          return { runId, status: 'awaiting_approval' };
        }
        await this.#expireApproval(runId);
        continue;
      }
      if (run.status === 'cancelling' || run.cancellation_intent) {
        await this.#cancelPending(runId);
        await this.#settleRun({ runId, target: 'aborted' });
        return { runId, status: 'aborted' };
      }
      if (run.status !== 'running') return {
        runId,
        status: run.status === 'completed' ? 'completed'
          : run.status === 'aborted' ? 'aborted'
            : run.status === 'manual_review' ? 'manual_review'
              : run.status === 'recovering' ? 'recovering' : 'failed',
      };

      const heartbeat = run.trigger_type === 'heartbeat';
      const maxModelCalls = heartbeat ? Math.min(this.maxModelCalls, 8) : this.maxModelCalls;
      const maxToolCalls = heartbeat ? Math.min(this.maxToolCalls, 16) : this.maxToolCalls;

      if ((run.checkpoint as Row | null)?.phase === 'model_response_committed') {
        const answer = this.#lastAnswer(runId);
        if (answer?.trim()) {
          await this.#settleRun({ runId, target: 'completed', finalContent: answer });
          return { runId, status: 'completed', finalContent: answer };
        }
        await this.#settleRun({ runId, target: 'failed' });
        return { runId, status: 'failed' };
      }

      const call = this.#nextTool(runId);
      if (call) {
        if (this.#processedToolCallCount(runId) >= maxToolCalls) {
          await this.#markUnstarted(runId, 'max_tool_calls_per_run');
          await this.#settleRun({ runId, target: 'failed' });
          return { runId, status: 'failed' };
        }
        const finishTool = this.telemetry.start('tool', { runId, toolCallId: String(call.id), invocationId: String(call.invocation_id ?? '') });
        let result: 'continue' | 'awaiting_approval' | 'failed';
        try {
          result = await this.#processTool(runId, call, signal);
          finishTool(result === 'failed');
        } catch (error) { finishTool(true); throw error; }
        this.#events.publish(runId, { type: 'tool', toolCallId: String(call.id) });
        if (result === 'awaiting_approval') return { runId, status: result };
        if (result === 'failed') {
          await this.#markUnstarted(runId, 'tool_limit_or_protocol_failure');
          await this.#settleRun({ runId, target: 'failed' });
          return { runId, status: 'failed' };
        }
        continue;
      }
      if (Number(run.model_call_count) >= maxModelCalls) {
        await this.#settleRun({ runId, target: 'failed' });
        return { runId, status: 'failed' };
      }
      const finishInvocation = this.telemetry.start('invocation', { runId });
      const response = await this.model.invoke(runId, signal, (text) => {
        this.#events.publish(runId, { type: 'text', text });
      }).then(result => {
        finishInvocation(false, { invocationId: result.invocationId });
        return result;
      }, error => { finishInvocation(true); throw error; });
      if (response.toolCallIds.length) {
        this.#events.publish(runId, { type: 'segment', invocationId: response.invocationId });
        continue;
      }
      if (response.text.trim()) {
        if (response.settled !== true) await this.#settleRun({ runId, target: 'completed', finalContent: response.text });
        return { runId, status: 'completed', finalContent: response.text };
      }
      await this.#settleRun({ runId, target: 'failed' });
      return { runId, status: 'failed' };
    }
  }

  async #processTool(runId: string, call: Row, signal: AbortSignal): Promise<'continue' | 'awaiting_approval' | 'failed'> {
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const current = () => this.store.read(db => db.prepare(`SELECT b.current_permission_profile_id AS id,p.profile,
      b.workspace_path AS workspace,b.lifecycle_status AS status FROM runs r JOIN bots b ON b.id=r.bot_id
      JOIN permission_profiles p ON p.id=b.current_permission_profile_id AND p.bot_id=b.id WHERE r.id=?`).get(runId)) as Row | undefined;
    const initial = current()?.id;
    const check = () => {
      try {
        const row = current();
        if (!row || row.status !== 'enabled') { controller.abort(new Error('permission_revoked')); return; }
        if (row.id === initial) return;
        const name = String(call.tool_name), args = JSON.parse(String(call.arguments)) as Row;
        const verdict = decideToolPermission({ name, args, profile: JSON.parse(String(row.profile)) as Row,
          ...filePathPolicy(name, args, resolveBotWorkDirectory(String(row.workspace))),
          plugin: this.pluginTools?.get(name), interactive: true });
        if (verdict.decision !== 'allow') controller.abort(new Error('permission_revoked'));
      } catch { controller.abort(new Error('permission_check_failed')); }
    };
    const timer = setInterval(check, 250);
    timer.unref();
    try { return await this.#processToolWithPermission(runId, call, controller.signal); }
    finally { clearInterval(timer); signal.removeEventListener('abort', abort); }
  }

  async #processToolWithPermission(runId: string, call: Row, signal: AbortSignal): Promise<'continue' | 'awaiting_approval' | 'failed'> {
    signal.throwIfAborted();
    const id = String(call.id);
    const name = String(call.tool_name);
    const args = JSON.parse(String(call.arguments)) as Row;
    const snapshot = parseRunInputSnapshot(String(call.input_snapshot)) as unknown as Row;
    const profile = (snapshot.permissionProfile ?? {}) as Row;
    const botRoot = this.store.read(db => db.prepare('SELECT b.workspace_path FROM bots b JOIN runs r ON r.bot_id=b.id WHERE r.id=?').get(runId)?.workspace_path);
    const workspacePath = typeof botRoot === 'string' && botRoot ? resolveBotWorkDirectory(botRoot) : '';
    const pathPolicy = filePathPolicy(name, args, workspacePath);
    const originalDecision = decideToolPermission({
      name, args, profile, ...pathPolicy, plugin: this.pluginTools?.get(name),
      interactive: this.#state(runId)?.trigger_type === 'interactive',
    });
    const currentProfile = this.store.read(db => db.prepare(`SELECT p.profile FROM runs r
      JOIN bots b ON b.id=r.bot_id AND b.active_run_id=r.id AND b.lifecycle_status='enabled'
      JOIN permission_profiles p ON p.id=b.current_permission_profile_id AND p.bot_id=b.id
      WHERE r.id=? AND r.status='running'`).get(runId)?.profile);
    const currentDecision = typeof currentProfile === 'string' ? decideToolPermission({
      name, args, profile: JSON.parse(currentProfile) as Row, ...pathPolicy, plugin: this.pluginTools?.get(name),
      interactive: this.#state(runId)?.trigger_type === 'interactive',
    }) : { decision: 'deny' as const, rule: 'run_ownership_revoked', onceOnly: true };
    const delegation = this.store.read(db => db.prepare(`SELECT i.delegation_call_id AS parentId,p.arguments FROM tool_calls t
      JOIN model_invocations i ON i.id=t.invocation_id LEFT JOIN tool_calls p ON p.id=i.delegation_call_id
      WHERE t.id=? AND t.run_id=?`).get(id, runId)) as Row | undefined;
    const childAllowed = !delegation?.parentId || (typeof delegation.arguments === 'string'
      && delegationTools(JSON.parse(delegation.arguments)).has(canonicalToolName(name)));
    const policyDecision = !childAllowed ? { decision: 'deny' as const, rule: 'delegation_tool_limit', onceOnly: true }
      : originalDecision.decision === 'deny' ? originalDecision
      : currentDecision.decision === 'deny' || currentDecision.decision === 'ask' ? currentDecision : originalDecision;
    // A question is permitted by policy; the run must still wait for the user's answer.
    const decision = name === 'ask_user' && policyDecision.decision === 'allow'
      ? { decision: this.#state(runId)?.trigger_type === 'interactive' ? 'ask' as const : 'deny' as const,
        rule: 'user_question', onceOnly: true } : policyDecision;

    let state = String(call.status);
    if (state === 'proposed') {
      await this.#submitRuntimeFlag('runtime.tool.evaluate', { runId, toolCallId: id, now: this.now(), verdict: decision }, 'evaluated');
      state = 'evaluating';
    }
    let authorizationDeferred = false;
    if (state === 'proposed' || state === 'evaluating') {
      const pluginTool = this.pluginTools?.get(name);
      const available = pluginTool !== undefined || (isToolCapabilityAvailable(name, this.toolMode)
        && (!['read','stat','list','glob','grep'].includes(name) || this.nativeReadExecutor !== undefined)
        && (!['write','edit'].includes(name) || this.nativeMutationExecutor !== undefined));
      const validArguments = pluginTool ? pluginTool.validate(args) : name === 'read' ? validReadArguments(args)
        : name === 'grep' ? validGrepArguments(args) : name === 'glob'
        ? typeof args.pattern === 'string' && Object.keys(args).every((key) => key === 'pattern')
        : name === 'edit'
          ? typeof args.path === 'string' && typeof args.old === 'string' && args.old.length > 0
            && typeof args.new === 'string' && Buffer.byteLength(args.new) <= 65_536
            && Object.keys(args).every(key => ['path','old','new'].includes(key))
        : name === 'write'
          ? typeof args.path === 'string' && typeof args.content === 'string'
            && Buffer.byteLength(args.content, 'utf8') <= 65_536
            && Object.keys(args).every((key) => key === 'path' || key === 'content')
          : ['read','stat','list'].includes(name)
            ? typeof args.path === 'string' && Object.keys(args).every((key) => key === 'path')
            : name === 'mock.echo' && typeof args.input === 'string' && Object.keys(args).every((key) => key === 'input');
      if (!available || !validArguments) {
        await this.#submitRuntimeFlag('runtime.tool.evaluate', { runId, toolCallId: id, now: this.now() }, 'evaluated');
        const descriptor = pluginTool?.descriptor ?? nativeToolDescriptor(name);
        const schema = descriptor?.parameters;
        await this.#result(runId, id, 'failed', {
          ok: false, tool: name, error: !available ? 'tool_unavailable' : 'invalid_arguments',
          ...(available && schema ? {
            issues: toolArgumentFeedback(args, schema),
            ...(JSON.stringify(schema).length <= 8192 ? { parameterSchema: schema } : {}),
            guidance: 'Correct the arguments using the tool schema before trying again.',
          } : { guidance: 'Choose a tool available in the current tool list.' }),
        }, 'tool.protocol_failed');
        return 'continue';
      }
      if (decision.decision === 'deny') {
        await this.#submitRuntimeFlag('runtime.tool.evaluate', { runId, toolCallId: id, now: this.now() }, 'evaluated');
        const denied = Number(this.store.read((db) => db.prepare("SELECT COUNT(*) AS n FROM tool_calls WHERE run_id=? AND status='denied'").get(runId)?.n));
        await this.#result(runId, id, 'denied', { ok: false, error: 'Tool denied by Run Permission Profile.', rule: decision.rule }, 'tool.denied');
        return denied + 1 >= this.maxDenied ? 'failed' : 'continue';
      }
      if (decision.decision === 'ask') {
        if (!decision.onceOnly) {
          const reused = await this.storageWrites.submitCommand('runtime.approval.reuse', {
            runId, toolCallId: id, now: this.now(),
          }, { priority: 'critical' });
          if ((reused.result as Row)?.reused === true) { state = 'intent_committed'; }
        }
        if (state === 'intent_committed') {
          // Continue through the same executor as a single-use approval.
        } else {
        await this.#submitRuntimeFlag('runtime.tool.evaluate', { runId, toolCallId: id, now: this.now() }, 'evaluated');
        const now = this.now();
        const approvalResult = await this.storageWrites.submitCommand('runtime.approval.create', {
          runId, toolCallId: id, requestDigest: String(call.requestDigest), toolName: name,
          now, deadlineAt: now + this.approvalTimeoutMs,
        }, { priority: 'critical' });
        const deadlineAt = z.strictObject({ approvalDeadlineAt: z.number().int().nonnegative() }).parse(approvalResult.result).approvalDeadlineAt;
        if (Number.isFinite(deadlineAt)) this.#scheduleApprovalTimeout(runId, deadlineAt);
        return 'awaiting_approval';
        }
      }
      if (state !== 'intent_committed') {
      const mergedAuthorization = (['read', 'stat', 'list', 'glob', 'grep'].includes(name)
        ? this.nativeReadExecutor?.supportsAuthorizationMerge
        : ['write', 'edit'].includes(name) ? this.nativeMutationExecutor?.supportsAuthorizationMerge : false) === true;
      if (mergedAuthorization) {
        // The native executor commits tool authorization, intent, and the
        // Execution Anchor in one transaction before preparing the Sandbox.
        authorizationDeferred = true;
      } else {
        const authorized = await this.storageWrites.submitCommand('runtime.tool.authorize', {
          runId, toolCallId: id, now: this.now(), evaluate: true, commitIntent: true,
        }, { priority: 'critical' });
        if (!authorized.result || typeof authorized.result !== 'object'
          || (authorized.result as Row).authorized !== true || (authorized.result as Row).intentCommitted !== true) {
          throw new Error('runtime_command_ack_invalid:runtime.tool.authorize');
        }
        state = 'intent_committed';
      }
      }
    } else {
      state = String(this.store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE id=?').get(id)?.status));
    }
    if (state === 'intent_committed' && decision.decision !== 'allow') {
      const approved = this.store.read(db => Boolean(db.prepare(`SELECT 1 FROM approvals WHERE tool_call_id=?
        AND run_id=? AND request_digest=? AND status='consumed' AND decision='approved'`).get(id,runId,String(call.requestDigest))));
      if (decision.decision === 'deny' || !approved) {
        await this.#result(runId,id,'denied',{ ok: false, error: 'permission_revoked', rule: decision.rule },'tool.denied');
        return 'continue';
      }
    }
    if (!isToolCapabilityAvailable(name, this.toolMode) && !this.pluginTools?.get(name)) {
      throw new Error('tool_no_longer_available');
    }
    if (state === 'authorized') { await this.#transition(runId, id, 'authorized', 'intent_committed'); state = 'intent_committed'; }
    if (name === 'write' || name === 'edit') {
      if (state === 'intent_committed' || authorizationDeferred) {
        signal.throwIfAborted();
        if (!this.nativeMutationExecutor) throw new Error('native_mutation_executor_unavailable');
        await this.nativeMutationExecutor.execute({ toolCallId: id, signal, ...(authorizationDeferred ? { authorizeTool: true } : {}) });
        return 'continue';
      }
      if (state === 'executing') throw new Error('native_mutation_execution_state_unresolved');
    }
    if (name === 'read' || name === 'stat' || name === 'list' || name === 'glob' || name === 'grep') {
      if (state === 'intent_committed' || authorizationDeferred) {
        signal.throwIfAborted();
        if (!this.nativeReadExecutor) throw new Error('native_file_tool_executor_unavailable');
        try {
          await this.nativeReadExecutor.execute({ toolCallId: id, signal, ...(authorizationDeferred ? { authorizeTool: true } : {}) });
        } catch (error) {
          // Only continue after the writer has adopted a closed, effect-free receipt.
          const closedFailure = this.store.read((db) => Boolean(db.prepare(
            "SELECT 1 FROM tool_calls t JOIN execution_receipts r ON r.execution_id=t.selected_execution_id WHERE t.id=? AND t.status='failed' AND t.current_execution_id IS NULL AND r.adopted_at IS NOT NULL"
          ).get(id)));
          if (!closedFailure || signal.aborted) throw error;
        }
        return 'continue';
      }
      if (state === 'executing') throw new Error('native_read_execution_state_unresolved');
    }
    if (name === 'task') {
      if (state === 'executing' && decision.decision !== 'allow') {
        const approved = this.store.read(db => Boolean(db.prepare(`SELECT 1 FROM approvals WHERE tool_call_id=? AND run_id=?
          AND request_digest=? AND status='consumed' AND decision='approved'`).get(id,runId,String(call.requestDigest))));
        if (decision.decision === 'deny' || !approved) throw new Error('delegation_permission_revoked');
      }
      if (state === 'intent_committed') await this.#transition(runId, id, 'intent_committed', 'executing');
      else if (state !== 'executing') throw new Error('task_state_invalid');
      return await this.#processTask(runId, id, signal);
    }
    const pluginTool = this.pluginTools?.get(name);
    if (pluginTool) {
      if (state === 'executing' && (name === 'shell' || /^(terminal|bash|mcp)\./.test(name))) {
        throw new Error('plugin_execution_outcome_unresolved');
      }
      if (state === 'intent_committed') { await this.#transition(runId, id, 'intent_committed', 'executing'); state = 'executing'; }
      if (state === 'executing') {
        signal.throwIfAborted();
        const workspace = this.store.read((db) => db.prepare(
          'SELECT b.id AS botId, b.workspace_path AS workspacePath FROM runs r JOIN bots b ON b.id=r.bot_id WHERE r.id=?',
        ).get(runId) as Row | undefined);
        let result: unknown;
        try {
          result = await pluginTool.execute(args, {
            botId: String(workspace?.botId ?? ''),
            runId,
            workspacePath: typeof workspace?.workspacePath === 'string' && workspace.workspacePath
              ? resolveBotWorkDirectory(workspace.workspacePath) : '',
            signal,
          });
        } catch (error) {
          // Host processes and external MCP tools may already have produced effects.
          // Keep the executing fact for recovery instead of treating a lost reply as failure.
        if (name === 'shell' || /^(terminal|bash|mcp)\./.test(name)) throw error;
          if (signal.aborted) throw error;
          await this.#result(runId, id, 'failed', { ok: false, error: error instanceof Error ? error.message : 'plugin_tool_failed' }, 'tool.protocol_failed');
          return 'continue';
        }
        await this.#result(runId, id, 'succeeded', result, 'tool.succeeded');
        return 'continue';
      }
    }
    if (state === 'intent_committed') { await this.#transition(runId, id, 'intent_committed', 'executing'); state = 'executing'; }
    if (state === 'executing') {
      signal.throwIfAborted();
      await this.#result(runId, id, 'succeeded', this.tools.echo(args.input as string), 'tool.succeeded');
      return 'continue';
    }
    return ['denied','succeeded','failed','cancelled','not_started','abandoned'].includes(state) ? 'continue' : 'failed';
  }

  /** Child invocations share the Run's budgets and approval machinery. Their messages and
   * tool calls are scoped to the parent task and are never offered to the parent model. */
  async #processTask(runId: string, taskId: string, signal: AbortSignal): Promise<'continue' | 'awaiting_approval' | 'failed'> {
    for (;;) {
      signal.throwIfAborted();
      const pending = this.store.read(db => db.prepare(`SELECT t.id,t.tool_name,t.arguments,t.request_digest AS requestDigest,t.status,r.input_snapshot
        FROM tool_calls t JOIN model_invocations i ON i.id=t.invocation_id JOIN runs r ON r.id=t.run_id
        WHERE t.run_id=? AND i.delegation_call_id=? AND t.status IN ('proposed','evaluating','authorized','intent_committed','executing')
        ORDER BY i.ordinal,t.ordinal LIMIT 1`).get(runId,taskId)) as Row | undefined;
      if (pending) {
        if (this.#processedToolCallCount(runId) >= this.maxToolCalls) throw new Error('delegation_tool_limit');
        const result = await this.#processTool(runId,pending,signal);
        if (result !== 'continue') return result;
        continue;
      }
      const latest = this.store.read(db => db.prepare(`SELECT id,status,response FROM model_invocations
        WHERE run_id=? AND delegation_call_id=? ORDER BY ordinal DESC LIMIT 1`).get(runId,taskId)) as Row | undefined;
      if (latest?.status === 'completed' && typeof latest.response === 'string') {
        const response = JSON.parse(latest.response) as { text: string; toolCalls: unknown[] };
        if (response.toolCalls.length === 0) {
          await this.#result(runId,taskId,response.text.trim() ? 'succeeded' : 'failed',
            { ok: Boolean(response.text.trim()), content: response.text }, response.text.trim() ? 'tool.succeeded' : 'tool.protocol_failed');
          return 'continue';
        }
      } else if (latest) throw new Error('delegation_invocation_unresolved');
      const run = this.#state(runId);
      if (!run || Number(run.model_call_count) >= this.maxModelCalls) throw new Error('delegation_model_limit');
      await this.model.invoke(runId,signal,undefined,taskId);
    }
  }

  async #expireApproval(runId: string): Promise<void> {
    const response = await this.storageWrites.submitCommand('runtime.approval.expire', { runId, now: this.now() }, { priority: 'critical' });
    z.strictObject({ expired: z.boolean() }).parse(response.result);
  }

  async #transition(runId: string, id: string, from: 'authorized' | 'intent_committed', to: 'intent_committed' | 'executing'): Promise<void> {
    await this.#submitRuntimeFlag('runtime.tool.transition', { runId, toolCallId: id, from, to, now: this.now() }, 'transitioned');
  }

  async #result(runId: string, id: string, status: 'succeeded' | 'denied' | 'failed', result: unknown, event: 'tool.denied' | 'tool.protocol_failed' | 'tool.succeeded'): Promise<void> {
    await this.#submitRuntimeFlag('runtime.tool.result', {
      runId, toolCallId: id, status, result, event, now: this.now(),
    }, 'recorded');
  }

  async #submitRuntimeFlag(command: string, payload: Record<string, unknown>, flag: string): Promise<void> {
    const response = await this.storageWrites.submitCommand(command, payload, { priority: 'critical' });
    if (!response.result || typeof response.result !== 'object'
      || (response.result as Record<string, unknown>)[flag] !== true) {
      throw new Error(`runtime_command_ack_invalid:${command}`);
    }
  }

  #nextTool(runId: string): Row | undefined {
    return this.store.read((db) => db.prepare(
      "SELECT t.id,t.invocation_id,t.tool_name,t.arguments,t.request_digest AS requestDigest,t.status,r.input_snapshot FROM tool_calls t JOIN runs r ON r.id=t.run_id WHERE t.run_id=? AND t.status IN ('proposed','evaluating','authorized','intent_committed','executing') ORDER BY (SELECT ordinal FROM model_invocations WHERE id=t.invocation_id),t.ordinal LIMIT 1",
    ).get(runId) as Row | undefined);
  }

  #processedToolCallCount(runId: string): number {
    return Number(this.store.read((db) => db.prepare(`SELECT COUNT(*) AS count FROM tool_calls WHERE run_id=?
      AND status IN ('succeeded','denied','failed','cancelled','not_started','abandoned')`).get(runId)?.count ?? 0));
  }

  #state(runId: string): Row | undefined {
    return this.store.read((db) => {
      const row = db.prepare('SELECT id,status,trigger_type,cancellation_intent,checkpoint,input_snapshot,model_call_count,tool_call_count,deadline_at FROM runs WHERE id=?').get(runId) as Row | undefined;
      if (row && typeof row.checkpoint === 'string') row.checkpoint = JSON.parse(row.checkpoint);
      if (row && typeof row.cancellation_intent === 'string') row.cancellation_intent = JSON.parse(row.cancellation_intent);
      return row;
    });
  }

  #lastAnswer(runId: string): string | undefined {
    const response = this.store.read((db) => db.prepare("SELECT response FROM model_invocations WHERE run_id=? AND status='completed' ORDER BY ordinal DESC LIMIT 1").get(runId)?.response);
    if (typeof response !== 'string') return undefined;
    const value = JSON.parse(response) as Row;
    return typeof value.text === 'string' && Array.isArray(value.toolCalls) && value.toolCalls.length === 0 ? value.text : undefined;
  }

  async #settleAbortedAfterRecovery(runId: string): Promise<boolean> {
    try {
      await this.#settleRun({ runId, target: 'aborted' });
      return true;
    } catch {
      const decision = await this.recoveryGate.reconcile(runId);
      if (decision.kind === 'manual_review') return false;
      try {
        await this.#settleRun({ runId, target: 'aborted' });
        return true;
      } catch {
        return false;
      }
    }
  }

  async #requestCancellation(runId: string, reason: string): Promise<void> {
    let pending = this.#cancellationWrites.get(runId);
    if (!pending) {
      pending = this.storageWrites.submitCommand('runtime.run.cancel', { runId, reason }, { priority: 'critical' })
        .then((response) => {
          if (!response.result || typeof response.result !== 'object'
            || (response.result as { requested?: unknown }).requested !== true) {
            throw new Error('runtime_cancellation_ack_invalid');
          }
        });
      this.#cancellationWrites.set(runId, pending);
    }
    try {
      await pending;
    } finally {
      if (this.#cancellationWrites.get(runId) === pending) this.#cancellationWrites.delete(runId);
    }
  }

  async #claimNext(botId: string): Promise<ClaimResult | undefined> {
    const response = await this.storageWrites.submitCommand('runtime.run.claim', { botId }, { priority: 'critical' });
    if (response.result === null) return undefined;
    const reference = z.strictObject({ runId: z.string().min(1), runDeadlineAt: z.number().int().nonnegative() })
      .parse(response.result);
    // Claim commits before its ACK; hydrate large conversation state from the read-only Gateway connection.
    const row = this.store.read((db) => db.prepare(`SELECT bot_id AS botId, admission_sequence AS admissionSequence,
      status, deadline_at AS runDeadlineAt, input_snapshot AS inputSnapshot, checkpoint
      FROM runs WHERE id=?`).get(reference.runId)) as Row | undefined;
    if (!row || row.status !== 'running' || row.botId !== botId
      || Number(row.runDeadlineAt) !== reference.runDeadlineAt
      || typeof row.inputSnapshot !== 'string' || typeof row.checkpoint !== 'string') {
      throw new Error('Committed Run Claim could not be hydrated from the read-only Store.');
    }
    return z.strictObject({
      runId: z.string().min(1), botId: z.string().min(1), admissionSequence: z.number().int().positive(),
      status: z.literal('running'), replayed: z.literal(false), runDeadlineAt: z.number().int().nonnegative(),
      inputSnapshot: z.record(z.string(), z.unknown()), checkpoint: z.record(z.string(), z.unknown()),
    }).parse({
      runId: reference.runId, botId: row.botId, admissionSequence: Number(row.admissionSequence),
      status: row.status, replayed: false, runDeadlineAt: reference.runDeadlineAt,
      inputSnapshot: parseRunInputSnapshot(row.inputSnapshot), checkpoint: JSON.parse(row.checkpoint),
    }) as ClaimResult;
  }

  async #reserveStorageForRun(runId: string): Promise<boolean> {
    const response = await this.storageWrites.submitCommand('runtime.run.reserve_storage', { runId }, { priority: 'critical' });
    return z.strictObject({ reserved: z.boolean() }).parse(response.result).reserved;
  }

  async #settleRun(input: {
    runId: string;
    target: 'completed' | 'failed' | 'aborted' | 'abandoned';
    finalContent?: string;
    failureCode?: 'context_limit_exceeded' | 'model_budget_exceeded';
    administratorPrincipalId?: string;
  }): Promise<void> {
    const response = await this.storageWrites.submitCommand('runtime.run.settle', input, { priority: 'critical' });
    if (!response.result || typeof response.result !== 'object'
      || (response.result as { settled?: unknown }).settled !== true) {
      throw new Error('runtime_settlement_ack_invalid');
    }
  }

  async #cancelPending(runId: string): Promise<void> {
    const response = await this.storageWrites.submitCommand('runtime.run.cancel_pending', { runId, now: this.now() }, { priority: 'critical' });
    if (!response.result || typeof response.result !== 'object'
      || (response.result as { cancelled?: unknown }).cancelled !== true) {
      throw new Error('runtime_cancel_pending_ack_invalid');
    }
  }

  #scheduleApprovalTimeout(runId: string, deadlineAt: number): void {
    if (this.#approvalTimers.has(runId) || this.#stopping) return;
    const timer = setTimeout(() => {
      this.#approvalTimers.delete(runId);
      void this.run(runId).catch(() => { /* Recovery on the next Gateway start can inspect the durable Approval. */ });
    }, Math.max(0, deadlineAt - this.now()));
    timer.unref();
    this.#approvalTimers.set(runId, timer);
  }

  #clearApprovalTimer(runId: string): void {
    const timer = this.#approvalTimers.get(runId);
    if (timer) clearTimeout(timer);
    this.#approvalTimers.delete(runId);
  }

  async #markUnstarted(runId: string, reason: string): Promise<void> {
    await this.#submitRuntimeFlag('runtime.tool.mark_unstarted', { runId, reason, now: this.now() }, 'marked');
  }

}

function isContextLimitExceeded(error: unknown): boolean {
  if (error instanceof ContextLimitError) return true;
  if (error instanceof StorageWriterProcessError) return error.remoteErrorCode === 'context_limit_exceeded';
  return false;
}

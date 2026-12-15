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
import { validBashArguments, isToolCapabilityAvailable } from '../execution/capabilities.js';

type Row = Record<string, unknown>;
type Status = 'completed' | 'failed' | 'aborted' | 'awaiting_approval' | 'manual_review' | 'recovering' | 'capacity_blocked';
export interface AgentLoopResult { runId: string; status: Status; finalContent?: string }

export class AgentLoop {
  readonly #controllers = new Map<string, AbortController>();
  get capacityBlockedRunCount(): number { return this.#capacityBlockedRunIds.size; }
  readonly #capacityBlockedRunIds = new Set<string>();
  readonly #queueDrains = new Map<string, Promise<void>>();
  readonly #queueDrainRequested = new Set<string>();
  readonly #runFinishes = new Map<string, Promise<void>>();
  readonly #cancellationWrites = new Map<string, Promise<void>>();
  readonly #approvalTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #textDeltaListeners = new Map<string, Set<(text: string) => void>>();
  #stopping = false;
  constructor(
    private readonly store: GatewayStore,
    private readonly runtime: BotRuntime,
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
  ) {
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

  subscribeTextDeltas(runId: string, listener: (text: string) => void): () => void {
    const listeners = this.#textDeltaListeners.get(runId) ?? new Set<(text: string) => void>();
    listeners.add(listener);
    this.#textDeltaListeners.set(runId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.#textDeltaListeners.delete(runId);
    };
  }

  async run(runId: string, signal?: AbortSignal): Promise<AgentLoopResult> {
    return this.#run(runId, signal, false);
  }

  async #run(runId: string, signal: AbortSignal | undefined, storageReservationChecked: boolean): Promise<AgentLoopResult> {
    if (this.#stopping) return { runId, status: 'failed' };
    const initialState = this.#state(runId);
    if (!initialState) return { runId, status: 'failed' };
    if (!storageReservationChecked && !await this.#reserveStorageForRun(runId)) {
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
        const unresolvedExecution = this.store.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM tool_calls WHERE run_id=? AND (current_execution_id IS NOT NULL OR (tool_name IN ('read','stat','list','glob','grep','bash') AND status='executing'))").get(runId)?.count ?? 0)) > 0;
        if (unresolvedExecution) {
          await this.recoveryGate.beginRecovery(runId);
          const decision = await this.recoveryGate.reconcile(runId);
          if (decision.kind === 'manual_review') return { runId, status: 'manual_review' };
        }
        await this.#settleRun({ runId, target: 'failed', ...(isContextLimitExceeded(error) ? { failureCode: 'context_limit_exceeded' as const } : {}) });
      }
      return { runId, status: 'failed' };
    } finally {
      clearInterval(monitor);
      signal?.removeEventListener('abort', abort);
      this.#controllers.delete(runId);
      this.#runFinishes.delete(runId);
      finish();
    }
  }

  async recoverOwnedRuns(): Promise<AgentLoopResult[]> {
    const runs = this.store.read((db) => db.prepare("SELECT id,status FROM runs WHERE status IN ('running','awaiting_approval','cancelling','recovering','manual_review') ORDER BY created_at,id").all()) as Row[];
    const out: AgentLoopResult[] = [];
    for (const row of runs) {
      const id = String(row.id);
      if (row.status === 'running') await this.recoveryGate.beginRecovery(id);
      const decision = await this.recoveryGate.reconcile(id);
      if (decision.kind === 'safe_failure') {
        await this.#settleRun({ runId: id, target: 'failed' });
        out.push({ runId: id, status: 'failed' });
        continue;
      }
      if (decision.kind === 'manual_review') {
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
    const botIds = this.store.read((db) => db.prepare("SELECT DISTINCT bot_id AS botId FROM runs WHERE status='queued' ORDER BY (SELECT MIN(created_at) FROM runs r2 WHERE r2.bot_id=runs.bot_id)").all()) as Row[];
    await Promise.all(botIds.map((row) => this.enqueueBot(String(row.botId))));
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
        const result = await this.#processTool(runId, call, signal);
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
      const response = await this.model.invoke(runId, signal, (text) => {
        for (const listener of this.#textDeltaListeners.get(runId) ?? []) {
          try { listener(text); } catch { /* A disconnected stream must not fail the durable Run. */ }
        }
      });
      if (response.toolCallIds.length) continue;
      if (response.text.trim()) {
        if (response.settled !== true) await this.#settleRun({ runId, target: 'completed', finalContent: response.text });
        return { runId, status: 'completed', finalContent: response.text };
      }
      await this.#settleRun({ runId, target: 'failed' });
      return { runId, status: 'failed' };
    }
  }

  async #processTool(runId: string, call: Row, signal: AbortSignal): Promise<'continue' | 'awaiting_approval' | 'failed'> {
    signal.throwIfAborted();
    const id = String(call.id);
    const name = String(call.tool_name);
    const args = JSON.parse(String(call.arguments)) as Row;
    const snapshot = parseRunInputSnapshot(String(call.input_snapshot)) as unknown as Row;
    const profile = (snapshot.permissionProfile ?? {}) as Row;
    const permits = (policy: unknown, key = name): boolean => Array.isArray(policy) ? policy.includes(key)
      : Boolean(policy && typeof policy === 'object' && !Array.isArray(policy)
        && (policy as Row)[key] === true);
    const canRun = name !== 'bash' || args.mode === undefined || permits(profile.tools, 'bash_process');
    const allow = canRun && permits(profile.tools);
    const ask = canRun && permits(profile.askTools);

    let state = String(call.status);
    let authorizationDeferred = false;
    if (state === 'proposed' || state === 'evaluating') {
      const available = isToolCapabilityAvailable(name, this.toolMode)
        && (!['read','stat','list','glob','grep','bash'].includes(name) || this.nativeReadExecutor !== undefined)
        && (!['write','edit'].includes(name) || this.nativeMutationExecutor !== undefined);
      const validArguments = name === 'bash'
        ? validBashArguments(args)
        : name === 'glob' || name === 'grep'
        ? typeof args.pattern === 'string' && Object.keys(args).every((key) => key === 'pattern')
        : ['write','edit'].includes(name)
          ? typeof args.path === 'string' && typeof args.content === 'string'
            && Buffer.byteLength(args.content, 'utf8') <= 65_536
            && Object.keys(args).every((key) => key === 'path' || key === 'content')
          : ['read','stat','list'].includes(name)
            ? typeof args.path === 'string' && Object.keys(args).every((key) => key === 'path')
            : name === 'mock.echo' && typeof args.input === 'string' && Object.keys(args).every((key) => key === 'input');
      if (!available || !validArguments) {
        await this.#submitRuntimeFlag('runtime.tool.evaluate', { runId, toolCallId: id, now: this.now() }, 'evaluated');
        await this.#result(runId, id, 'failed', { ok: false, error: 'Invalid or unavailable tool protocol.' }, 'tool.protocol_failed');
        return 'failed';
      }
      if (!allow && !ask) {
        await this.#submitRuntimeFlag('runtime.tool.evaluate', { runId, toolCallId: id, now: this.now() }, 'evaluated');
        const denied = Number(this.store.read((db) => db.prepare("SELECT COUNT(*) AS n FROM tool_calls WHERE run_id=? AND status='denied'").get(runId)?.n));
        await this.#result(runId, id, 'denied', { ok: false, error: 'Tool denied by Run Permission Profile.' }, 'tool.denied');
        return denied + 1 >= this.maxDenied ? 'failed' : 'continue';
      }
      if (ask && !allow) {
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
      const mergedAuthorization = (['read', 'stat', 'list', 'glob', 'grep', 'bash'].includes(name)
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
    } else {
      state = String(this.store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE id=?').get(id)?.status));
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
    if (name === 'read' || name === 'stat' || name === 'list' || name === 'glob' || name === 'grep' || name === 'bash') {
      if (state === 'intent_committed' || authorizationDeferred) {
        signal.throwIfAborted();
        if (!this.nativeReadExecutor) throw new Error('native_file_tool_executor_unavailable');
        await this.nativeReadExecutor.execute({ toolCallId: id, signal, ...(authorizationDeferred ? { authorizeTool: true } : {}) });
        return 'continue';
      }
      if (state === 'executing') throw new Error('native_read_execution_state_unresolved');
    }
    if (state === 'intent_committed') { await this.#transition(runId, id, 'intent_committed', 'executing'); state = 'executing'; }
    if (state === 'executing') {
      signal.throwIfAborted();
      await this.#result(runId, id, 'succeeded', this.tools.echo(args.input as string), 'tool.succeeded');
      return 'continue';
    }
    return ['denied','succeeded','failed','cancelled','not_started','abandoned'].includes(state) ? 'continue' : 'failed';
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
      "SELECT t.id,t.tool_name,t.arguments,t.request_digest AS requestDigest,t.status,r.input_snapshot FROM tool_calls t JOIN runs r ON r.id=t.run_id WHERE t.run_id=? AND t.status IN ('proposed','evaluating','authorized','intent_committed','executing') ORDER BY (SELECT ordinal FROM model_invocations WHERE id=t.invocation_id),t.ordinal LIMIT 1",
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
    failureCode?: 'context_limit_exceeded';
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

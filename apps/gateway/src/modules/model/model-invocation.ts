import { canonicalToolName, isToolVisible } from './permitted-tools.js';
import { delegationTools } from './delegation-permissions.js';
import { createHash, randomUUID } from 'node:crypto';
import type { GatewayStore } from '../store/sqlite-store.js';
import type { CanonicalModelAdapter, ProviderStateContinuation } from './service.js';
import { ModelGatewayService } from './service.js';
import { parseModelInvocationSnapshot, parseRunInputSnapshot } from './model-invocation-storage.js';

import { ModelRequestSchema, type JsonValue, type ModelRequest as QmpRequest, type ModelUsage as QmpUsage } from './protocol/index.js';
import { ContextBuilder, type ContextSnapshot } from './context-builder.js';
import type { ModelCapability, ModelRoutingCatalog, ResolvedModelRoute } from './routing-catalog.js';
import { ModelAdapterRegistry } from './service.js';
import type { ModelPricingCatalog } from './pricing-catalog.js';
import type { ProviderStateStore } from './provider-state-store.js';
import type { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import { StorageWriterProcessError } from '../store/storage-writer-process-client.js';
import { loadBotWorkspaceProfile } from '../workspace/bot-workspace.js';

const json = (value: unknown): string => JSON.stringify(value);
const MAX_MODEL_RESPONSE_BYTES = 1_048_576;
const digest = (value: unknown): string => createHash('sha256').update(json(value)).digest('hex');
const stableOperationId = (seed: string): string => {
  const bytes = createHash('sha256').update(seed).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
};
type Row = Record<string, unknown>;
export interface ModelToolDescriptor { name: string; description: string; parameters: Record<string, unknown> }
export interface InvocationResult { invocationId: string; runId: string; text: string; toolCallIds: string[]; usage: QmpUsage | null; usageStatus: 'known' | 'tokens_only' | 'unknown'; settled?: boolean; }
interface InvocationToolCall { providerToolCallId: string; name: string; arguments: Record<string, unknown> }

export class ModelInvocationService {
  constructor(
    private readonly store: GatewayStore,
    _adapter: CanonicalModelAdapter,
    private readonly contextBuilder = new ContextBuilder(),
    private readonly tools: ModelToolDescriptor[] = [],
    private readonly now: () => number = Date.now,
    private readonly reservationMicros = 0,
    private readonly modelTimeoutMs = 60_000,
    private readonly routing?: ModelRoutingCatalog,
    private readonly adapters?: ModelAdapterRegistry,
    private readonly pricing?: ModelPricingCatalog,
    private readonly providerStates?: ProviderStateStore,
    private readonly storageWrites?: StorageWriteCommandQueue,
    private readonly mutationToolsAvailableForRun?: (runId: string) => Promise<boolean>,
  ) {
    if (!routing || !adapters) throw new Error('ModelInvocationService requires Logical Model routing and a protocol Adapter Registry.');
    if (!Number.isSafeInteger(reservationMicros) || reservationMicros < 0) throw new RangeError('Invocation reservation must be a non-negative integer.');
    if (!Number.isSafeInteger(modelTimeoutMs) || modelTimeoutMs < 1) throw new RangeError('Model deadline must be a positive integer.');
  }

  async invoke(runId: string, signal?: AbortSignal, onTextDelta?: (text: string) => void, delegationCallId?: string): Promise<InvocationResult> {
    signal?.throwIfAborted();
    let tools = await this.#toolsForRun(runId);
    if (delegationCallId) {
      const args = this.store.read(db => db.prepare("SELECT arguments FROM tool_calls WHERE id=? AND run_id=? AND tool_name='task' AND status='executing'")
        .get(delegationCallId, runId)?.arguments);
      if (typeof args !== 'string') throw new Error('delegation_not_owned');
      const allowed = delegationTools(JSON.parse(args));
      tools = tools.filter(tool => allowed.has(canonicalToolName(tool.name)));
    }
    const route = await this.#resolveRoute(runId, tools);
    await this.#yieldToEventLoop(signal);
    const prepared = await this.#prepare(runId, route, tools, delegationCallId);
    const invocationId = prepared.invocationId;
    let providerContinuation: ProviderStateContinuation | undefined;
    try {
      const saved=delegationCallId ? undefined : this.providerStates?.loadLatestCompatible({
        botId:prepared.botId,contextVersion:prepared.contextVersion,channelId:route.channelId,
        channelRevision:route.channelRevision,protocol:route.protocol,upstreamModelId:route.upstreamModelId,
      },prepared.request.messages);
      if(saved&&saved.historyMessageCount!==undefined&&saved.payload!==null&&typeof saved.payload==='object'&&!Array.isArray(saved.payload)) {
        providerContinuation={payload:saved.payload,historyMessageCount:saved.historyMessageCount};
      }
    } catch {
      // An invalid or unreadable continuation is ignored; canonical Gateway history remains authoritative.
    }
    const deadlineMs = Math.min(this.modelTimeoutMs, route.timeoutMs);
    try {
      await this.#yieldToEventLoop(signal);
      signal?.throwIfAborted();
      await this.storageWrites!.submitCommand('model.invocation.dispatch', { runId, invocationId, now: this.now(), deadlineMs });
    } catch {
      try {
        await this.storageWrites!.submitCommand('model.invocation.fail_not_dispatched', { runId, invocationId, now: this.now() });
      } catch { /* Preserve the dispatch error; startup recovery will inspect any unresolved record. */ }
      throw new Error('Model invocation was not dispatched.');
    }
    let activeRoute = route;
    let activePrepared = prepared;
    let attemptNumber = 1;
    const triedChannels = new Set([route.channelId]);
    while (true) {
      let text = '';
      let responseBytes = 0;
      const calls: InvocationToolCall[] = [];
      let qmpUsage: QmpUsage | null = null;
      let providerStatePayload: JsonValue | undefined;
      let providerFailure: { category: string; code: string; retryable: boolean; upstreamStatus?: number; retryAfterMs?: number } | undefined;
      let completed = false;
      const currentDeadlineMs = Math.min(this.modelTimeoutMs, activeRoute.timeoutMs);
      const modelDeadline = new AbortController();
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const armDeadline = () => {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        deadlineTimer = setTimeout(() => modelDeadline.abort(new Error('Model deadline exceeded.')), currentDeadlineMs);
      };
      armDeadline();
      const providerSignal = signal ? AbortSignal.any([signal, modelDeadline.signal]) : modelDeadline.signal;
      try {
        const modelGateway = new ModelGatewayService(activePrepared.adapter);
        for await (const event of modelGateway.invoke(activePrepared.request, providerSignal, attemptNumber === 1 ? providerContinuation : undefined)) {
          armDeadline();
          signal?.throwIfAborted();
          if (event.type === 'text.delta') {
            const deltaBytes = Buffer.byteLength(event.text, 'utf8');
            if (responseBytes + deltaBytes > MAX_MODEL_RESPONSE_BYTES) throw new Error('Provider response exceeds configured limits.');
            responseBytes += deltaBytes;
            text += event.text;
            onTextDelta?.(event.text);
          }
          else if (event.type === 'tool_call.completed') {
            const call = { providerToolCallId: event.call.id, name: event.call.name, arguments: event.call.arguments };
            if (!call.providerToolCallId.trim() || !call.name.trim() || !call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)
              || calls.some((previous) => previous.providerToolCallId === call.providerToolCallId)) throw new Error('Provider returned an invalid tool-call protocol.');
            const callBytes = Buffer.byteLength(json(call), 'utf8');
            if (responseBytes + callBytes > MAX_MODEL_RESPONSE_BYTES) throw new Error('Provider response exceeds configured limits.');
            responseBytes += callBytes;
            calls.push(call);
          }
          else if (event.type === 'usage.updated') qmpUsage = event.usage;
          else if (event.type === 'response.completed') {
            const terminalReason = event.response.finishReason;
            if (terminalReason === 'refusal' || terminalReason === 'content_filter') {
              providerFailure = {
                category: 'invalid_request',
                code: terminalReason === 'refusal' ? 'refusal' : 'content_filter',
                retryable: false,
              };
              throw new Error('Provider refused the response after displayed text; the partial text is not a successful result.');
            }
            completed = true;
            qmpUsage = event.response.usage ?? qmpUsage;
            providerStatePayload = event.response.providerState;
          } else if (event.type === 'response.failed' || event.type === 'response.cancelled') {
            if (event.type === 'response.failed') providerFailure = {
              category: event.error.category, code: event.error.code, retryable: event.error.retryable,
              ...(event.error.upstreamStatus === undefined ? {} : { upstreamStatus: event.error.upstreamStatus }),
              ...(event.error.retryAfterMs === undefined ? {} : { retryAfterMs: event.error.retryAfterMs }),
            };
            throw new Error(event.type === 'response.failed' ? event.error.message : 'Provider response was cancelled.');
          }
          if (text.length > 1_000_000 || calls.length > 128) throw new Error('Provider response exceeds configured limits.');
        }
      } catch {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        const rejectedStatus = providerFailure?.upstreamStatus;
        const retryableStatus = rejectedStatus === 429 || rejectedStatus === 500 || rejectedStatus === 502 || rejectedStatus === 503 || rejectedStatus === 504;
        const canFailOver = !signal?.aborted && providerFailure?.retryable === true && retryableStatus
          && text.length === 0 && calls.length === 0
          && activeRoute.routingStrategy !== 'fixed' && activeRoute.allowFailover
          && attemptNumber < activeRoute.attemptLimit;
        if (canFailOver && providerFailure && rejectedStatus !== undefined) {
          let nextRoute: ResolvedModelRoute | undefined;
          let routeResolutionError: unknown;
          const excluded=[...triedChannels];
          try {
            await this.routing!.expireRateLimitedChannels();
            while(true){
              const candidate=this.routing!.resolve(activeRoute.logicalModelId,this.#requiredCapabilities(runId, activePrepared.tools),excluded);
              if(activeRoute.allowCrossProviderFailover||candidate.providerId===activeRoute.providerId){nextRoute=candidate;break;}
              excluded.push(candidate.channelId);
            }
          } catch (error) { nextRoute = undefined; routeResolutionError = error; }
          if (nextRoute) {
            const waitMs = providerFailure.retryAfterMs ?? Math.min(2_000, 250 * (2 ** (attemptNumber - 1)));
            if (waitMs <= this.modelTimeoutMs) {
                await this.#markRetryableFailure(invocationId, activeRoute, attemptNumber, { code: providerFailure.code, upstreamStatus: rejectedStatus, retryAfterMs: providerFailure.retryAfterMs });
              try {
                await this.#waitForRetry(waitMs, signal);
                attemptNumber += 1;
                triedChannels.add(nextRoute.channelId);
                const request = { ...prepared.request, requestId: randomUUID(), model: nextRoute.upstreamModelId };
                activePrepared = { ...activePrepared, ...await this.#prepareRetry(runId, invocationId, request, nextRoute, attemptNumber) };
                activeRoute = nextRoute;
                continue;
              } catch (error) {
                await this.#finalizeKnownFailure(runId, invocationId, providerFailure, rejectedStatus);
                if (error instanceof StorageWriterProcessError && error.remoteErrorCode === 'model_budget_exceeded') throw error;
                throw new Error(`Provider returned HTTP ${rejectedStatus}; failover was cancelled or unavailable before dispatch: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          }
          if (!nextRoute && routeResolutionError) throw new Error(`Failover routing failed: ${routeResolutionError instanceof Error ? routeResolutionError.message : String(routeResolutionError)}`);
        }
        if (providerFailure && rejectedStatus !== undefined && rejectedStatus >= 400 && rejectedStatus < 600 && text.length === 0 && calls.length === 0) {
          await this.#markRejected(runId, invocationId, attemptNumber, activeRoute, {
            category: providerFailure.category, code: providerFailure.code, upstreamStatus: rejectedStatus,
            ...(providerFailure.retryAfterMs===undefined?{}:{retryAfterMs:providerFailure.retryAfterMs}),
          });
          throw new Error(rejectedStatus < 500
            ? `Provider rejected the request with HTTP ${rejectedStatus}; automatic retry is not performed.`
            : `Provider returned HTTP ${rejectedStatus}; no eligible failover route is available.`);
        }
        await this.#markUnknown(runId, invocationId, providerFailure);
        throw new Error('Provider outcome is unknown after dispatch; automatic retry is unsafe.');
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer);
      }
      if (!completed) {
      await this.#markUnknown(runId, invocationId);
        throw new Error('Provider stream ended without completion; outcome is unknown.');
      }
      const usage = this.#persistableUsage(qmpUsage);
      return await this.#commitResponse(runId, invocationId, text, calls, usage, delegationCallId ? undefined : providerStatePayload, activePrepared.request, activeRoute, attemptNumber, Boolean(delegationCallId));
    }
  }

  async #toolsForRun(runId: string): Promise<ModelToolDescriptor[]> {
    const mutationTools = this.tools.filter((tool) => tool.name === 'write' || tool.name === 'edit');
    if (mutationTools.length === 0 || !this.mutationToolsAvailableForRun) return this.tools;
    const runRequestsMutation = this.store.read((db) => {
      const snapshot = db.prepare('SELECT input_snapshot FROM runs WHERE id=? AND status=?').get(runId, 'running') as Row | undefined;
      if (typeof snapshot?.input_snapshot !== 'string') return false;
      const input = parseRunInputSnapshot(String(snapshot.input_snapshot)) as ContextSnapshot;
      return mutationTools.some((tool) => isToolVisible(input.permissionProfile, tool.name));
    });
    if (!runRequestsMutation) return this.tools;
    let available = false;
    try { available = await this.mutationToolsAvailableForRun(runId); } catch { /* Quota lookup failures hide mutation capabilities. */ }
    return available ? this.tools : this.tools.filter((tool) => tool.name !== 'write' && tool.name !== 'edit');
  }

  async #resolveRoute(runId: string, tools: readonly ModelToolDescriptor[]): Promise<ResolvedModelRoute> {
    const model = this.store.read((db) => {
      const row = db.prepare('SELECT input_snapshot,checkpoint FROM runs WHERE id=? AND status=?').get(runId, 'running') as Row | undefined;
      if (!row || typeof row.input_snapshot !== 'string') throw new Error('Run has no immutable input snapshot.');
      const snapshot = parseRunInputSnapshot(String(row.input_snapshot)) as ContextSnapshot;
      const checkpoint=JSON.parse(String(row.checkpoint||'{}')) as Row;
      return { model: String(snapshot.model), requiresTools: tools.some((tool) => isToolVisible(snapshot.permissionProfile, tool.name)), affinity:checkpoint.modelRouteAffinity as ResolvedModelRoute|undefined };
    });
    await this.routing!.expireRateLimitedChannels();
    const pinned=model.affinity&&this.routing!.preserveAffinity(model.model)?this.routing!.resolvePinned(model.model,model.affinity,model.requiresTools?['tools']:[]):undefined;
    const resolved = pinned ?? this.routing!.resolve(model.model, model.requiresTools ? ['tools'] : []);
    const pricing = pinned?.pricing ?? this.pricing?.at(resolved.channelModelId,this.now());
    const route: ResolvedModelRoute = { ...resolved, ...(pricing?{pricing}:{}) };
    if (!this.adapters!.has(route.protocol)) throw new Error('No protocol Adapter is registered for Channel protocol: ' + route.protocol);
    return route;
  }

  #yieldToEventLoop(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      setImmediate(() => {
        try {
          signal?.throwIfAborted();
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  #requiredCapabilities(runId: string, tools: readonly ModelToolDescriptor[]): ModelCapability[] {
    const requiresTools = this.store.read((db) => {
      const row = db.prepare('SELECT input_snapshot FROM runs WHERE id=?').get(runId) as Row | undefined;
      if (!row || typeof row.input_snapshot !== 'string') return false;
      const snapshot = parseRunInputSnapshot(row.input_snapshot) as ContextSnapshot;
      return tools.some((tool) => isToolVisible(snapshot.permissionProfile, tool.name));
    });
    return requiresTools ? ['tools'] : [];
  }

  async #prepare(runId: string, route: ResolvedModelRoute, tools: readonly ModelToolDescriptor[], delegationCallId?: string): Promise<{
    invocationId: string; request: QmpRequest; botId: string; contextVersion: number; adapter: CanonicalModelAdapter; tools: readonly ModelToolDescriptor[];
  }> {
    const botRoot = this.store.read((db) => db.prepare(`SELECT b.workspace_path AS workspacePath
      FROM runs r JOIN bots b ON b.id=r.bot_id WHERE r.id=?`).get(runId)?.workspacePath);
    const workspaceProfile = typeof botRoot === 'string' && botRoot
      ? await loadBotWorkspaceProfile(botRoot) : undefined;
    const acknowledgement = await this.storageWrites!.submitCommand('model.invocation.prepare', {
      runId, route, tools, contextCharacterLimit: this.contextBuilder.characterLimit,
      ...(workspaceProfile ? { workspaceProfile } : {}),
      ...(delegationCallId ? { delegationCallId } : {}),
      reservationMicros: this.reservationMicros, now: this.now(),
    });
    const result = acknowledgement.result as { invocationId?: unknown; botId?: unknown; contextVersion?: unknown };
    if (typeof result?.invocationId !== 'string' || typeof result.botId !== 'string'
      || !Number.isSafeInteger(result.contextVersion) || Number(result.contextVersion) < 0) {
      throw new Error('Model Invocation preparation returned an invalid acknowledgement.');
    }
    const stored = this.store.read((db) => db.prepare('SELECT request_snapshot FROM model_invocations WHERE id=? AND run_id=?').get(String(result.invocationId), runId)?.request_snapshot);
    if (typeof stored !== 'string') throw new Error('Prepared Model Invocation snapshot is missing after commit.');
    const envelope = parseModelInvocationSnapshot(stored);
    const request = ModelRequestSchema.parse(envelope.request);
    return { invocationId: String(result.invocationId), request, botId: result.botId, contextVersion: Number(result.contextVersion),
      adapter: this.adapters!.resolve(route.protocol, route.credentialRef, route.baseUrl), tools };
  }

  #persistableUsage(usage: QmpUsage | null): QmpUsage | null {
    if (!usage) return null;
    return Number.isSafeInteger(usage.inputTokens) && Number(usage.inputTokens) >= 0
      && Number.isSafeInteger(usage.outputTokens) && Number(usage.outputTokens) >= 0 ? usage : null;
  }

  #waitForRetry(waitMs: number, signal?: AbortSignal): Promise<void> {
    if (waitMs <= 0) { signal?.throwIfAborted(); return Promise.resolve(); }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, waitMs);
      const onAbort = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(signal?.reason ?? new Error('Retry cancelled.')); };
      if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async #prepareRetry(runId: string, invocationId: string, request: QmpRequest, route: ResolvedModelRoute, attemptNumber: number): Promise<{ request: QmpRequest; adapter: CanonicalModelAdapter }> {
    const model = Array.isArray(route.adapterConfig.models)
      ? route.adapterConfig.models.find((value) => value !== null && typeof value === 'object' && !Array.isArray(value)
        && (value as Record<string, unknown>).id === route.upstreamModelId) as Record<string, unknown> | undefined
      : undefined;
    const configured = model?.providerOptions;
    const namespace = configured !== null && typeof configured === 'object' && !Array.isArray(configured)
      ? (configured as Record<string, unknown>)[route.protocol] : undefined;
    const requestWithoutProviderOptions = { ...request };
    delete requestWithoutProviderOptions.providerOptions;
    const routedRequest = ModelRequestSchema.parse({
      ...requestWithoutProviderOptions,
      ...(namespace !== null && typeof namespace === 'object' && !Array.isArray(namespace)
        ? { providerOptions: { [route.protocol]: namespace } } : {}),
    });
    await this.storageWrites!.submitCommand('model.invocation.prepare_retry', {
      runId, invocationId, request: routedRequest, route, attemptNumber, reservationMicros: this.reservationMicros, now: this.now(),
    });
    return { request: routedRequest, adapter: this.adapters!.resolve(route.protocol,route.credentialRef,route.baseUrl) };
  }

  async #markRetryableFailure(invocationId: string, route: ResolvedModelRoute, attemptNumber: number, failure: { code: string; upstreamStatus: number; retryAfterMs?: number }): Promise<void> {
    await this.storageWrites!.submitCommand('model.invocation.mark_retryable_failure', {
      invocationId, channelId: route.channelId, attemptNumber, failure, now: this.now(),
    });
  }

  async #finalizeKnownFailure(runId: string, invocationId: string, failure: { category: string; code: string }, upstreamStatus: number): Promise<void> {
    await this.storageWrites!.submitCommand('model.invocation.finalize_known_failure', {
      runId, invocationId, failure: { ...failure, upstreamStatus }, now: this.now(),
    });
  }

  async #markUnknown(runId: string, invocationId: string, providerFailure?: { category: string; code: string; upstreamStatus?: number }): Promise<void> {
    await this.storageWrites!.submitCommand('model.invocation.mark_unknown', {
      runId, invocationId, ...(providerFailure ? { providerFailure: {
        category: providerFailure.category, code: providerFailure.code,
        ...(providerFailure.upstreamStatus === undefined ? {} : { upstreamStatus: providerFailure.upstreamStatus }),
        ...('retryAfterMs' in providerFailure && providerFailure.retryAfterMs !== undefined ? { retryAfterMs: providerFailure.retryAfterMs } : {}),
      } } : {}), now: this.now(),
    });
  }

  async #markRejected(runId: string, invocationId: string, attemptNumber: number, route: ResolvedModelRoute,
    providerFailure: { category: string; code: string; upstreamStatus: number; retryAfterMs?: number }): Promise<void> {
    await this.storageWrites!.submitCommand('model.invocation.mark_rejected', {
      runId, invocationId, attemptNumber, channelId: route.channelId, providerFailure, now: this.now(),
    });
  }

  async #commitResponse(runId: string, invocationId: string, text: string, calls: InvocationToolCall[], usage: QmpUsage | null, providerStatePayload: JsonValue | undefined, request: QmpRequest, route: ResolvedModelRoute, attemptNumber: number, delegated = false): Promise<InvocationResult> {
    const toolCallIds = calls.map(() => randomUUID());
    const estimatedCost = usage && route.pricing && this.pricing ? this.pricing.estimate(route.pricing, usage) : null;
    const payload = Buffer.from(json({ text, calls, ...(providerStatePayload === undefined ? {} : { providerStatePayload }) }), 'utf8');
    const maxBytes = 8 * 1024 * 1024, chunkBytes = 160 * 1024;
    if (payload.byteLength > maxBytes) throw new RangeError('Persisted model response exceeds the bounded staging limit.');
    const chunkCount = Math.ceil(payload.byteLength / chunkBytes);
    const payloadSha256 = createHash('sha256').update(payload).digest('hex');
    // Keep small replies in one writer transaction, with room for route and usage metadata.
    const inline = payload.byteLength <= 24 * 1024;
    for (let chunkIndex = 0; !inline && chunkIndex < chunkCount; chunkIndex += 1) {
      await this.storageWrites!.submitCommand('model.invocation.stage_response_chunk', { invocationId, attemptNumber, chunkIndex, chunkCount, payloadSha256,
        chunkBase64: payload.subarray(chunkIndex * chunkBytes, Math.min(payload.byteLength, (chunkIndex + 1) * chunkBytes)).toString('base64'), now: this.now() },
      { operationId: stableOperationId(`${invocationId}:${attemptNumber}:response-chunk:${chunkIndex}`) });
    }
    const acknowledgement = await this.storageWrites!.submitCommand('model.invocation.commit_response', { runId, invocationId, attemptNumber, route,
      requestHistoryDigest: digest(request.messages), usage, estimatedCost, toolCallIds, preserveAffinity: this.routing!.preserveAffinity(route.logicalModelId),
      ...(inline ? { inlineBase64: payload.toString('base64') } : {}), payloadSha256, chunkCount, now: this.now(),
      ...(!delegated && calls.length === 0 && text.trim() ? { settle: true } : {}) }, { operationId: stableOperationId(`${invocationId}:${attemptNumber}:response-commit`) });
    const rawResult: unknown = acknowledgement.result;
    const result = rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult)
      ? rawResult as { committed?: unknown; invocationId?: unknown; runId?: unknown; toolCallIds?: unknown; usageStatus?: unknown; settled?: unknown } : {};
    if (result.committed !== true || result.invocationId !== invocationId || result.runId !== runId || !Array.isArray(result.toolCallIds)
      || result.toolCallIds.length !== toolCallIds.length || result.toolCallIds.some((id, index) => id !== toolCallIds[index])
      || result.usageStatus !== (attemptNumber === 1 ? (estimatedCost !== null ? 'known' : usage ? 'tokens_only' : 'unknown') : 'unknown')
      || (result.settled !== undefined && typeof result.settled !== 'boolean')) {
      throw new Error('Model response commit returned an invalid acknowledgement.');
    }
    return { invocationId, runId, text, toolCallIds, usage: attemptNumber === 1 ? usage : null,
      usageStatus: attemptNumber === 1 ? (estimatedCost !== null ? 'known' : usage ? 'tokens_only' : 'unknown') : 'unknown',
      ...(result.settled === true ? { settled: true } : {}) };
  }
}

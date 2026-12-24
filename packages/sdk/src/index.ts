import {
  isPublicBot,
  isPublicMessage,
  isPublicRun,
  isRunReference,
  isPublicEvent,
  isSseAuthorizationRevokedPayload,
  isSseResetPayload,
  isStopRunResponse,
  isEventCursor,
  isBotChatResponse,
  parseEventCursor,
  type PublicBot,
  type ContextUsage,
  type EventCursor,
  type PublicMessage,
  type PublicEvent,
  type PublicRun,
  type RunReference,
  type StopRunResponse,
  type BotChatResponse,
  type PendingToolApproval,
  type ToolApprovalDecision,
  type ToolApprovalResponse,
} from '@qorkbot/gateway-contracts';
import { GatewayWebSocketTransport } from './websocket-transport.js';

function safeParseEventCursor(value: string): EventCursor | undefined {
  try { return parseEventCursor(value); } catch { return undefined; }
}

function safeIsEventCursor(value: unknown): value is EventCursor {
  try { return isEventCursor(value); } catch { return false; }
}

function safeIsPublicEvent(value: unknown): value is PublicEvent {
  try { return isPublicEvent(value); } catch { return false; }
}

function safeIsSseResetPayload(value: unknown): value is { reason: 'data_epoch_changed'; dataEpoch: string } {
  try { return isSseResetPayload(value); } catch { return false; }
}

function safeIsSseAuthorizationRevokedPayload(value: unknown): value is { error: 'unauthorized' } {
  try { return isSseAuthorizationRevokedPayload(value); } catch { return false; }
}

function safeIsPublicBot(value: unknown): value is PublicBot { try { return isPublicBot(value); } catch { return false; } }
function safeIsPublicMessage(value: unknown): value is PublicMessage { try { return isPublicMessage(value); } catch { return false; } }
function safeIsPublicRun(value: unknown): value is PublicRun { try { return isPublicRun(value); } catch { return false; } }
function safeIsRunReference(value: unknown): value is RunReference { try { return isRunReference(value); } catch { return false; } }
function safeIsStopRunResponse(value: unknown): value is StopRunResponse { try { return isStopRunResponse(value); } catch { return false; } }
function safeIsBotChatResponse(value: unknown): value is BotChatResponse { try { return isBotChatResponse(value); } catch { return false; } }
function safeArrayOf<T>(value: unknown, isItem: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(isItem);
}

export interface GatewayClientOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
  retry?: { maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number };
  /** How long `chat()` keeps observing a Run that is waiting for human approval. Defaults to 30 minutes. */
  approvalWaitMs?: number;
}

export type MessageRecord = PublicMessage;

export interface BotChatDelta {
  botId: string;
  runId: string;
  text: string;
}

export interface BotChatSegment extends BotChatDelta {
  segmentId: string;
  toolNames: string[];
  toolCalls?: Array<{ id: string; name: string; status: string }>;
}
export interface BotChatToolStatus { botId: string; runId: string; toolCallId: string; name: string; status: string }

export interface GatewayChatInput {
  botId: string;
  message?: string;
  parts?: unknown[];
  requestId?: string;
  stream?: boolean;
  onDelta?: (delta: BotChatDelta) => void;
  onSegment?: (segment: BotChatSegment) => void;
  onToolStatus?: (tool: BotChatToolStatus) => void;
  signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isBotChatDelta(value: unknown): value is BotChatDelta {
  if (!isRecord(value)) return false;
  return typeof value.botId === 'string' && value.botId.length > 0
    && typeof value.runId === 'string' && value.runId.length > 0
    && typeof value.text === 'string';
}

function isBotChatFailure(value: unknown): value is {
  botId: string;
  runId: string;
  error: { code: string; message?: string };
} {
  if (!isRecord(value) || typeof value.botId !== 'string' || !value.botId
    || typeof value.runId !== 'string' || !value.runId
    || !isRecord(value.error) || typeof value.error.code !== 'string' || !value.error.code) {
    return false;
  }
  return value.error.message === undefined || typeof value.error.message === 'string';
}

export class GatewayRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, details?: unknown) {
    super(`Gateway request failed (${status}): ${code}`);
    this.name = 'GatewayRequestError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class GatewayCursorResetError extends GatewayRequestError {
  override readonly details: unknown;

  constructor(details: unknown) {
    super(409, 'event_cursor_expired', details);
    this.message = 'The Gateway event cursor is no longer valid; reload authoritative Bot history before reconnecting.';
    this.name = 'GatewayCursorResetError';
    this.details = details;
  }
}

export class GatewayProtocolError extends Error {
  constructor(message: string) {
    super(`Gateway returned an invalid response: ${message}`);
    this.name = 'GatewayProtocolError';
  }
}

export class GatewayClient {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #maxRetries: number;
  readonly #baseDelayMs: number;
  readonly #maxDelayMs: number;
  readonly #approvalWaitMs: number;

  constructor(options: GatewayClientOptions) {
    const baseUrl = options.baseUrl.trim();
    const apiKey = options.apiKey.trim();
    if (!baseUrl || !apiKey) throw new TypeError('Gateway baseUrl and API key are required.');
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new TypeError('Gateway baseUrl must use HTTP or HTTPS.');
    this.#baseUrl = parsed.toString().replace(/\/$/, '');
    this.#apiKey = apiKey;
    this.#fetch = options.fetch ?? new GatewayWebSocketTransport(this.#baseUrl, apiKey).fetch;
    this.#maxRetries = options.retry?.maxRetries ?? 2;
    this.#baseDelayMs = options.retry?.baseDelayMs ?? 250;
    this.#maxDelayMs = options.retry?.maxDelayMs ?? 4_000;
    this.#approvalWaitMs = options.approvalWaitMs ?? 30 * 60_000;
    if (!Number.isSafeInteger(this.#maxRetries) || this.#maxRetries < 0 || this.#maxRetries > 8
      || !Number.isSafeInteger(this.#baseDelayMs) || this.#baseDelayMs < 0
      || !Number.isSafeInteger(this.#maxDelayMs) || this.#maxDelayMs < this.#baseDelayMs) {
      throw new RangeError('Gateway retry settings are out of range.');
    }
    if (!Number.isSafeInteger(this.#approvalWaitMs) || this.#approvalWaitMs < 1_000 || this.#approvalWaitMs > 86_400_000) {
      throw new RangeError('Gateway approval wait must be between one second and one day.');
    }
  }

  async listBots(signal?: AbortSignal): Promise<PublicBot[]> {
    return this.#json('GET', '/api/bots', undefined, signal, (value): value is PublicBot[] => safeArrayOf(value, safeIsPublicBot));
  }

  async getBot(botId: string, signal?: AbortSignal): Promise<PublicBot> {
    return this.#json('GET', `/api/bots/${encodeURIComponent(botId)}`, undefined, signal, safeIsPublicBot);
  }

  async listToolApprovals(botId: string, signal?: AbortSignal): Promise<PendingToolApproval[]> {
    return this.#json('GET', `/api/bots/${encodeURIComponent(botId)}/approvals`, undefined, signal,
      (value): value is PendingToolApproval[] => Array.isArray(value) && value.every(item => isRecord(item)
        && ['approvalId','runId','toolCallId','toolName','status','requestDigest'].every(key => typeof item[key] === 'string')
        && isRecord(item.arguments) && typeof item.onceOnly === 'boolean'
        && (item.resolvedTargetPath === null || typeof item.resolvedTargetPath === 'string')
        && (item.permissionRule === null || typeof item.permissionRule === 'string')
        && Number.isSafeInteger(item.createdAt) && Number.isSafeInteger(item.deadlineAt)));
  }

  async decideToolApproval(botId: string, approvalId: string, decision: ToolApprovalDecision, signal?: AbortSignal): Promise<ToolApprovalResponse> {
    return this.#json('POST', `/api/bots/${encodeURIComponent(botId)}/approvals/${encodeURIComponent(approvalId)}`, decision, signal,
      (value): value is ToolApprovalResponse => isRecord(value) && typeof value.approvalId === 'string'
        && typeof value.runId === 'string' && typeof value.status === 'string'
        && typeof value.replayed === 'boolean' && typeof value.resume === 'boolean');
  }

  async getContextUsage(botId: string, signal?: AbortSignal): Promise<ContextUsage> {
    return this.#json('GET', `/api/bots/${encodeURIComponent(botId)}/context-usage`, undefined, signal, (value): value is ContextUsage => {
      if (!value || typeof value !== 'object') return false;
      const data = value as Record<string, unknown>;
      return ['inputTokens', 'contextWindow', 'measuredAt'].every((key) => data[key] === null || Number.isSafeInteger(data[key]) && Number(data[key]) >= 0);
    });
  }

  async chat(input: GatewayChatInput): Promise<BotChatResponse> {
    if (!input.botId || !input.message?.trim() && !input.parts?.length) throw new TypeError('A Bot and non-empty message are required.');
    const requestId = input.requestId?.trim() || globalThis.crypto.randomUUID();
    if (requestId.length > 200) throw new TypeError('Request ID must not exceed 200 characters.');
    const path = `/api/bots/${encodeURIComponent(input.botId)}/chat`;
    const body = {
      ...(input.message ? { message: input.message } : {}),
      ...(input.parts ? { parts: input.parts } : {}),
      requestId,
      stream: input.stream === true,
    };
    if (input.stream !== true) {
      try {
        return await this.#json('POST', path, body, input.signal, safeIsBotChatResponse);
      } catch (error) {
        if (input.signal?.aborted || !(error instanceof TypeError || error instanceof SyntaxError)) throw error;
        return this.#recoverChat(input.botId, requestId, input.signal, error);
      }
    }
    try {
    const response = await this.#fetch(this.#url(path), {
      method: 'POST',
      headers: this.#headers({
        'content-type': 'application/json',
        accept: 'text/event-stream',
      }),
      body: JSON.stringify(body),
      signal: input.signal,
    });
    return await this.#readChatStream(response, input);
    } catch (error) {
      if (input.signal?.aborted || !(error instanceof TypeError || error instanceof GatewayProtocolError || error instanceof SyntaxError)) throw error;
      return this.#recoverChat(input.botId, requestId, input.signal, error);
    }
  }

  /** Reattach to an admitted chat without submitting another message. */
  async resumeChat(input: Pick<GatewayChatInput, 'botId' | 'signal' | 'onDelta' | 'onSegment' | 'onToolStatus'> & { requestId: string }): Promise<BotChatResponse> {
    const path = `/api/bots/${encodeURIComponent(input.botId)}/chat-result/${encodeURIComponent(input.requestId)}?stream=1`;
    try {
      const response = await this.#fetch(this.#url(path), {
        method: 'GET', headers: this.#headers({ accept: 'text/event-stream' }), signal: input.signal,
      });
      return await this.#readChatStream(response, input);
    } catch (error) {
      if (input.signal?.aborted || !this.#recoverableStreamError(error)) throw error;
      return this.#recoverChat(input.botId, input.requestId, input.signal, error);
    }
  }

  async #readChatStream(response: Response, input: Pick<GatewayChatInput, 'onDelta' | 'onSegment' | 'onToolStatus'>): Promise<BotChatResponse> {
    if (!response.ok) throw await this.#responseError(response);
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
    if (!contentType.includes('text/event-stream') || !response.body) {
      throw new GatewayProtocolError('chat stream did not return text/event-stream');
    }
    const reader = response.body.getReader();
    const decode = sseDecoder();
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        buffer += decode(value, done);
        let boundary: number;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const message = this.#parseFrame(frame);
          if (!message?.event) continue;
          const data = this.#parseData(message.data);
          if (message.event === 'reply.delta') {
            if (!isBotChatDelta(data)) throw new GatewayProtocolError('invalid chat delta frame');
            input.onDelta?.(data);
            continue;
          }
          if (message.event === 'reply.segment') {
            if (!isBotChatDelta(data) || !isRecord(data) || typeof data.segmentId !== 'string'
              || !Array.isArray(data.toolNames) || !data.toolNames.every((name) => typeof name === 'string')
              || data.toolCalls !== undefined && (!Array.isArray(data.toolCalls) || !data.toolCalls.every((tool) =>
                isRecord(tool) && ['id', 'name', 'status'].every((key) => typeof tool[key] === 'string')))) {
              throw new GatewayProtocolError('invalid chat segment frame');
            }
            input.onSegment?.(data as unknown as BotChatSegment);
            continue;
          }
          if (message.event === 'reply.tool') {
            if (!isRecord(data) || !['botId', 'runId', 'toolCallId', 'name', 'status'].every((key) => typeof data[key] === 'string')) {
              throw new GatewayProtocolError('invalid chat tool frame');
            }
            input.onToolStatus?.(data as unknown as BotChatToolStatus);
            continue;
          }
          if (message.event === 'reply.completed') {
            if (!safeIsBotChatResponse(data)) throw new GatewayProtocolError('invalid chat completion frame');
            return data;
          }
          if (message.event === 'reply.failed') {
            if (!isBotChatFailure(data)) throw new GatewayProtocolError('invalid chat failure frame');
            throw new GatewayRequestError(502, data.error.code, data);
          }
          throw new GatewayProtocolError(`unexpected chat stream event: ${message.event}`);
        }
        if (done) break;
      }
      throw new GatewayProtocolError('chat stream ended without reply.completed');
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  async getChatResult(botId: string, requestId: string, signal?: AbortSignal): Promise<{ botId: string; runId: string; status: string; reply: string }> {
    return this.#json('GET', `/api/bots/${encodeURIComponent(botId)}/chat-result/${encodeURIComponent(requestId)}`, undefined, signal,
      (value): value is { botId: string; runId: string; status: string; reply: string } =>
        isRecord(value) && value.botId === botId && typeof value.runId === 'string' && !!value.runId
        && typeof value.status === 'string' && typeof value.reply === 'string');
  }

  async #recoverChat(botId: string, requestId: string, signal: AbortSignal | undefined, originalError: unknown): Promise<BotChatResponse> {
    const approvalDeadline = Date.now() + this.#approvalWaitMs;
    let attempt = 0;
    let pollFailures = 0;
    for (;;) {
      let result: { botId: string; runId: string; status: string; reply: string };
      try {
        result = await this.getChatResult(botId, requestId, signal);
        pollFailures = 0;
      } catch (error) {
        if (signal?.aborted) throw error;
        if (!this.#recoverablePollError(error) || pollFailures >= this.#maxRetries) throw originalError;
        await this.#delay(pollFailures++, signal);
        continue;
      }
      if (safeIsBotChatResponse(result)) return result;
      if (!['queued', 'running', 'cancelling', 'recovering', 'awaiting_approval'].includes(result.status)) {
        throw new GatewayRequestError(502, 'completion_failed', result);
      }
      // Human approval has no fixed response time, but the caller still gets a bounded wait.
      if (result.status === 'awaiting_approval') {
        if (Date.now() >= approvalDeadline) throw new GatewayRequestError(409, 'approval_wait_timeout', result);
      }
      await this.#delay(attempt++, signal);
    }
  }

  #recoverableStreamError(error: unknown): boolean {
    return error instanceof TypeError || error instanceof GatewayProtocolError || error instanceof SyntaxError;
  }

  #recoverablePollError(error: unknown): boolean {
    return this.#recoverableStreamError(error)
      || error instanceof GatewayRequestError && this.#retryable(error.status);
  }

  async getMessages(botId: string, signal?: AbortSignal): Promise<MessageRecord[]> {
    return this.#json('GET', `/api/bots/${encodeURIComponent(botId)}/messages`, undefined, signal,
      (value): value is MessageRecord[] => safeArrayOf(value, safeIsPublicMessage));
  }

  async sendMessage(input: { botId: string; message?: string; parts?: unknown[]; expectedHistoryRevision?: number; requestId?: string; idempotencyKey?: string; signal?: AbortSignal }): Promise<RunReference> {
    if (!input.botId || !input.message?.trim() && !input.parts?.length
      || input.expectedHistoryRevision !== undefined && (!Number.isSafeInteger(input.expectedHistoryRevision) || input.expectedHistoryRevision < 1)) {
      throw new TypeError('A Bot and non-empty message are required; an optional history revision must be positive.');
    }
    const requestId = input.requestId?.trim() || input.idempotencyKey?.trim() || globalThis.crypto.randomUUID();
    if (requestId.length > 200) throw new TypeError('Request ID must not exceed 200 characters.');
    const body = JSON.stringify({
      ...(input.message ? { message: input.message } : {}),
      ...(input.parts ? { parts: input.parts } : {}),
      requestId,
      ...(input.expectedHistoryRevision === undefined ? {} : { expectedHistoryRevision: input.expectedHistoryRevision }) });
    for (let attempt = 0; ; attempt += 1) {
      try {
        const response = await this.#fetch(this.#url(`/api/bots/${encodeURIComponent(input.botId)}/messages`), {
          method: 'POST',
          headers: this.#headers({ 'content-type': 'application/json', 'idempotency-key': requestId }),
          body,
          signal: input.signal,
        });
        if (response.ok) {
          const value: unknown = await response.json();
          if (!safeIsRunReference(value)) throw new GatewayProtocolError('invalid message admission response');
          return value;
        }
        const error = await this.#responseError(response);
        if (!this.#retryable(error.status) || attempt >= this.#maxRetries) throw error;
        await this.#delay(attempt, input.signal);
      } catch (error) {
        if (error instanceof GatewayRequestError || error instanceof GatewayProtocolError || input.signal?.aborted || attempt >= this.#maxRetries) throw error;
        await this.#delay(attempt, input.signal);
      }
    }
  }

  async getRun(runId: string, signal?: AbortSignal): Promise<PublicRun> {
    return this.#json('GET', `/api/runs/${encodeURIComponent(runId)}`, undefined, signal, safeIsPublicRun);
  }

  async stopRun(runId: string, signal?: AbortSignal): Promise<StopRunResponse> {
    return this.#json('POST', `/api/runs/${encodeURIComponent(runId)}/stop`, {}, signal, safeIsStopRunResponse);
  }

  async *events(botId: string, options: { cursor?: string; signal?: AbortSignal } = {}): AsyncGenerator<PublicEvent> {
    let cursor = options.cursor;
    let lastEpoch: string | undefined;
    let lastId = -1;
    if (cursor) {
      const parsed = safeParseEventCursor(cursor);
      if (!parsed) throw new TypeError('SSE cursor must use the data_epoch:event_id format.');
      lastEpoch = parsed.dataEpoch;
      lastId = parsed.eventId;
    }
    let attempt = 0;
    while (!options.signal?.aborted) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const headers = this.#headers({ accept: 'text/event-stream', ...(cursor ? { 'last-event-id': cursor } : {}) });
        const response = await this.#fetch(this.#url(`/api/bots/${encodeURIComponent(botId)}/events`), { headers, signal: options.signal });
        if (!response.ok || !response.body) throw await this.#responseError(response);
        reader = response.body.getReader();
        const decode = sseDecoder();
        let buffer = '';
        while (!options.signal?.aborted) {
          const { value, done } = await reader.read();
          buffer += decode(value, done);
          let boundary: number;
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const message = this.#parseFrame(frame);
            if (!message) continue;
            if (message.event === 'reset') {
              const details = this.#parseData(message.data);
              if (!safeIsSseResetPayload(details)) throw new GatewayProtocolError('invalid reset frame');
              throw new GatewayCursorResetError(details);
            }
            if (message.event === 'authorization_revoked') {
              if (!safeIsSseAuthorizationRevokedPayload(this.#parseData(message.data))) {
                throw new GatewayProtocolError('invalid authorization revocation frame');
              }
              return;
            }
            if (!message.data) continue;
            const data = this.#parseData(message.data);
            if (message.event === 'cursor') {
              const frameCursor = message.id ? safeParseEventCursor(message.id) : undefined;
              if (!safeIsEventCursor(data) || !frameCursor
                || frameCursor.dataEpoch !== data.dataEpoch || frameCursor.eventId !== data.eventId) {
                throw new GatewayProtocolError('invalid cursor frame');
              }
              attempt = 0;
              cursor = message.id;
              lastEpoch = data.dataEpoch;
              continue;
            }
            if (!message.event || !message.id || !safeIsPublicEvent(data)) {
              throw new GatewayProtocolError('invalid event frame');
            }
            const event = data;
            const frameCursor = safeParseEventCursor(message.id);
            if (!frameCursor || message.event !== event.type
              || frameCursor.dataEpoch !== event.dataEpoch || frameCursor.eventId !== event.id) {
              throw new GatewayProtocolError('event frame identity does not match its payload');
            }
            cursor = message.id;
            if (lastEpoch !== event.dataEpoch) {
              lastEpoch = event.dataEpoch;
              lastId = -1;
            }
            if (event.id <= lastId) continue;
            lastId = event.id;
            attempt = 0;
            yield event;
          }
          if (done) break;
        }
      } catch (error) {
        if (options.signal?.aborted || error instanceof GatewayProtocolError || error instanceof GatewayCursorResetError) throw error;
        if (error instanceof GatewayRequestError && (!this.#retryable(error.status) || attempt >= this.#maxRetries)) throw error;
      } finally {
        if (reader) await reader.cancel().catch(() => undefined);
      }
      if (options.signal?.aborted) return;
      await this.#delay(attempt++, options.signal);
    }
  }

  async #json<T>(method: string, path: string, body: unknown, signal: AbortSignal | undefined,
    validate: (value: unknown) => value is T): Promise<T> {
    const response = await this.#fetch(this.#url(path), {
      method,
      headers: this.#headers(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    });
    if (!response.ok) throw await this.#responseError(response);
    const value: unknown = await response.json();
    if (!validate(value)) throw new GatewayProtocolError(`invalid JSON response for ${method} ${path}`);
    return value;
  }

  #url(path: string): string { return `${this.#baseUrl}${path}`; }
  #headers(extra: Record<string, string>): HeadersInit { return { authorization: `Bearer ${this.#apiKey}`, ...extra }; }
  #retryable(status: number): boolean { return status === 429 || status === 502 || status === 503 || status === 504; }

  async #responseError(response: Response): Promise<GatewayRequestError> {
    let data: unknown;
    try { data = await response.json(); } catch { data = undefined; }
    const value = data && typeof data === 'object' ? data as Record<string, unknown> : {};
    if (response.status === 409 && value.error === 'event_cursor_expired') return new GatewayCursorResetError(data);
    const nested = value.error && typeof value.error === 'object' ? value.error as Record<string, unknown> : undefined;
    const code = typeof value.error === 'string' ? value.error : typeof nested?.code === 'string' ? nested.code : 'request_failed';
    return new GatewayRequestError(response.status, code, data);
  }

  async #delay(attempt: number, signal?: AbortSignal): Promise<void> {
    const delay = Math.min(this.#maxDelayMs, this.#baseDelayMs * (2 ** Math.min(attempt, 8)));
    if (delay === 0) return;
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, delay);
      const abort = () => { clearTimeout(timer); reject(signal?.reason); };
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  #parseFrame(frame: string): { id?: string; event?: string; data: string } | undefined {
    let id: string | undefined, event: string | undefined;
    const data: string[] = [];
    for (const line of frame.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const separator = line.indexOf(':');
      const field = separator < 0 ? line : line.slice(0, separator);
      const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
      if (field === 'id' && !value.includes('\0')) id = value;
      else if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    return id || event || data.length ? { ...(id ? { id } : {}), ...(event ? { event } : {}), data: data.join('\n') } : undefined;
  }

  #parseData(data: string): unknown {
    try { return JSON.parse(data); } catch { return undefined; }
  }
}

// A CR is already a line break. Suppress a paired LF even across reads.
function sseDecoder() {
  const decoder = new TextDecoder();
  let afterCR = false;
  return (bytes: Uint8Array | undefined, done: boolean): string => {
    let text = decoder.decode(bytes, { stream: !done });
    if (!text) return '';
    if (afterCR && text.startsWith('\n')) text = text.slice(1);
    afterCR = text.endsWith('\r');
    return text.replace(/\r\n?/g, '\n');
  };
}

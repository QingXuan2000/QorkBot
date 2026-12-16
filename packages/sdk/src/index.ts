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
  type EventCursor,
  type PublicMessage,
  type PublicEvent,
  type PublicRun,
  type RunReference,
  type StopRunResponse,
  type BotChatResponse,
} from '@qorkbot/gateway-contracts';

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
}

export type MessageRecord = PublicMessage;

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

  constructor(options: GatewayClientOptions) {
    const baseUrl = options.baseUrl.trim();
    const apiKey = options.apiKey.trim();
    if (!baseUrl || !apiKey) throw new TypeError('Gateway baseUrl and API key are required.');
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new TypeError('Gateway baseUrl must use HTTP or HTTPS.');
    this.#baseUrl = parsed.toString().replace(/\/$/, '');
    this.#apiKey = apiKey;
    this.#fetch = options.fetch ?? fetch;
    this.#maxRetries = options.retry?.maxRetries ?? 2;
    this.#baseDelayMs = options.retry?.baseDelayMs ?? 250;
    this.#maxDelayMs = options.retry?.maxDelayMs ?? 4_000;
    if (!Number.isSafeInteger(this.#maxRetries) || this.#maxRetries < 0 || this.#maxRetries > 8
      || !Number.isSafeInteger(this.#baseDelayMs) || this.#baseDelayMs < 0
      || !Number.isSafeInteger(this.#maxDelayMs) || this.#maxDelayMs < this.#baseDelayMs) {
      throw new RangeError('Gateway retry settings are out of range.');
    }
  }

  async listBots(signal?: AbortSignal): Promise<PublicBot[]> {
    return this.#json('GET', '/api/bots', undefined, signal, (value): value is PublicBot[] => safeArrayOf(value, safeIsPublicBot));
  }

  async getBot(botId: string, signal?: AbortSignal): Promise<PublicBot> {
    return this.#json('GET', `/api/bots/${encodeURIComponent(botId)}`, undefined, signal, safeIsPublicBot);
  }

  async chat(input: { botId: string; message: string; requestId?: string; signal?: AbortSignal }): Promise<BotChatResponse> {
    if (!input.botId || !input.message.trim()) throw new TypeError('A Bot and non-empty message are required.');
    const requestId = input.requestId?.trim() || globalThis.crypto.randomUUID();
    if (requestId.length > 200) throw new TypeError('Request ID must not exceed 200 characters.');
    return this.#json('POST', `/api/bots/${encodeURIComponent(input.botId)}/chat`, {
      message: input.message, requestId,
    }, input.signal, safeIsBotChatResponse);
  }

  async getMessages(botId: string, signal?: AbortSignal): Promise<MessageRecord[]> {
    return this.#json('GET', `/api/bots/${encodeURIComponent(botId)}/messages`, undefined, signal,
      (value): value is MessageRecord[] => safeArrayOf(value, safeIsPublicMessage));
  }

  async sendMessage(input: { botId: string; message: string; expectedHistoryRevision?: number; requestId?: string; idempotencyKey?: string; signal?: AbortSignal }): Promise<RunReference> {
    if (!input.botId || !input.message.trim()
      || input.expectedHistoryRevision !== undefined && (!Number.isSafeInteger(input.expectedHistoryRevision) || input.expectedHistoryRevision < 1)) {
      throw new TypeError('A Bot and non-empty message are required; an optional history revision must be positive.');
    }
    const requestId = input.requestId?.trim() || input.idempotencyKey?.trim() || globalThis.crypto.randomUUID();
    if (requestId.length > 200) throw new TypeError('Request ID must not exceed 200 characters.');
    const body = JSON.stringify({ message: input.message, requestId,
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
        attempt = 0;
        reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!options.signal?.aborted) {
          const { value, done } = await reader.read();
          buffer += decoder.decode(value, { stream: !done }).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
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
            yield event;
          }
          if (done) break;
        }
        await reader.cancel();
      } catch (error) {
        if (error instanceof GatewayCursorResetError || error instanceof GatewayRequestError
          || error instanceof GatewayProtocolError || options.signal?.aborted) throw error;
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
    return new GatewayRequestError(response.status, typeof value.error === 'string' ? value.error : 'request_failed', data);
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

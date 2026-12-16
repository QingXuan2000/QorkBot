import { ModelEventSchema, ModelRequestSchema, type ModelError, type ModelEvent, type JsonValue, type ModelRequest } from './protocol/index.js';

export interface ProviderStateContinuation { payload: JsonValue; historyMessageCount: number; }

export interface CanonicalModelAdapter {
  readonly id: string;
  readonly version: string;
  stream(request: ModelRequest, signal?: AbortSignal, providerState?: ProviderStateContinuation): AsyncIterable<ModelEvent>;
}

export class ModelAdapterRegistry {
  readonly #adapters = new Map<string, (credentialRef?: string | null, baseUrl?: string) => CanonicalModelAdapter>();

  constructor(adapters: CanonicalModelAdapter[] = []) {
    for (const adapter of adapters) this.register(adapter);
  }

  register(adapter: CanonicalModelAdapter, asId = adapter.id): void {
    if (!adapter.id.trim() || !adapter.version.trim() || !asId.trim()) throw new Error('Model adapter id and version are required.');
    if (this.#adapters.has(asId)) throw new Error('A model adapter is already registered: ' + asId);
    this.#adapters.set(asId, () => adapter);
  }

  replace(adapter: CanonicalModelAdapter, asId = adapter.id): void {
    if (!adapter.id.trim() || !adapter.version.trim() || !asId.trim()) throw new Error('Model adapter id and version are required.');
    this.#adapters.set(asId, () => adapter);
  }

  registerFactory(id: string, factory: (credentialRef?: string | null, baseUrl?: string) => CanonicalModelAdapter): void {
    if (!id.trim() || this.#adapters.has(id)) throw new Error('A model adapter is already registered: ' + id);
    this.#adapters.set(id, factory);
  }

  resolve(id: string, credentialRef?: string | null, baseUrl?: string): CanonicalModelAdapter {
    const factory = this.#adapters.get(id);
    if (!factory) throw new Error('Model adapter is not registered: ' + id);
    return factory(credentialRef,baseUrl);
  }

  has(id: string): boolean { return this.#adapters.has(id); }

  list(): Array<{ id: string; version: string }> {
    return [...this.#adapters.keys()].map((id) => ({ id, version: 'factory' }));
  }
}

export class ModelGatewayService {
  constructor(private readonly adapter: CanonicalModelAdapter) {}

  get adapterId(): string { return this.adapter.id + '@' + this.adapter.version; }

  invoke(request: ModelRequest, signal?: AbortSignal, providerState?: ProviderStateContinuation): AsyncIterable<ModelEvent> {
    const canonical = ModelRequestSchema.parse(request);
    return this.#stream(canonical, signal, providerState);
  }

  async *#stream(request: ModelRequest, signal?: AbortSignal, providerState?: ProviderStateContinuation): AsyncIterable<ModelEvent> {
    let expectedSequence = 1;
    let terminal: ModelEvent | undefined;
    try {
      for await (const raw of this.adapter.stream(request, signal, providerState)) {
        signal?.throwIfAborted();
        const event = ModelEventSchema.parse(raw);
        if (terminal) throw new Error('Model adapter emitted an event after the terminal event.');
        if (event.invocationId !== request.invocationId || event.sequence !== expectedSequence) {
          throw new Error('Model adapter emitted an invalid invocation id or sequence.');
        }
        if (event.type === 'response.completed' && (
          event.response.requestId !== request.requestId
          || event.response.invocationId !== request.invocationId
          || event.response.model !== request.model
        )) throw new Error('Model adapter response identity does not match its request.');
        expectedSequence += 1;
        if (event.type === 'response.completed' || event.type === 'response.failed' || event.type === 'response.cancelled') {
          terminal = event;
        } else {
          yield event;
        }
      }
      if (terminal) {
        yield terminal;
      } else {
        yield this.#terminal(request, expectedSequence, {
          type: 'response.failed',
          error: {
            category: 'stream_interrupted',
            code: 'missing_terminal_event',
            message: 'The model adapter stream ended without a terminal event.',
            retryable: false,
          },
        });
      }
    } catch (error) {
      if (signal?.aborted) {
        yield this.#terminal(request, terminal?.sequence ?? expectedSequence, { type: 'response.cancelled' });
        return;
      }
      const transport = error && typeof error === 'object' && 'name' in error && error.name === 'HttpSseTransportError'
        && 'statusCode' in error && Number.isSafeInteger(error.statusCode) && Number(error.statusCode) >= 100 && Number(error.statusCode) <= 599
        ? Number(error.statusCode) : undefined;
      const retryAfterMs = error && typeof error === 'object' && 'retryAfterMs' in error
        && Number.isSafeInteger(error.retryAfterMs) && Number(error.retryAfterMs) >= 0 && Number(error.retryAfterMs) <= 3_600_000
        ? Number(error.retryAfterMs) : undefined;
      const modelError: ModelError = transport === undefined ? {
        category: 'unknown', code: 'invalid_adapter_output',
        message: error instanceof Error ? error.message : 'Model adapter failed.', retryable: false,
      } : {
        category: transport === 401 || transport === 403 ? 'authentication'
          : transport === 402 ? 'billing'
          : transport === 429 ? 'rate_limit'
            : transport >= 400 && transport < 500 ? 'invalid_request'
              : transport >= 500 ? 'provider_unavailable' : 'transport',
        code: `http_${transport}`,
        message: `Provider returned HTTP ${transport}.`,
        retryable: transport === 429 || transport >= 500,
        upstreamStatus: transport,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      };
      yield this.#terminal(request, terminal?.sequence ?? expectedSequence, { type: 'response.failed', error: modelError });
    }
  }

  #terminal(
    request: ModelRequest,
    sequence: number,
    event: Record<string, unknown>,
  ): ModelEvent {
    return ModelEventSchema.parse({ ...event, invocationId: request.invocationId, sequence, timestamp: Date.now() });
  }
}

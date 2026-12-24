type Pending = {
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
  stream?: ReadableStreamDefaultController<Uint8Array>;
  cleanup: () => void;
};

/** Fetch compatible transport for the Gateway's authenticated WebSocket session. */
export class GatewayWebSocketTransport {
  private socket?: WebSocket;
  private connecting?: Promise<WebSocket>;
  private pending = new Map<string, Pending>();
  private idle?: ReturnType<typeof setTimeout>;
  private readonly url: string;

  constructor(baseUrl: string, private readonly apiKey: string) {
    const url = new URL(baseUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = '/api/ws';
    url.search = '';
    url.hash = '';
    this.url = url.toString();
  }

  private connect(): Promise<WebSocket> {
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve(this.socket);
    if (this.connecting) return this.connecting;
    const socket = new WebSocket(this.url);
    const connection = new Promise<WebSocket>((resolve, reject) => {
      const timeout = setTimeout(() => { reject(new Error('Gateway WebSocket authentication timed out.')); socket.close(); }, 10_000);
      socket.onopen = () => socket.send(JSON.stringify({ type: 'authenticate', apiKey: this.apiKey }));
      socket.onmessage = event => {
        let frame: Record<string, unknown>;
        try { frame = JSON.parse(String(event.data)) as Record<string, unknown>; }
        catch { socket.close(1002, 'Invalid frame'); return; }
        if (frame.type === 'authenticated') {
          clearTimeout(timeout);
          this.socket = socket;
          if (this.connecting === connection) this.connecting = undefined;
          resolve(socket);
          return;
        }
        if (typeof frame.id !== 'string') return;
        const item = this.pending.get(frame.id);
        if (!item) return;
        if (frame.type === 'response' && typeof frame.status === 'number') {
          const status = frame.status;
          if (status === 204 || status === 304) {
            item.resolve(new Response(null, { status }));
          } else {
            const stream = new ReadableStream<Uint8Array>({
              start: controller => { item.stream = controller; },
              cancel: () => { this.cancel(frame.id as string); },
            });
            item.resolve(new Response(stream, {
              status, headers: { 'content-type': typeof frame.contentType === 'string' ? frame.contentType : 'application/json' },
            }));
          }
        } else if (frame.type === 'data' && typeof frame.data === 'string') {
          item.stream?.enqueue(new TextEncoder().encode(frame.data));
        } else if (frame.type === 'end') {
          item.stream?.close();
          this.finish(frame.id);
        } else if (frame.type === 'error') {
          const error = new Error('Gateway WebSocket request failed.');
          item.stream?.error(error);
          item.reject(error);
          this.finish(frame.id);
        }
      };
      socket.onclose = event => {
        clearTimeout(timeout);
        const wasActive = this.socket === socket;
        if (wasActive) this.socket = undefined;
        if (this.connecting === connection) this.connecting = undefined;
        const error = new TypeError(event.reason === 'Unauthorized' ? 'Gateway authentication failed.' : 'Gateway WebSocket disconnected.');
        reject(error);
        if (!wasActive) return;
        for (const [id, item] of this.pending) {
          item.stream?.error(error);
          item.reject(error);
          item.cleanup();
          this.pending.delete(id);
        }
      };
      socket.onerror = () => { /* The close event handles pending requests. */ };
    });
    this.connecting = connection;
    return connection;
  }

  private finish(id: string) {
    const item = this.pending.get(id);
    item?.cleanup();
    this.pending.delete(id);
    if (!this.pending.size) {
      clearTimeout(this.idle);
      this.idle = setTimeout(() => { if (!this.pending.size) this.socket?.close(); }, 30_000);
    }
  }

  private cancel(id: string) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: 'cancel', id }));
    this.finish(id);
  }

  readonly fetch: typeof fetch = async (input, init = {}) => {
    const signal = init.signal;
    if (signal?.aborted) throw signal.reason;
    const socket = await this.connect();
    if (signal?.aborted) throw signal.reason;
    clearTimeout(this.idle);
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init.headers);
    const id = globalThis.crypto.randomUUID();
    return new Promise<Response>((resolve, reject) => {
      const abort = () => {
        const error = new Error('Gateway request aborted.');
        this.pending.get(id)?.stream?.error(error);
        reject(signal?.reason ?? error);
        this.cancel(id);
      };
      this.pending.set(id, { resolve, reject, cleanup: () => signal?.removeEventListener('abort', abort) });
      signal?.addEventListener('abort', abort, { once: true });
      socket.send(JSON.stringify({
        type: 'request', id, method: init.method ?? 'GET', path: url.pathname + url.search,
        ...(typeof init.body === 'string' ? { body: init.body } : {}),
        ...(headers.has('last-event-id') ? { cursor: headers.get('last-event-id') } : {}),
      }));
    });
  };
}

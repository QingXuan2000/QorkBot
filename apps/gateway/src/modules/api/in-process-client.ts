import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';

export interface ClientDispatchRequest {
  method: string;
  path: string;
  authorization: string;
  body?: string;
  cursor?: string;
  signal: AbortSignal;
}

// Adapt the same authorized client dispatcher to an in-process stream. No
// listener, socket, or second authentication credential is needed.
class LocalResponse extends EventEmitter {
  readonly stream = new PassThrough();
  headersSent = false;
  destroyed = false;
  writableEnded = false;
  statusCode = 200;
  headers: Record<string, string> = {};
  constructor(private readonly ready: () => void) {
    super();
    this.stream.on('drain', () => this.emit('drain'));
    this.stream.on('finish', () => this.emit('finish'));
    this.stream.on('close', () => { this.destroyed = true; this.emit('close'); });
  }
  writeHead(status: number, headers: Record<string, string> = {}) {
    if (this.headersSent) return this;
    this.statusCode = status;
    this.headers = headers;
    this.headersSent = true;
    this.ready();
    return this;
  }
  flushHeaders() { if (!this.headersSent) this.writeHead(200); }
  write(chunk: string) {
    this.flushHeaders();
    return this.stream.write(chunk);
  }
  end(chunk?: string) {
    this.flushHeaders();
    this.writableEnded = true;
    this.stream.end(chunk);
  }
  destroy() { this.destroyed = true; this.stream.destroy(); }
}

export function dispatchInProcess(
  input: ClientDispatchRequest,
  handle: (request: ClientRequest, response: ClientResponse) => Promise<void>,
) {
  const request = Object.assign(Readable.from(input.body === undefined ? [] : [input.body]), {
    method: input.method, url: input.path,
    headers: {
      authorization: input.authorization,
      ...(input.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(input.cursor === undefined ? {} : { 'last-event-id': input.cursor }),
    },
  });
  let resolveReady!: () => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const response = new LocalResponse(resolveReady);
  const abort = () => { response.destroy(); request.destroy(); rejectReady(input.signal.reason); };
  input.signal.addEventListener('abort', abort, { once: true });
  if (input.signal.aborted) abort();
  void handle(request, response)
    .catch((error: unknown) => {
      if (!response.headersSent) rejectReady(error);
      response.destroy();
    }).finally(() => input.signal.removeEventListener('abort', abort));
  return ready.then(() => ({
    status: response.statusCode,
    contentType: response.headers['content-type'],
    body: response.stream,
  }));
}
import type { ClientRequest, ClientResponse } from './client-transport.js';

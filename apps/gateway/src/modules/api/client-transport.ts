import type { EventEmitter } from 'node:events';
import type { IncomingHttpHeaders } from 'node:http';

/** The common request/response boundary for HTTP and in-process clients. */
export interface ClientRequest extends AsyncIterable<Uint8Array | string> {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
}

export interface ClientResponse extends Pick<EventEmitter, 'on' | 'once' | 'off'> {
  readonly headersSent: boolean;
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
  writeHead(status: number, headers: Record<string, string>): unknown;
  flushHeaders(): void;
  write(chunk: string): boolean;
  end(chunk?: string): unknown;
  destroy(): unknown;
}

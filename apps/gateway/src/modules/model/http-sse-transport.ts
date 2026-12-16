export interface HttpSseRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  signal?: AbortSignal;
}
export interface HttpSseTransport {
  stream(request: HttpSseRequest): AsyncIterable<string>;
}

export class HttpSseTransportError extends Error {
  constructor(readonly statusCode: number, readonly code: 'upstream_http_error' | 'missing_stream_body', readonly retryAfterMs?: number) {
    super(code === 'upstream_http_error'
      ? `Provider returned HTTP ${statusCode}.`
      : `Provider returned HTTP ${statusCode} without an SSE response body.`);
    this.name = 'HttpSseTransportError';
  }
}

export class FetchHttpSseTransport implements HttpSseTransport {
  constructor(private readonly fetcher: typeof fetch = fetch, private readonly maxFrameBytes = 1_048_576) {}

  async *stream(request: HttpSseRequest): AsyncIterable<string> {
    const response = await this.fetcher(request.url, {
      method: 'POST',
      redirect: 'error',
      headers: { ...request.headers, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(request.body),
      signal: request.signal,
    });
    if (!response.ok) {
      // Discard unread error bodies without delaying failure delivery on a slow peer.
      void response.body?.cancel().catch(() => undefined);
      const retryAfter = response.headers.get('retry-after');
      let retryAfterMs: number | undefined;
      if (retryAfter !== null) {
        const seconds = Number(retryAfter);
        const parsed = Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : Date.parse(retryAfter) - Date.now();
        if (Number.isFinite(parsed) && parsed >= 0) retryAfterMs = Math.min(3_600_000, Math.ceil(parsed));
      }
      throw new HttpSseTransportError(response.status, 'upstream_http_error', retryAfterMs);
    }
    if (!response.body) throw new HttpSseTransportError(response.status, 'missing_stream_body');
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const fragments: string[] = [];
    let frameBytes = 0;
    let lineEnded = false;
    let pendingCarriageReturn = false;
    let reachedEnd = false;
    try {
      while (true) {
        request.signal?.throwIfAborted();
        const { done, value } = await reader.read();
        let decoded = decoder.decode(value, { stream: !done });
        // A CR terminates a line immediately, even if the optional LF arrives later.
        if (decoded.length) {
          const skipLF = pendingCarriageReturn && decoded.startsWith('\n');
          pendingCarriageReturn = decoded.endsWith('\r');
          if (skipLF) decoded = decoded.slice(1);
          decoded = decoded.replace(/\r\n?/g, '\n');
        }
        // Scan only new characters. A trailing LF may be half of the frame delimiter.
        let offset = 0;
        while (offset < decoded.length) {
          const lf = decoded.indexOf('\n', offset);
          if ((lineEnded || !fragments.length) && lf === offset) {
            const frame = fragments.join('');
            fragments.length = 0;
            frameBytes = 0;
            lineEnded = false;
            offset++;
            const payload = frame.split('\n').filter(line => line.startsWith('data:'))
              .map(line => line.slice(5).trim()).join('\n');
            if (payload) yield payload;
            continue;
          }
          const part = decoded.slice(offset, lf < 0 ? decoded.length : lf);
          frameBytes += (lineEnded ? 1 : 0) + Buffer.byteLength(part, 'utf8');
          if (frameBytes > this.maxFrameBytes) throw new Error('HTTP SSE frame exceeds the configured limit.');
          if (lineEnded) fragments.push('\n');
          if (part) fragments.push(part);
          lineEnded = lf >= 0;
          if (lf < 0) break;
          offset = lf + 1;
        }
        if (done) {
          reachedEnd = true;
          break;
        }
      }
      if (fragments.join('').trim()) throw new Error('HTTP SSE stream ended with an incomplete SSE frame.');
    } finally {
      if (!reachedEnd) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}

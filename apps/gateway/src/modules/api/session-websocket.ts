import type { IncomingMessage, Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import type { ClientDispatchRequest } from './in-process-client.js';
import type { Readable } from 'node:stream';

// Only the public client API is available over this connection.
function allowed(method: string, path: string): boolean {
  if (!/^\/api\/[A-Za-z0-9_%./-]+(?:\?[A-Za-z0-9_%=&.-]*)?$/.test(path)
    || path.includes('..') || /%(?:2e|2f|5c|25)/i.test(path)) return false;
  const route = path.split('?')[0]!;
  if (method === 'GET') return /^\/api\/(?:bots(?:\/[^/]+(?:\/(?:messages|runs|events|context-usage|approvals|chat-result\/[^/]+))?)?|runs\/[^/]+|status|capabilities)$/.test(route);
  if (method === 'POST') return /^\/api\/(?:bots\/[^/]+\/(?:chat|messages|approvals\/[^/]+)|runs\/[^/]+\/stop)$/.test(route);
  return false;
}

export function attachSessionWebSocket(
  server: Server,
  authenticate: (request: IncomingMessage) => void,
  dispatch: (request: ClientDispatchRequest) => Promise<{ status: number; contentType: string | undefined; body: Readable }>,
) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024, perMessageDeflate: false });
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/api/ws') { socket.destroy(); return; }
    sockets.handleUpgrade(request, socket, head, ws => sockets.emit('connection', ws, request));
  });
  sockets.on('connection', (ws, request) => {
    let authorization: string | undefined;
    const pending = new Map<string, AbortController>();
    const timeout = setTimeout(() => ws.close(1008, 'Authentication required'), 5_000);
    timeout.unref();
    const send = (frame: unknown, signal?: AbortSignal): Promise<void> => {
      if (ws.readyState !== WebSocket.OPEN || signal?.aborted) return Promise.reject(new Error('socket_closed'));
      const payload = JSON.stringify(frame);
      if (ws.bufferedAmount + Buffer.byteLength(payload) > 8 * 1024 * 1024) {
        ws.close(1013, 'Backpressure');
        return Promise.reject(new Error('socket_backpressure'));
      }
      return new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          if (error) reject(error); else resolve();
        };
        const abort = () => finish(new Error('request_aborted'));
        const timer = setTimeout(() => {
          finish(new Error('socket_send_timeout'));
          ws.terminate();
        }, 30_000);
        timer.unref();
        signal?.addEventListener('abort', abort, { once: true });
        try { ws.send(payload, error => finish(error)); }
        catch (error) { finish(error instanceof Error ? error : new Error('socket_send_failed')); }
      });
    };
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearTimeout(timeout);
      for (const controller of pending.values()) controller.abort();
      pending.clear();
    });
    ws.on('message', raw => {
      let frame: Record<string, unknown>;
      try {
        const value: unknown = JSON.parse(raw.toString());
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
        frame = value as Record<string, unknown>;
      } catch { ws.close(1008, 'Invalid frame'); return; }
      if (!authorization) {
        if (frame.type !== 'authenticate' || typeof frame.apiKey !== 'string') { ws.close(1008, 'Unauthorized'); return; }
        try {
          request.headers.authorization = 'Bearer ' + frame.apiKey;
          authenticate(request);
          authorization = request.headers.authorization;
          clearTimeout(timeout);
          void send({ type: 'authenticated' }).catch(() => ws.terminate());
        } catch { ws.close(1008, 'Unauthorized'); }
        return;
      }
      if (frame.type === 'cancel' && typeof frame.id === 'string') { pending.get(frame.id)?.abort(); return; }
      if (frame.type !== 'request' || typeof frame.id !== 'string' || frame.id.length > 128
        || typeof frame.method !== 'string' || typeof frame.path !== 'string'
        || !allowed(frame.method, frame.path) || pending.has(frame.id) || pending.size >= 32
        || (frame.body !== undefined && typeof frame.body !== 'string')
        || (frame.cursor !== undefined && typeof frame.cursor !== 'string')) {
        ws.close(1008, 'Invalid request'); return;
      }
      const id = frame.id;
      const controller = new AbortController();
      pending.set(id, controller);
      void (async () => {
        let body: Readable | undefined;
        try {
          const response = await dispatch({
            method: String(frame.method), path: String(frame.path), authorization: authorization!,
            signal: controller.signal,
            ...(typeof frame.body === 'string' ? { body: frame.body } : {}),
            ...(typeof frame.cursor === 'string' ? { cursor: frame.cursor } : {}),
          });
          body = response.body;
          await send({ type: 'response', id, status: response.status, contentType: response.contentType }, controller.signal);
          const decoder = new TextDecoder();
          for await (const chunk of response.body) {
            const bytes = chunk as Uint8Array;
            for (let offset = 0; offset < bytes.byteLength; offset += 64 * 1024) {
              const data = decoder.decode(bytes.subarray(offset, offset + 64 * 1024), { stream: true });
              if (data) await send({ type: 'data', id, data }, controller.signal);
            }
          }
          const tail = decoder.decode();
          if (tail) await send({ type: 'data', id, data: tail }, controller.signal);
          await send({ type: 'end', id }, controller.signal);
        } catch {
          if (!controller.signal.aborted) {
            await send({ type: 'error', id, code: 'transport_error', reference: randomUUID() }, controller.signal).catch(() => {});
          }
        } finally { body?.destroy(); pending.delete(id); }
      })();
    });
  });
  return { close() { for (const ws of sockets.clients) ws.terminate(); sockets.close(); } };
}

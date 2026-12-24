import { createConnection } from 'node:net';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const ADMIN_TIMEOUT_MS = 30_000;
const BRIDGE_TOKEN_HEADER = 'x-qorkbot-bridge-token';
const BRIDGE_TOKEN_ENV = 'QORKBOT_ADMIN_BRIDGE_TOKEN';
const defaultBridgeToken = randomUUID();

type BridgeMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type AdminEnvironment = Record<string, string | undefined>;

const allowedRoutes: Array<{ methods: BridgeMethod[]; pattern: RegExp }> = [
  { methods: ['GET', 'POST'], pattern: /^\/api\/bots$/ },
  { methods: ['GET'], pattern: /^\/api\/permission-tools$/ },
  { methods: ['GET', 'PATCH'], pattern: /^\/api\/permission-defaults$/ },
  { methods: ['GET', 'PATCH'], pattern: /^\/api\/settings\/tool-mode$/ },
  { methods: ['GET', 'PATCH', 'DELETE'], pattern: /^\/api\/bots\/[^/]+$/ },
  { methods: ['GET', 'PATCH'], pattern: /^\/api\/bots\/[^/]+\/(?:permissions|heartbeat)$/ },
  { methods: ['POST'], pattern: /^\/api\/bots\/[^/]+\/(?:reset|pause|resume|workspace\/clear)$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/bots\/[^/]+\/(?:memory|jobs)$/ },
  { methods: ['PATCH', 'DELETE'], pattern: /^\/api\/bots\/[^/]+\/memory\/[^/]+$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/global\/memory$/ },
  { methods: ['PATCH', 'DELETE'], pattern: /^\/api\/global\/memory\/[^/]+$/ },
  { methods: ['GET'], pattern: /^\/api\/jobs$/ },
  { methods: ['GET', 'PATCH'], pattern: /^\/api\/jobs\/[^/]+$/ },
  { methods: ['POST'], pattern: /^\/api\/jobs\/[^/]+\/(?:pause|resume|delete|run)$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/api-keys$/ },
  { methods: ['DELETE'], pattern: /^\/api\/api-keys\/[^/]+(?:\/remove)?$/ },
  { methods: ['GET'], pattern: /^\/api\/audit$/ },
  { methods: ['GET'], pattern: /^\/api\/secrets$/ },
  { methods: ['PUT', 'DELETE'], pattern: /^\/api\/secrets\/[^/]+(?:\/remove)?$/ },
  { methods: ['GET'], pattern: /^\/api\/alerts(?:\?.*)?$/ },
  { methods: ['POST'], pattern: /^\/api\/alerts\/[^/]+\/acknowledge$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/ops(?:\/[A-Za-z0-9_./-]+)?(?:\?.*)?$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/model-gateway\/logical-models$/ },
  { methods: ['DELETE'], pattern: /^\/api\/model-gateway\/logical-models\/[^/]+$/ },
  { methods: ['GET', 'PUT'], pattern: /^\/api\/model-gateway\/logical-models\/[^/]+\/routing$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/model-gateway\/channels$/ },
  { methods: ['PATCH', 'DELETE'], pattern: /^\/api\/model-gateway\/channels\/[^/]+$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/model-gateway\/channel-models$/ },
  { methods: ['DELETE'], pattern: /^\/api\/model-gateway\/channel-models\/[^/]+$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/model-gateway\/channel-models\/[^/]+\/pricing$/ },
  { methods: ['GET'], pattern: /^\/api\/model-gateway\/budget$/ },
  { methods: ['GET'], pattern: /^\/api\/model-gateway\/usage(?:\?.*)?$/ },
  { methods: ['POST'], pattern: /^\/api\/model-gateway\/usage\/[^/]+\/reconcile$/ },
  { methods: ['GET', 'PATCH'], pattern: /^\/api\/plugins\/web-search\/settings$/ },
];

class BridgeError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) {
    super(message ?? code);
    this.name = 'BridgeError';
  }
}

function expandHome(path: string): string {
  if (path === '~') return homedir();
  return path.startsWith('~/') || path.startsWith('~\\') ? join(homedir(), path.slice(2)) : path;
}

export function resolveAdminSocketPath(environment: AdminEnvironment = process.env): string {
  const explicit = environment.QORKBOT_ADMIN_SOCKET?.trim();
  if (explicit) return resolve(expandHome(explicit));
  const dataDir = environment.QORKBOT_DATA_DIR?.trim();
  if (dataDir) return join(resolve(expandHome(dataDir)), 'admin', 'control.sock');
  return join(homedir(), '.local', 'share', 'qorkbot', 'dev', 'admin', 'control.sock');
}

/** Loopback is reachable by every local user, so the bridge also requires the
 * per-process token that only this dev server handed to its own bundle. */
export function resolveBridgeToken(environment: AdminEnvironment = process.env): string {
  return environment[BRIDGE_TOKEN_ENV]?.trim() || defaultBridgeToken;
}

function hasBridgeToken(request: IncomingMessage, token: string): boolean {
  const provided = request.headers[BRIDGE_TOKEN_HEADER];
  if (typeof provided !== 'string' || provided.length !== token.length) return false;
  return timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(token, 'utf8'));
}

function isLoopback(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function isLocalHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

function requestIsLocal(request: IncomingMessage): boolean {
  if (!isLoopback(request.socket.remoteAddress)) return false;
  const host = request.headers.host;
  if (!host) return false;
  let localOrigin: URL;
  try {
    localOrigin = new URL(`http://${host}`);
    if (!isLocalHostname(localOrigin.hostname)) return false;
  } catch { return false; }
  const origin = request.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).origin !== localOrigin.origin) return false;
    } catch {
      return false;
    }
  }
  // JSON is not a CORS-safelisted content type; cross-origin forms cannot send it.
  if (request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') return false;
  return true;
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_REQUEST_BYTES) throw new BridgeError(413, 'request_too_large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.end(JSON.stringify(value));
}

function bridgeStatus(code: string): number {
  if (code === 'invalid_request' || code === 'invalid_json') return 400;
  if (code === 'forbidden') return 403;
  if (code === 'not_found' || code === 'bot_scope_not_found') return 404;
  if (code === 'conflict' || code === 'model_in_use') return 409;
  return 502;
}

function adminRequest(
  socketPath: string,
  request: { method: BridgeMethod; path: string; body?: unknown },
): Promise<unknown> {
  return new Promise((resolveResult, rejectResult) => {
    const socket = createConnection(socketPath);
    let output = '';
    let settled = false;

    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      callback();
    };

    socket.setTimeout(ADMIN_TIMEOUT_MS, () => {
      finish(() => rejectResult(new BridgeError(504, 'admin_socket_timeout')));
    });
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      socket.end(`${JSON.stringify(request)}\n`);
    });
    socket.on('data', (chunk: string) => {
      output += chunk;
      if (Buffer.byteLength(output) > MAX_RESPONSE_BYTES) {
        finish(() => rejectResult(new BridgeError(502, 'admin_response_too_large')));
      }
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      const unavailable = error.code === 'ENOENT' || error.code === 'ECONNREFUSED';
      finish(() => rejectResult(new BridgeError(
        503,
        unavailable ? 'admin_bridge_unavailable' : 'admin_socket_error',
        unavailable ? `Admin Socket 不可用：${socketPath}` : error.message,
      )));
    });
    socket.once('end', () => {
      finish(() => {
        try {
          const parsed = JSON.parse(output.trim()) as {
            ok?: boolean;
            result?: unknown;
            error?: string;
          };
          if (parsed.ok === true) {
            resolveResult(parsed.result);
            return;
          }
          const code = typeof parsed.error === 'string' ? parsed.error : 'internal_error';
          rejectResult(new BridgeError(bridgeStatus(code), code));
        } catch {
          rejectResult(new BridgeError(502, 'admin_protocol_error'));
        }
      });
    });
  });
}

export function validateBridgeRequest(value: unknown): { method: BridgeMethod; path: string; body?: unknown } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BridgeError(400, 'invalid_request');
  }
  const candidate = value as Record<string, unknown>;
  const method = candidate.method as BridgeMethod;
  const path = candidate.path;
  const allowedMethods: BridgeMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
  if (!allowedMethods.includes(method) || typeof path !== 'string' || path.includes('..') || path.includes('\0')) {
    throw new BridgeError(400, 'invalid_request');
  }
  if (!allowedRoutes.some((route) => route.methods.includes(method) && route.pattern.test(path))) {
    throw new BridgeError(403, 'forbidden');
  }
  if (candidate.body !== undefined && (method === 'GET' || typeof candidate.body !== 'object' || candidate.body === null)) {
    throw new BridgeError(400, 'invalid_request');
  }
  return {
    method,
    path,
    ...(candidate.body === undefined ? {} : { body: candidate.body }),
  };
}

export async function handleBridgeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  environment: AdminEnvironment,
): Promise<void> {
  if (request.method !== 'POST') {
    sendJson(response, 405, { ok: false, error: { code: 'method_not_allowed', message: 'POST required' } });
    return;
  }
  if (!requestIsLocal(request)) {
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'Local requests only' } });
    return;
  }
  if (!hasBridgeToken(request, resolveBridgeToken(environment))) {
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'Bridge token required' } });
    return;
  }

  try {
    const raw = await readRequestBody(request);
    let envelope: unknown;
    try {
      envelope = JSON.parse(raw);
    } catch {
      throw new BridgeError(400, 'invalid_json');
    }
    const adminCall = validateBridgeRequest(envelope);
    const result = await adminRequest(resolveAdminSocketPath(environment), adminCall);
    sendJson(response, 200, { ok: true, result });
  } catch (error) {
    const bridgeError = error instanceof BridgeError
      ? error
      : new BridgeError(502, 'admin_bridge_error', error instanceof Error ? error.message : undefined);
    sendJson(response, bridgeError.status, {
      ok: false,
      error: { code: bridgeError.code, message: bridgeError.message },
    });
  }
}

export function qorkbotAdminBridge(options: { preview?: boolean; env?: AdminEnvironment } = {}): Plugin {
  const environment = options.env ?? process.env;
  const middleware = (request: IncomingMessage, response: ServerResponse) => {
    void handleBridgeRequest(request, response, environment);
  };
  return {
    name: 'qorkbot-admin-bridge',
    configureServer(server) {
      server.middlewares.use('/__qorkbot/admin', middleware);
    },
    configurePreviewServer(server) {
      if (options.preview) server.middlewares.use('/__qorkbot/admin', middleware);
    },
  };
}

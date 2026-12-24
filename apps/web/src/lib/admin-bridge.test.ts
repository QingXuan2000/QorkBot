import { describe, expect, it } from 'vitest';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleBridgeRequest, validateBridgeRequest } from '../../vite-admin-bridge';

describe('Vite Admin bridge whitelist', () => {
  it('accepts the management routes used by Gateway Settings', () => {
    expect(validateBridgeRequest({
      method: 'PATCH',
      path: '/api/bots/bot-1',
      body: { expectedConfigRevision: 1, update: { name: 'Renamed' } },
    })).toMatchObject({ method: 'PATCH', path: '/api/bots/bot-1' });

    expect(validateBridgeRequest({
      method: 'DELETE',
      path: '/api/model-gateway/channels/main',
      body: { expectedRevision: 2 },
    })).toMatchObject({ method: 'DELETE' });

    expect(validateBridgeRequest({
      method: 'POST',
      path: '/api/model-gateway/usage/invocation-1/reconcile',
      body: {},
    })).toMatchObject({ method: 'POST' });

    expect(validateBridgeRequest({
      method: 'GET',
      path: '/api/plugins/web-search/settings',
    })).toMatchObject({ method: 'GET' });

    expect(validateBridgeRequest({
      method: 'PATCH',
      path: '/api/plugins/web-search/settings',
      body: { expectedRevision: 0, engines: {} },
    })).toMatchObject({ method: 'PATCH' });
  });

  it('rejects unknown routes, traversal, unsupported methods, and GET bodies', () => {
    expect(() => validateBridgeRequest({ method: 'GET', path: '/api/unknown' }))
      .toThrow('forbidden');
    expect(() => validateBridgeRequest({ method: 'GET', path: '/api/ops/../secrets' }))
      .toThrow('invalid_request');
    expect(() => validateBridgeRequest({ method: 'TRACE', path: '/api/ops/status' }))
      .toThrow('invalid_request');
    expect(() => validateBridgeRequest({ method: 'GET', path: '/api/ops/status', body: {} }))
      .toThrow('invalid_request');
  });
});

describe('Admin bridge middleware', () => {
  it.each([
    ['127.0.0.1', 'http://localhost:5173', 'application/json', 400],
    ['127.0.0.1', undefined, 'application/json', 400],
    ['127.0.0.1', 'http://localhost:5174', 'application/json', 403],
    ['127.0.0.1', undefined, 'text/plain', 403],
    ['192.0.2.1', undefined, 'application/json', 403],
  ] as const)('checks %s, %s and %s before reading the request', async (remoteAddress, origin, type, status) => {
    let read = false;
    const request = {
      method: 'POST', socket: { remoteAddress },
      headers: { host: 'localhost:5173', origin, 'content-type': type, 'x-qorkbot-bridge-token': 'bridge-token-0123456789' },
      async *[Symbol.asyncIterator]() { read = true; yield Buffer.from('invalid JSON'); },
    } as unknown as IncomingMessage;
    const response = { setHeader() {}, end() {} } as unknown as ServerResponse;
    await handleBridgeRequest(request, response, { QORKBOT_ADMIN_BRIDGE_TOKEN: 'bridge-token-0123456789' });
    expect(response.statusCode).toBe(status);
    expect(read).toBe(status !== 403);
  });

  it.each([undefined, '', 'bridge-token-0000000000'])('rejects a request without the bridge token (%s)', async (token) => {
    let read = false;
    const request = {
      method: 'POST', socket: { remoteAddress: '127.0.0.1' },
      headers: {
        host: 'localhost:5173', 'content-type': 'application/json',
        ...(token === undefined ? {} : { 'x-qorkbot-bridge-token': token }),
      },
      async *[Symbol.asyncIterator]() { read = true; yield Buffer.from('{}'); },
    } as unknown as IncomingMessage;
    const response = { setHeader() {}, end() {} } as unknown as ServerResponse;
    await handleBridgeRequest(request, response, { QORKBOT_ADMIN_BRIDGE_TOKEN: 'bridge-token-0123456789' });
    expect(response.statusCode).toBe(403);
    expect(read).toBe(false);
  });
});

it.skipIf(process.platform === 'win32')('forwards one same-origin request to the local admin socket', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qorkbot-bridge-'));
  const path = join(dir, 'admin.sock');
  const calls: string[] = [];
  const admin = createSocketServer({ allowHalfOpen: true }, socket => {
    let input = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => { input += chunk; });
    socket.on('end', () => {
      calls.push(input.trim());
      socket.end(JSON.stringify({ ok: true, result: { enabled: false } }));
    });
  });
  const server = createHttpServer((req, res) => {
    void handleBridgeRequest(req, res, { QORKBOT_ADMIN_SOCKET: path, QORKBOT_ADMIN_BRIDGE_TOKEN: 'bridge-token-0123456789' });
  });
  try {
    admin.listen(path);
    await once(admin, 'listening');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing listener');
    const origin = 'http://127.0.0.1:' + address.port;
    const body = JSON.stringify({ method: 'GET', path: '/api/plugins/web-search/settings' });
    const response = await fetch(origin + '/__qorkbot/admin', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-qorkbot-bridge-token': 'bridge-token-0123456789' },
      body,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, result: { enabled: false } });
    expect(calls).toEqual([body]);
  } finally {
    server.close();
    admin.close();
    await rm(dir, { force: true, recursive: true });
  }
});

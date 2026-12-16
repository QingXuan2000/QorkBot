import { createConnection, createServer, type AddressInfo } from 'node:net';

type AdminReply = { ok: boolean; result?: Record<string, unknown>; error?: string };

export async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address() as AddressInfo;
  await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  return address.port;
}

export async function adminRequest(socketPath: string, request: unknown): Promise<AdminReply> {
  return new Promise((resolveReply, reject) => {
    const socket = createConnection(socketPath);
    let output = '';
    socket.setTimeout(3_000, () => socket.destroy(new Error('Admin Socket timed out.')));
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.end(JSON.stringify(request) + '\n'));
    socket.on('data', (chunk) => { output += chunk; });
    socket.once('error', reject);
    socket.once('end', () => {
      try { resolveReply(JSON.parse(output.trim()) as AdminReply); }
      catch { reject(new Error('Admin Socket returned an invalid reply.')); }
    });
  });
}

export function requireSuccess(reply: AdminReply): Record<string, unknown> {
  if (!reply.ok || !reply.result) throw new Error(`Admin operation failed: ${reply.error ?? 'unknown error'}`);
  return reply.result;
}


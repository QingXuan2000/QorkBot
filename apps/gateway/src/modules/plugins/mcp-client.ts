import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { z } from 'zod';
import type { PluginTool } from './tool-registry.js';
import { mediaKind } from './tool-result-content.js';

interface McpServerConfig { name: string; command: string; args: string[] }

function encodeFrame(message: unknown): Buffer {
  return Buffer.from(JSON.stringify(message) + '\n', 'utf8');
}

class McpStdioClient {
  readonly #child: ChildProcessWithoutNullStreams;
  #buffer = Buffer.alloc(0);
  #nextId = 1;
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; cleanup: () => void }>();
  #failure?: Error;

  constructor(config: McpServerConfig) {
    this.#child = spawn(config.command, config.args, { stdio: ['pipe', 'pipe', 'pipe'] });
    // A malformed frame from an external server must fail this client, not escape
    // a stream callback and terminate the Gateway process.
    this.#child.stdout.on('data', (chunk: Buffer) => {
      try { this.#consume(chunk); }
      catch { this.#fail(new Error('mcp_frame_invalid')); this.#child.kill(); }
    });
    // A verbose server must not block on its stderr pipe.
    this.#child.stderr.resume();
    this.#child.on('error', () => this.#fail(new Error('mcp_server_spawn_failed')));
    this.#child.stdin.on('error', () => this.#fail(new Error('mcp_server_write_failed')));
    this.#child.on('close', () => this.#fail(new Error('mcp_server_exited')));
  }

  #fail(error: Error): void {
    this.#failure ??= error;
    for (const pending of this.#pending.values()) {
      pending.cleanup();
      pending.reject(this.#failure);
    }
    this.#pending.clear();
  }

  async request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    const deadline = AbortSignal.timeout(60_000);
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    signal.throwIfAborted();
    if (this.#failure) throw this.#failure;
    if (this.#pending.size >= 128) throw new Error('mcp_request_limit');
    const id = this.#nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    const result = new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        this.#pending.delete(id);
        reject(new Error('mcp_aborted'));
      };
      this.#pending.set(id, { resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    this.#child.stdin.write(encodeFrame(payload));
    return result;
  }

  notify(method: string, params: unknown): void {
    this.#child.stdin.write(encodeFrame({ jsonrpc: '2.0', method, params }));
  }

  close(): void {
    this.#fail(new Error('mcp_server_closed'));
    this.#child.kill();
  }

  #consume(chunk: Buffer): void {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    if (this.#buffer.byteLength > 2_097_152) {
      this.#fail(new Error('mcp_frame_too_large'));
      this.#child.kill();
      this.#buffer = Buffer.alloc(0);
      return;
    }
    for (;;) {
      const message = this.#nextMessage();
      if (!message) return;
      if (!message || typeof message !== 'object' || typeof message.id !== 'number') continue;
      const pending = this.#pending.get(message.id);
      if (!pending) continue;
      this.#pending.delete(message.id);
      pending.cleanup();
      if (message.error) pending.reject(new Error(message.error.message ?? 'mcp_error'));
      else pending.resolve(message.result);
    }
  }

  #nextMessage(): { id?: number; result?: unknown; error?: { message?: string } } | undefined {
    // Servers may pad the stream with blank separator lines. Consume them in one
    // pass instead of recursing, so a noisy or hostile server cannot exhaust the
    // call stack or make frame skipping quadratic.
    let leading = 0;
    while (leading < this.#buffer.byteLength && (this.#buffer[leading] === 0x0a || this.#buffer[leading] === 0x0d)) leading += 1;
    if (leading > 0) this.#buffer = this.#buffer.subarray(leading);
    const preview = this.#buffer.subarray(0, Math.min(this.#buffer.byteLength, 32)).toString('utf8');
    if (/^Content-Length:/i.test(preview)) {
      const headerEnd = this.#buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return undefined;
    }
    const headerEnd = this.#buffer.indexOf('\r\n\r\n');
    if (headerEnd >= 0 && /^Content-Length:/i.test(this.#buffer.subarray(0, headerEnd).toString('utf8'))) {
      const header = this.#buffer.subarray(0, headerEnd).toString('utf8');
      const length = Number(/Content-Length:\s*(\d+)/i.exec(header)?.[1]);
      if (!Number.isSafeInteger(length) || length < 0 || length > 1_048_576) {
        this.#buffer = Buffer.alloc(0);
        return undefined;
      }
      const start = headerEnd + 4;
      if (this.#buffer.byteLength < start + length) return undefined;
      const body = this.#buffer.subarray(start, start + length).toString('utf8');
      this.#buffer = this.#buffer.subarray(start + length);
      try { return JSON.parse(body) as { id?: number; result?: unknown; error?: { message?: string } }; }
      catch { return undefined; }
    }
    for (;;) {
      const newline = this.#buffer.indexOf('\n');
      if (newline < 0) return undefined;
      const line = this.#buffer.subarray(0, newline).toString('utf8').trim();
      this.#buffer = this.#buffer.subarray(newline + 1);
      if (!line) continue;
      try { return JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } }; }
      catch { return undefined; }
    }
  }
}

function toolName(server: string, name: string): string {
  return ('mcp.' + server + '.' + name).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128);
}

function mediaPart(mimeType: string, data: string, name?: string): Record<string, unknown> {
  const kind = mediaKind(mimeType);
  if (kind === 'file') return { type: 'file', ...(name ? { name } : {}), source: { type: 'inline', mediaType: mimeType, data } };
  return { type: kind, source: { type: 'inline', mediaType: mimeType, data } };
}

function partsFromMcpContent(content: Array<{
  type?: string; text?: string; data?: string; mimeType?: string;
  resource?: { uri?: string; mimeType?: string; text?: string; blob?: string };
}>): unknown[] {
  return content.map((part) => {
    if ((part.type === 'image' || part.type === 'audio' || part.type === 'video') && part.data && part.mimeType) {
      return mediaPart(part.mimeType, part.data);
    }
    if (part.type === 'resource' && part.resource) {
      if (part.resource.blob && part.resource.mimeType) {
        return mediaPart(part.resource.mimeType, part.resource.blob, part.resource.uri);
      }
      return { type: 'text', text: part.resource.text ?? part.resource.uri ?? '' };
    }
    return { type: 'text', text: part.text ?? '' };
  });
}

export async function connectMcpServer(config: McpServerConfig, signal: AbortSignal): Promise<{ tools: PluginTool[]; close: () => void }> {
  const client = new McpStdioClient(config);
  try {
    await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'qorkbot', version: '0.1.0' },
    }, signal);
    client.notify('notifications/initialized', {});
    type ToolPage = { tools?: Array<{ name?: string; description?: string; inputSchema?: Record<string, unknown> }>; nextCursor?: string };
    const listedTools: NonNullable<ToolPage['tools']> = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.request('tools/list', cursor ? { cursor } : {}, signal) as ToolPage;
      if (!page || !Array.isArray(page.tools)) throw new Error('mcp_invalid_tool_list');
      listedTools.push(...page.tools);
      if (listedTools.length > 1024) throw new Error('mcp_tool_list_limit');
      cursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
      if (cursor && (cursors.has(cursor) || cursors.size >= 100)) throw new Error('mcp_tool_list_cursor_invalid');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    const tools = listedTools.flatMap((tool) => {
      if (typeof tool.name !== 'string' || !tool.name) return [];
      const remoteName = tool.name;
      const parameters = tool.inputSchema ?? { type: 'object', additionalProperties: true };
      let validator: ReturnType<typeof z.fromJSONSchema> | undefined;
      try { validator = z.fromJSONSchema(parameters as Parameters<typeof z.fromJSONSchema>[0]); }
      catch { /* Some MCP servers use schema extensions only the server can validate. */ }
      return [{
        descriptor: {
          name: toolName(config.name, remoteName),
          description: tool.description ?? ('MCP tool ' + remoteName + ' from ' + config.name),
          parameters,
        },
        validate(args: Record<string, unknown>) {
          if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
          try { return validator ? validator.safeParse(args).success : true; }
          catch { return true; } // Defer unsupported schema features to the MCP server.
        },
        async execute(args: Record<string, unknown>, context: { signal: AbortSignal }) {
          const result = await client.request('tools/call', { name: remoteName, arguments: args }, context.signal) as {
            content?: Array<{
              type?: string; text?: string; data?: string; mimeType?: string;
              resource?: { uri?: string; mimeType?: string; text?: string; blob?: string };
            }>;
            isError?: boolean;
          };
          return { ok: result.isError !== true, parts: partsFromMcpContent(result.content ?? []) };
        },
      } satisfies PluginTool];
    });
    return { tools, close: () => client.close() };
  } catch (error) {
    client.close();
    throw error;
  }
}

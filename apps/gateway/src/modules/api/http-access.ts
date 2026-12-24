import type { ClientRequest, ClientResponse } from './client-transport.js';
import { ClientBotQueries } from './client-bot-queries.js';
import { ClientAuthorization, HttpError, type Principal } from './client-authorization.js';
import { ClientEventStreams } from './client-event-streams.js';
export { waitForEventStreamDrain } from './client-event-streams.js';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Logger } from 'pino';
import { isAdmitMessageRequest, isBotChatRequest, storedMessageContent } from '@qorkbot/gateway-contracts';
import { protocolForApiMode, type GatewayConfig } from '../../config.js';
import { readBackupMaintenanceIntent } from '../ops/backup.js';
import { readRestoreState } from '../ops/restore-state.js';
import type { ReadinessService } from '../core/readiness.js';
import type { AgentLoop } from '../runtime/agent-loop.js';
import { RuntimeConflictError, type AdmissionInput, type RunReference } from '../runtime/bot-runtime.js';
import type { BotRuntime } from '../runtime/bot-runtime.js';
import type { GatewayStore } from '../store/sqlite-store.js';
import { resolveToolCapabilities } from '../execution/capabilities.js';
import { streamChatReply } from './chat-reply-stream.js';
import { attachSessionWebSocket } from './session-websocket.js';
import { dispatchInProcess } from './in-process-client.js';
import { isStorageWriteError, type StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import { StorageWriteQueueFullError } from '../store/async-writer-queue.js';

type Row = Record<string, unknown>;
function isCommandError(value: unknown, code: string): boolean {
  return Boolean(value && typeof value === 'object' && 'error' in value && (value as { error?: unknown }).error === code);
}

function json(response: ClientResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}

export class HttpAccess {
  #server: Server | undefined;
  #sessionSockets: ReturnType<typeof attachSessionWebSocket> | undefined;
  readonly #eventStreams: ClientEventStreams;
  readonly #authorization: ClientAuthorization;
  readonly #botQueries: ClientBotQueries;

  constructor(
    private readonly config: GatewayConfig,
    private readonly logger: Logger,
    private readonly readiness: ReadinessService,
    private readonly store: GatewayStore,
    private readonly runtime: BotRuntime,
    private readonly agentLoop: AgentLoop,
    private readonly storageWrites: StorageWriteCommandQueue,
    private readonly pluginNames: string[] = [],
  ) {
    this.#authorization = new ClientAuthorization(store);
    this.#botQueries = new ClientBotQueries(store, runtime);
    this.#eventStreams = new ClientEventStreams(store, (request, botId) => this.#eventStreamAuthorized(request, botId));
  }

  get address(): AddressInfo | undefined {
    const address = this.#server?.address();
    return address && typeof address !== 'string' ? address : undefined;
  }

  async start(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#server?.listening) return;

    const server = createServer((request, response) => {
      void this.#handle(request, response).catch((error: unknown) => this.#respondToError(response, error));
    });

    this.#sessionSockets = attachSessionWebSocket(server, request => { this.#authorization.authenticate(request); }, input =>
      dispatchInProcess(input, async (request, response) => {
        try { await this.#handle(request, response); }
        catch (error) { this.#respondToError(response, error); }
      }));
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        server.off('error', onError);
        server.off('listening', onListening);
        signal?.removeEventListener('abort', onAbort);
      };
      const onError = (error: Error) => { cleanup(); reject(error); };
      const onListening = () => { cleanup(); resolve(); };
      const onAbort = () => {
        const reason = signal?.reason;
        const error = reason instanceof Error ? reason : new Error('Gateway startup was interrupted.');
        cleanup();
        if (server.listening) server.close(() => reject(error));
        else {
          server.once('listening', () => server.close(() => reject(error)));
          server.once('error', () => reject(error));
        }
      };
      server.once('error', onError);
      server.once('listening', onListening);
      signal?.addEventListener('abort', onAbort, { once: true });
      server.listen(this.config.server.port, this.config.server.host);
      if (signal?.aborted) onAbort();
    });

    this.logger.info({ event: 'gateway.http.listening', address: this.address }, 'Gateway HTTP access is listening');
  }

  #respondToError(response: ClientResponse, error: unknown): void {
    if (response.headersSent) { response.destroy(); return; }
    if (error instanceof HttpError) { json(response, error.status, { error: error.code }); return; }
    if (isStorageWriteError(error, RuntimeConflictError.name)) { json(response, 409, { error: 'conflict' }); return; }
    this.logger.error({ event: 'gateway.client.request_failed', err: error }, 'Client request failed');
    json(response, 500, { error: 'internal_error' });
  }

  async #handle(request: ClientRequest, response: ClientResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://gateway.local');
    const path = url.pathname;
    if (request.method === 'GET' && (path === '/health/live' || path === '/health')) {
      json(response, 200, { status: 'alive' });
      return;
    }
    if (request.method === 'GET' && path === '/health/ready') {
      const snapshot = this.readiness.snapshot();
      json(response, snapshot.ready ? 200 : 503, snapshot);
      return;
    }
    if (path === '/api/') {
      json(response, 404, { error: 'not_found' });
      return;
    }
    if (!path.startsWith('/api/')) {
      json(response, 404, { error: 'not_found' });
      return;
    }
    if (request.method !== 'GET' && await readBackupMaintenanceIntent(this.config.dataDir)) {
      json(response, 503, { error: 'backup_maintenance_active' });
      return;
    }
    if (await readRestoreState(this.config.dataDir)) {
      json(response, 503, { error: 'restore_quarantine_active' });
      return;
    }

    const principal = this.#authorization.authenticate(request);
    if (request.method === 'GET' && path === '/api/status') {
      this.#authorization.requireRole(principal, 'client');
      json(response, 200, { ...this.readiness.snapshot(), runtimeMetrics: this.agentLoop.telemetry.snapshot() });
      return;
    }
    if (request.method === 'GET' && path === '/api/capabilities') {
      this.#authorization.requireRole(principal, 'client');
      const capabilities = resolveToolCapabilities(this.config);
      json(response, 200, {
        modelAdapter: protocolForApiMode(this.config.providers[this.config.default_provider]!.api_mode),
        tools: [...new Set([...capabilities.tools.map((tool) => tool.name), ...this.pluginNames])],
        executionProfile: capabilities.executionProfile,
        realExecutionEnabled: capabilities.realExecutionEnabled,
      });
      return;
    }
    if (request.method === 'GET' && path === '/api/bots') {
      this.#authorization.requireRole(principal, 'client');
      json(response, 200, this.#botQueries.list(principal));
      return;
    }

    const approvalMatch = /^\/api\/bots\/([^/]+)\/approvals(?:\/([^/]+))?$/.exec(path);
    if (approvalMatch) {
      const botId = this.#authorization.decodeId(approvalMatch[1]!);
      this.#authorization.requireRole(principal, 'approver');
      if (!this.#authorization.hasBot(principal, botId)) throw new HttpError(404, 'not_found');
      const approvalId = approvalMatch[2] ? this.#authorization.decodeId(approvalMatch[2]) : undefined;
      if (request.method === 'GET' && !approvalId) {
        const rows = this.store.read((db) => db.prepare(`SELECT a.id AS approvalId,a.run_id AS runId,a.tool_call_id AS toolCallId,
            t.tool_name AS toolName,t.arguments,a.status,a.request_digest AS requestDigest,a.created_at AS createdAt,a.deadline_at AS deadlineAt,
            a.resolved_target_path AS resolvedTargetPath,
            (SELECT json_extract(l.payload,'$.rule') FROM audit_log l WHERE l.run_id=a.run_id AND l.action='tool.permission'
              AND json_extract(l.payload,'$.toolCallId')=t.id ORDER BY l.id DESC LIMIT 1) AS permissionRule,
            (SELECT json_extract(l.payload,'$.onceOnly') FROM audit_log l WHERE l.run_id=a.run_id AND l.action='tool.permission'
              AND json_extract(l.payload,'$.toolCallId')=t.id ORDER BY l.id DESC LIMIT 1) AS onceOnly
          FROM approvals a JOIN tool_calls t ON t.id=a.tool_call_id AND t.run_id=a.run_id
          WHERE a.bot_id=? AND a.status='pending' ORDER BY a.created_at,a.id`).all(botId) as Row[]);
        json(response, 200, rows.map((row) => ({ ...row, onceOnly: row.onceOnly == null || Boolean(row.onceOnly),
          arguments: JSON.parse(String(row.arguments)) as unknown })));
        return;
      }
      if (request.method === 'POST' && approvalId) {
        const body = await this.#readJson(request);
        const value = body as Record<string, unknown>;
        if (!value || typeof value !== 'object' || Array.isArray(value)
          || Object.keys(value).some((key) => !['decision','answer','grantScope'].includes(key))
          || (value.grantScope !== undefined && !['once','session','always'].includes(String(value.grantScope)))
          || (value.answer !== undefined && (typeof value.answer !== 'string' || !value.answer.trim() || value.answer.length > 8000))
          || !['approve','deny'].includes(String(value.decision))) throw new HttpError(400, 'invalid_approval_decision');
        const result = await this.#decideApproval(principal, botId, approvalId, value.decision as 'approve' | 'deny', value.answer as string | undefined, value.grantScope as 'once' | 'session' | 'always' | undefined);
        json(response, result.replayed ? 200 : 202, result);
        if (!result.replayed && result.resume) {
          void this.agentLoop.run(result.runId).catch((error: unknown) => {
            this.logger.error({ event: 'gateway.approval.resume_failed', botId, runId: result.runId, err: error }, 'Approved Run could not be resumed immediately');
          });
        }
        return;
      }
    }

    const chatResultMatch = /^\/api\/bots\/([^/]+)\/chat-result\/([^/]+)$/.exec(path);
    if (chatResultMatch && request.method === 'GET') {
      const botId = this.#authorization.decodeId(chatResultMatch[1]!);
      const requestId = this.#authorization.decodeId(chatResultMatch[2]!);
      this.#authorization.requireRole(principal, 'client');
      if (!this.#authorization.hasBot(principal, botId)) throw new HttpError(404, 'not_found');
      const row = this.store.read((db) => db.prepare(`SELECT r.id FROM idempotency_keys i
        JOIN runs r ON r.id=i.response_reference WHERE i.principal_id=? AND i.operation='run.admit'
        AND i.resource_scope=? AND i.idempotency_key=? AND i.expires_at>? LIMIT 1`)
        .get(principal.id, botId, requestId, Date.now())) as Row | undefined;
      if (!row) throw new HttpError(404, 'not_found');
      const runId = String(row.id);
      if (url.searchParams.get('stream') === '1') {
        await streamChatReply({
          response, botId, runId, store: this.store, agentLoop: this.agentLoop,
          waitForChatRun: (bot, run, disconnected) => this.#waitForChatRun(bot, run, disconnected),
          completionResult: run => this.#completionResult(run),
          completionFailure: result => this.#completionFailure(result),
        });
        return;
      }
      const result = this.#completionResult(runId);
      json(response, 200, { botId, runId, status: result.status, reply: result.status === 'completed' ? result.content : '' });
      return;
    }
    const botMatch = /^\/api\/bots\/([^/]+)(?:\/(messages|runs|events|chat|context-usage))?$/.exec(path);
    if (botMatch) {
      const botId = this.#authorization.decodeId(botMatch[1]!);
      this.#authorization.requireRole(principal, 'client');
      if (!this.#authorization.hasBot(principal, botId)) throw new HttpError(404, 'not_found');
      const subresource = botMatch[2];
      if (subresource === 'context-usage' && request.method === 'GET') {
        json(response, 200, this.#botQueries.contextUsage(botId));
        return;
      }
      if (!subresource && request.method === 'GET') {
        json(response, 200, this.#botQueries.get(botId));
        return;
      }
      if (subresource === 'events' && request.method === 'GET') {
        await this.#eventStreams.stream(request,response,botId,url,principal.id);
        return;
      }
      if (subresource === 'chat' && request.method === 'POST') {
        const body = await this.#readJson(request, 6_291_456);
        if (!isBotChatRequest(body)) throw new HttpError(400, 'invalid_chat_request');
        const content = storedMessageContent(body);
        const headerRequestId = request.headers['idempotency-key'];
        const requestId = body.requestId ?? (typeof headerRequestId === 'string' ? headerRequestId : randomUUID());
        if (!requestId.trim() || requestId.length > 200) throw new HttpError(400, 'invalid_request_id');
        let admitted = this.#existingChatAdmission(principal.id, botId, requestId, content);
        for (let attempt = 0; !admitted && attempt < 3; attempt += 1) {
          try {
            admitted = await this.#admitMessage({
              principalId: principal.id,
              botId,
              idempotencyKey: requestId,
              expectedHistoryRevision: this.runtime.getBot(botId).historyRevision,
              content,
            });
          } catch (error) {
            admitted = this.#existingChatAdmission(principal.id, botId, requestId, content);
            if (!admitted && (attempt === 2 || !isStorageWriteError(error, RuntimeConflictError.name))) throw error;
          }
        }
        if (!admitted) throw new HttpError(409, 'admission_conflict');
        if (body.stream) {
          await streamChatReply({
            response, botId, runId: admitted.runId, store: this.store, agentLoop: this.agentLoop,
            waitForChatRun: (bot, run, disconnected) => this.#waitForChatRun(bot, run, disconnected),
            completionResult: run => this.#completionResult(run),
            completionFailure: result => this.#completionFailure(result),
          });
          return;
        }
        await this.#waitForChatRun(botId, admitted.runId, () => response.destroyed);
        if (response.destroyed) return;
        const result = this.#completionResult(admitted.runId);
        if (result.status !== 'completed') {
          const failure = this.#completionFailure(result);
          json(response, failure.status, {
            error: { code: failure.code, message: failure.message },
            botId,
            runId: admitted.runId,
            status: result.status,
          });
          return;
        }
        json(response, 200, { botId, runId: admitted.runId, status: 'completed', reply: result.content });
        return;
      }
      if (subresource === 'messages' && request.method === 'GET') {
        json(response, 200, this.runtime.listMessages(botId));
        return;
      }
      if (subresource === 'runs' && request.method === 'GET') {
        const rows = this.store.read((db) => db.prepare('SELECT id AS runId,bot_id AS botId,admission_sequence AS admissionSequence,status,trigger_type AS triggerType,created_at AS createdAt,updated_at AS updatedAt FROM runs WHERE bot_id=? ORDER BY admission_sequence DESC LIMIT 100').all(botId));
        json(response, 200, rows);
        return;
      }
      if (subresource === 'messages' && request.method === 'POST') {
        const body = await this.#readJson(request, 6_291_456);
        if (!isAdmitMessageRequest(body)) throw new HttpError(400, 'invalid_request');
        const content = storedMessageContent(body);
        const headerRequestId = request.headers['idempotency-key'];
        const requestId = body.requestId ?? (typeof headerRequestId === 'string' ? headerRequestId : randomUUID());
        if (!requestId.trim() || requestId.length > 200) throw new HttpError(400, 'invalid_request_id');
        let ref = this.#existingChatAdmission(principal.id, botId, requestId, content);
        for (let attempt = 0; !ref && attempt < 3; attempt += 1) {
          try {
            ref = await this.#admitMessage({
              principalId: principal.id,
              botId,
              idempotencyKey: requestId,
              expectedHistoryRevision: body.expectedHistoryRevision ?? this.runtime.getBot(botId).historyRevision,
              content,
            });
          } catch (error) {
            ref = this.#existingChatAdmission(principal.id, botId, requestId, content);
            if (!ref && (body.expectedHistoryRevision !== undefined || attempt === 2
              || !isStorageWriteError(error, RuntimeConflictError.name))) throw error;
          }
        }
        if (!ref) throw new HttpError(409, 'admission_conflict');
        void this.agentLoop.enqueueBot(botId).catch((error: unknown) => {
          this.logger.error({ event: 'gateway.run.dispatch_failed', botId, err: error }, 'Queued Run dispatch failed');
        });
        json(response, ref.replayed ? 200 : 202, ref);
        return;
      }
    }

    const runMatch = /^\/api\/runs\/([^/]+)(?:\/(stop))?$/.exec(path);
    if (runMatch) {
      const runId = this.#authorization.decodeId(runMatch[1]!);
      this.#authorization.requireRole(principal, 'client');
      const run = this.store.read((db) => db.prepare('SELECT id AS runId,bot_id AS botId,admission_sequence AS admissionSequence,status,trigger_type AS triggerType,created_at AS createdAt,updated_at AS updatedAt FROM runs WHERE id=?').get(runId)) as Row | undefined;
      if (!run || !this.#authorization.hasBot(principal, String(run.botId))) throw new HttpError(404, 'not_found');
      if (request.method === 'GET' && !runMatch[2]) {
        json(response, 200, run);
        return;
      }
      if (request.method === 'POST' && runMatch[2] === 'stop') {
        await this.agentLoop.cancel(runId, 'client_request');
        const current = this.store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status);
        json(response, 202, { runId, status: String(current ?? 'unknown') });
        return;
      }
    }

    json(response, 404, { error: 'not_found' });
  }

  async #waitForChatRun(botId: string, runId: string, disconnected: () => boolean = () => false): Promise<void> {
    let drainError: unknown;
    void this.agentLoop.enqueueBot(botId).catch((error: unknown) => { drainError = error; });
    while (!disconnected()) {
      const status = this.store.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)) as Row | undefined;
      if (!status || !['queued', 'running', 'awaiting_approval', 'cancelling', 'recovering'].includes(String(status.status))) return;
      if (drainError) throw drainError;
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
  }

  #completionResult(runId: string): { status: string; content: string; failureCode?: 'context_limit_exceeded' } {
    return this.store.read((db) => {
      const run = db.prepare('SELECT status FROM runs WHERE id=?').get(runId) as Row | undefined;
      const message = db.prepare("SELECT content FROM messages WHERE run_id=? AND role='assistant' AND visibility='public' ORDER BY message_ordinal DESC LIMIT 1").get(runId) as Row | undefined;
      const settled = db.prepare("SELECT payload FROM events WHERE run_id=? AND type='run.settled' ORDER BY id DESC LIMIT 1").get(runId) as Row | undefined;
      let failureCode: 'context_limit_exceeded' | undefined;
      if (typeof settled?.payload === 'string') {
        try {
          const payload = JSON.parse(settled.payload) as { failureCode?: unknown };
          if (payload.failureCode === 'context_limit_exceeded') failureCode = payload.failureCode;
        } catch { /* A malformed settlement event stays a generic completion failure. */ }
      }
      return {
        status: String(run?.status ?? 'missing'),
        content: typeof message?.content === 'string' ? message.content : '',
        ...(failureCode ? { failureCode } : {}),
      };
    });
  }

  #completionFailure(result: { status: string; failureCode?: 'context_limit_exceeded' }): { status: number; code: string; message: string } {
    if (result.failureCode === 'context_limit_exceeded') {
      return { status: 400, code: 'context_limit_exceeded', message: 'The current turn does not fit in the model context limit.' };
    }
    return {
      status: result.status === 'awaiting_approval' ? 409 : 502,
      code: 'completion_failed',
      message: 'The admitted Run did not complete successfully.',
    };
  }

  async #decideApproval(
    principal: Principal,
    botId: string,
    approvalId: string,
    requestedDecision: 'approve' | 'deny',
    answer?: string,
    grantScope?: 'once' | 'session' | 'always',
  ): Promise<{ approvalId: string; runId: string; status: string; replayed: boolean; resume: boolean }> {
    const command = await this.storageWrites.submitCommand('api.approval.decide', {
      principalId: principal.id, botId, approvalId, requestedDecision, ...(answer === undefined ? {} : { answer }),
      ...(grantScope === undefined ? {} : { grantScope }), now: Date.now(),
    });
    if (isCommandError(command.result, 'not_found')) throw new HttpError(404, 'not_found');
    return command.result as { approvalId: string; runId: string; status: string; replayed: boolean; resume: boolean };
  }

  #eventStreamAuthorized(request:ClientRequest,botId:string):boolean{
    try{
      const principal=this.#authorization.authenticate(request);
      return principal.roles.includes('client') && this.#authorization.hasBot(principal, botId);
    }catch{
      return false;
    }
  }

  async #admitMessage(input: AdmissionInput): Promise<RunReference> {
    try {
      const existingOperationId = this.#existingAdmissionOperationId(input);
      if (!existingOperationId && this.readiness.snapshot().capabilityStatus !== 'available') {
        throw new HttpError(503, 'native_capability_unavailable');
      }
      const committed = await this.storageWrites.submitCommand('runtime.admission.admit', input, {
        operationId: existingOperationId ?? randomUUID(), priority: 'critical',
      });
      const result = z.strictObject({
        runId: z.string().min(1), botId: z.string().min(1), admissionSequence: z.number().int().positive(),
        status: z.string().min(1), replayed: z.boolean(),
      }).parse(committed.result);
      return existingOperationId ? { ...result, replayed: true } : result;
    } catch (error) {
      if (error instanceof StorageWriteQueueFullError) throw new HttpError(503, 'admission_busy');
      throw error;
    }
  }

  #existingChatAdmission(principalId: string, botId: string, requestId: string, message: string): RunReference | undefined {
    const row = this.store.read((db) => db.prepare(`
      SELECT r.id AS runId,r.bot_id AS botId,r.admission_sequence AS admissionSequence,r.status,r.trigger_snapshot AS triggerSnapshot
      FROM idempotency_keys i JOIN runs r ON r.id=i.response_reference
      WHERE i.principal_id=? AND i.operation='run.admit' AND i.resource_scope=?
        AND i.idempotency_key=? AND i.expires_at>?
      LIMIT 1
    `).get(principalId, botId, requestId, Date.now())) as Row | undefined;
    if (!row) return undefined;
    let priorMessage: unknown;
    try { priorMessage = (JSON.parse(String(row.triggerSnapshot)) as { request?: { content?: unknown } }).request?.content; }
    catch { throw new HttpError(409, 'request_id_conflict'); }
    if (priorMessage !== message) throw new HttpError(409, 'request_id_conflict');
    return {
      runId: String(row.runId), botId: String(row.botId), admissionSequence: Number(row.admissionSequence),
      status: String(row.status), replayed: true,
    };
  }

  #existingAdmissionOperationId(input: AdmissionInput): string | undefined {
    const triggerSnapshotDigest = createHash('sha256').update(JSON.stringify({
      version: 1,
      botId: input.botId,
      content: input.content.trim(),
      expectedHistoryRevision: input.expectedHistoryRevision,
      ...((input.adapter ?? 'native') === 'native' ? {} : { adapter: input.adapter }),
    })).digest('hex');
    const row = this.store.read((db) => db.prepare(
      "SELECT l.operation_id AS operationId FROM idempotency_keys i JOIN storage_commit_ledger l " +
      "ON l.operation='runtime.admission.admit' AND json_extract(l.result_json,'$.runId')=i.response_reference " +
      "WHERE i.principal_id=? AND i.operation='run.admit' AND i.resource_scope=? " +
      "AND i.idempotency_key=? AND i.request_digest=? AND i.expires_at>? ORDER BY l.committed_at LIMIT 1"
    ).get(input.principalId,input.botId,input.idempotencyKey.trim(),triggerSnapshotDigest,Date.now())) as { operationId: string } | undefined;
    return row?.operationId;
  }

  async #readJson(request: ClientRequest, maxBytes = 65_536): Promise<unknown> {
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) throw new HttpError(415, 'content_type_required');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.byteLength;
      if (size > maxBytes) throw new HttpError(413, 'request_too_large');
      chunks.push(buffer);
    }
    try {
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected object.');
      return value;
    } catch {
      throw new HttpError(400, 'invalid_json');
    }
  }

  async close(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    this.#server = undefined;
    this.#sessionSockets?.close();
    this.#sessionSockets = undefined;
    if (!server.listening) return;
    this.#eventStreams.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    this.logger.info({ event: 'gateway.http.closed' }, 'Gateway HTTP access closed');
  }
}

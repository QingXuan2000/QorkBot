import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Logger } from 'pino';
import { isAdmitMessageRequest, isBotChatRequest, isPrincipalScope } from '@qorkbot/gateway-contracts';
import { protocolForApiMode, type GatewayConfig } from '../../config.js';
import { readBackupMaintenanceIntent } from '../ops/backup.js';
import { readRestoreState } from '../ops/restore-state.js';
import type { ReadinessService } from '../core/readiness.js';
import type { AgentLoop } from '../runtime/agent-loop.js';
import { RuntimeConflictError, type AdmissionInput, type RunReference } from '../runtime/bot-runtime.js';
import type { BotRuntime } from '../runtime/bot-runtime.js';
import type { GatewayStore } from '../store/sqlite-store.js';
import { readEventRetentionFloor } from '../ops/event-retention.js';
import { isConfiguredToolCapability, resolveToolCapabilities } from '../execution/capabilities.js';
import { BoundedSseResponseWriter } from './sse-response-writer.js';
import { isStorageWriteError, type StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import { StorageWriteQueueFullError } from '../store/async-writer-queue.js';

type Row = Record<string, unknown>;
const MAX_EVENT_STREAMS = 128;
const MAX_EVENT_STREAMS_PER_PRINCIPAL = 4;
const EVENT_STREAM_DRAIN_TIMEOUT_MS = 30_000;
const publicEventTypes=new Set([
  'bot.created','bot.context_reset','bot.configuration_changed','bot.deleting','bot.deleted','bot.paused','bot.resumed',
  'bot.memory_updated','bot.memory_deleted','run.admitted','run.claimed','run.cancellation_requested','run.aborted','run.settled',
  'model.response_committed','tool.awaiting_approval','approval.expired','approval.denied','approval.consumed','tool.intent_committed','tool.executing',
  'tool.succeeded','tool.denied','tool.protocol_failed',
]);
interface Principal { id: string; roles: string[]; botIds: string[] }
class HttpError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

function isCommandError(value: unknown, code: string): boolean { return Boolean(value && typeof value === 'object' && 'error' in value && (value as { error?: unknown }).error === code); }

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}

export function waitForEventStreamDrain(response: ServerResponse, isClosed: () => boolean, timeoutMs: number): Promise<boolean> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RangeError('Event stream drain timeout must be a positive integer.');
  if (isClosed() || response.destroyed || response.writableEnded) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const cleanup = () => { clearTimeout(timer); response.off('drain', onDrain); response.off('close', onClosed); };
    const onDrain = () => { cleanup(); resolve(!isClosed()); };
    const onClosed = () => { cleanup(); resolve(false); };
    const timer = setTimeout(() => {
      cleanup();
      response.destroy();
      resolve(false);
    }, timeoutMs);
    response.once('drain', onDrain);
    response.once('close', onClosed);
  });
}

export class HttpAccess {
  #server: Server | undefined;
  #eventStreamCount = 0;
  #eventStreamCountsByPrincipal = new Map<string, number>();
  #eventStreamResponses = new Set<ServerResponse>();

  constructor(
    private readonly config: GatewayConfig,
    private readonly logger: Logger,
    private readonly readiness: ReadinessService,
    private readonly store: GatewayStore,
    private readonly runtime: BotRuntime,
    private readonly agentLoop: AgentLoop,
    private readonly storageWrites: StorageWriteCommandQueue,
  ) {}

  get address(): AddressInfo | undefined {
    const address = this.#server?.address();
    return address && typeof address !== 'string' ? address : undefined;
  }

  async start(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#server?.listening) return;

    const server = createServer((request, response) => {
      void this.#handle(request, response).catch((error: unknown) => {
        if (response.headersSent) {
          response.destroy();
          return;
        }
        if (error instanceof HttpError) {
          json(response, error.status, { error: error.code });
          return;
        }
        if (isStorageWriteError(error, RuntimeConflictError.name)) {
          json(response, 409, { error: 'conflict' });
          return;
        }
        this.logger.error({ event: 'gateway.http.request_failed', err: error }, 'HTTP request failed');
        json(response, 500, { error: 'internal_error' });
      });
    });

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

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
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

    const principal = this.#authenticate(request);
    if (request.method === 'GET' && path === '/api/status') {
      json(response, 200, this.readiness.snapshot());
      return;
    }
    if (request.method === 'GET' && path === '/api/capabilities') {
      const capabilities = resolveToolCapabilities(this.config);
      json(response, 200, {
        modelAdapter: protocolForApiMode(this.config.providers[this.config.default_provider]!.api_mode),
        tools: capabilities.tools.map((tool) => tool.name),
        executionProfile: capabilities.executionProfile,
        realExecutionEnabled: capabilities.realExecutionEnabled,
      });
      return;
    }
    if (request.method === 'GET' && path === '/api/bots') {
      this.#requireRole(principal, 'client');
      const botIds = this.#uniqueBotIds(principal.botIds);
      if (botIds.length === 0) { json(response, 200, []); return; }
      const placeholders = botIds.map(() => '?').join(',');
      const rows = this.store.read((db) => db.prepare(`
        SELECT id,name,lifecycle_status AS lifecycleStatus,model,config_revision AS configRevision,
          context_version AS contextVersion,history_revision AS historyRevision
        FROM bots WHERE id IN (${placeholders}) AND lifecycle_status <> 'deleted' ORDER BY name,id
      `).all(...botIds)) as Row[];
      json(response, 200, rows.map((row) => ({ ...row, availability: this.runtime.getAvailability(String(row.id)) })));
      return;
    }

    const approvalMatch = /^\/api\/bots\/([^/]+)\/approvals(?:\/([^/]+))?$/.exec(path);
    if (approvalMatch) {
      const botId = this.#decodeId(approvalMatch[1]!);
      this.#requireRole(principal, 'approver');
      if (!this.#hasBot(principal, botId)) throw new HttpError(404, 'not_found');
      const approvalId = approvalMatch[2] ? this.#decodeId(approvalMatch[2]) : undefined;
      if (request.method === 'GET' && !approvalId) {
        const rows = this.store.read((db) => db.prepare(`SELECT a.id AS approvalId,a.run_id AS runId,a.tool_call_id AS toolCallId,
            t.tool_name AS toolName,t.arguments,a.status,a.request_digest AS requestDigest,a.created_at AS createdAt,a.deadline_at AS deadlineAt
          FROM approvals a JOIN tool_calls t ON t.id=a.tool_call_id AND t.run_id=a.run_id
          WHERE a.bot_id=? AND a.status='pending' ORDER BY a.created_at,a.id`).all(botId) as Row[]);
        json(response, 200, rows.map((row) => ({ ...row, arguments: JSON.parse(String(row.arguments)) as unknown })));
        return;
      }
      if (request.method === 'POST' && approvalId) {
        const body = await this.#readJson(request);
        const value = body as Record<string, unknown>;
        if (!value || typeof value !== 'object' || Array.isArray(value)
          || Object.keys(value).some((key) => key !== 'decision')
          || !['approve','deny'].includes(String(value.decision))) throw new HttpError(400, 'invalid_approval_decision');
        const result = await this.#decideApproval(principal, botId, approvalId, value.decision as 'approve' | 'deny');
        json(response, result.replayed ? 200 : 202, result);
        if (!result.replayed && result.resume) {
          void this.agentLoop.run(result.runId).catch((error: unknown) => {
            this.logger.error({ event: 'gateway.approval.resume_failed', botId, runId: result.runId, err: error }, 'Approved Run could not be resumed immediately');
          });
        }
        return;
      }
    }

    const botMatch = /^\/api\/bots\/([^/]+)(?:\/(messages|runs|events|chat))?$/.exec(path);
    if (botMatch) {
      const botId = this.#decodeId(botMatch[1]!);
      this.#requireRole(principal, 'client');
      if (!this.#hasBot(principal, botId)) throw new HttpError(404, 'not_found');
      const subresource = botMatch[2];
      if (!subresource && request.method === 'GET') {
        const row = this.store.read((db) => db.prepare("SELECT id,name,lifecycle_status AS lifecycleStatus,model,config_revision AS configRevision,context_version AS contextVersion,history_revision AS historyRevision FROM bots WHERE id=? AND lifecycle_status <> 'deleted'").get(botId)) as Row | undefined;
        if (!row) throw new HttpError(404, 'not_found');
        json(response, 200, { ...row, availability: this.runtime.getAvailability(botId) });
        return;
      }
      if (subresource === 'events' && request.method === 'GET') {
        await this.#streamBotEvents(request,response,botId,url,principal.id);
        return;
      }
      if (subresource === 'chat' && request.method === 'POST') {
        const body = await this.#readJson(request);
        if (!isBotChatRequest(body)) throw new HttpError(400, 'invalid_chat_request');
        const headerRequestId = request.headers['idempotency-key'];
        const requestId = body.requestId ?? (typeof headerRequestId === 'string' ? headerRequestId : randomUUID());
        if (!requestId.trim() || requestId.length > 200) throw new HttpError(400, 'invalid_request_id');
        let admitted = this.#existingChatAdmission(principal.id, botId, requestId, body.message);
        for (let attempt = 0; !admitted && attempt < 3; attempt += 1) {
          try {
            admitted = await this.#admitMessage({
              principalId: principal.id,
              botId,
              idempotencyKey: requestId,
              expectedHistoryRevision: this.runtime.getBot(botId).historyRevision,
              content: body.message,
            });
          } catch (error) {
            admitted = this.#existingChatAdmission(principal.id, botId, requestId, body.message);
            if (!admitted && (attempt === 2 || !isStorageWriteError(error, RuntimeConflictError.name))) throw error;
          }
        }
        if (!admitted) throw new HttpError(409, 'admission_conflict');
        if (body.stream) {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
          response.flushHeaders();
          const writer = new BoundedSseResponseWriter(response);
          let streamedReply = '';
          const unsubscribe = this.agentLoop.subscribeTextDeltas(admitted.runId, (text) => {
            streamedReply += text;
            writer.write(`event: reply.delta\ndata: ${JSON.stringify({ botId, runId: admitted!.runId, text })}\n\n`);
          });
          try { await this.agentLoop.enqueueBot(botId); }
          finally { unsubscribe(); }
          const result = this.#completionResult(admitted.runId);
          if (result.status !== 'completed') {
            const failure = this.#completionFailure(result);
            writer.write(`event: reply.failed\ndata: ${JSON.stringify({ botId, runId: admitted.runId, status: result.status, error: { code: failure.code, message: failure.message } })}\n\n`);
          } else {
            if (result.content.startsWith(streamedReply)) {
              const tail = result.content.slice(streamedReply.length);
              if (tail) writer.write(`event: reply.delta\ndata: ${JSON.stringify({ botId, runId: admitted.runId, text: tail })}\n\n`);
            } else if (streamedReply !== result.content) {
              writer.write(`event: reply.failed\ndata: ${JSON.stringify({ botId, runId: admitted.runId, error: { code: 'stream_integrity_error', message: 'Streamed text did not match the committed reply.' } })}\n\n`);
            }
            writer.write(`event: reply.completed\ndata: ${JSON.stringify({ botId, runId: admitted.runId, status: 'completed', reply: result.content })}\n\n`);
          }
          await writer.end();
          return;
        }
        await this.agentLoop.enqueueBot(botId);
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
        const body = await this.#readJson(request);
        if (!isAdmitMessageRequest(body)) throw new HttpError(400, 'invalid_request');
        const headerRequestId = request.headers['idempotency-key'];
        const requestId = body.requestId ?? (typeof headerRequestId === 'string' ? headerRequestId : randomUUID());
        if (!requestId.trim() || requestId.length > 200) throw new HttpError(400, 'invalid_request_id');
        let ref = this.#existingChatAdmission(principal.id, botId, requestId, body.message);
        for (let attempt = 0; !ref && attempt < 3; attempt += 1) {
          try {
            ref = await this.#admitMessage({
              principalId: principal.id,
              botId,
              idempotencyKey: requestId,
              expectedHistoryRevision: body.expectedHistoryRevision ?? this.runtime.getBot(botId).historyRevision,
              content: body.message,
            });
          } catch (error) {
            ref = this.#existingChatAdmission(principal.id, botId, requestId, body.message);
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
      const runId = this.#decodeId(runMatch[1]!);
      this.#requireRole(principal, 'client');
      const run = this.store.read((db) => db.prepare('SELECT id AS runId,bot_id AS botId,admission_sequence AS admissionSequence,status,trigger_type AS triggerType,created_at AS createdAt,updated_at AS updatedAt FROM runs WHERE id=?').get(runId)) as Row | undefined;
      if (!run || !this.#hasBot(principal, String(run.botId))) throw new HttpError(404, 'not_found');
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
  ): Promise<{ approvalId: string; runId: string; status: string; replayed: boolean; resume: boolean }> {
    const command = await this.storageWrites.submitCommand('api.approval.decide', {
      principalId: principal.id, botId, approvalId, requestedDecision, now: Date.now(),
    });
    if (isCommandError(command.result, 'not_found')) throw new HttpError(404, 'not_found');
    return command.result as { approvalId: string; runId: string; status: string; replayed: boolean; resume: boolean };
  }

  async #streamBotEvents(request:IncomingMessage,response:ServerResponse,botId:string,url:URL,principalId:string):Promise<void>{
    const epoch=this.store.getDataEpoch();
    const openingRetentionFloor=readEventRetentionFloor(this.store);
    const headerCursor=request.headers['last-event-id'];
    const supplied=Array.isArray(headerCursor)?undefined:headerCursor??url.searchParams.get('cursor')??undefined;
    if(Array.isArray(headerCursor)){json(response,400,{error:'invalid_event_cursor'});return;}
    let lastId=0;
    if(supplied!==undefined){
      const match=/^([0-9a-f-]{36}):(0|[1-9][0-9]*)$/i.exec(supplied);
      if(!match){json(response,400,{error:'invalid_event_cursor'});return;}
      if(match[1]!==epoch){json(response,409,{error:'event_cursor_expired',dataEpoch:epoch});return;}
      lastId=Number(match[2]);
      if(!Number.isSafeInteger(lastId)){json(response,400,{error:'invalid_event_cursor'});return;}
      if(lastId<openingRetentionFloor){json(response,409,{error:'event_cursor_expired',dataEpoch:epoch,retentionFloor:openingRetentionFloor});return;}
      const latest=this.store.read((db)=>Number(db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM events').get()?.id??0));
      if(lastId>latest){json(response,400,{error:'invalid_event_cursor'});return;}
    }
    const principalStreams=this.#eventStreamCountsByPrincipal.get(principalId)??0;
    if(this.#eventStreamCount>=MAX_EVENT_STREAMS||principalStreams>=MAX_EVENT_STREAMS_PER_PRINCIPAL){
      json(response,429,{error:'event_stream_limit_reached'});
      return;
    }
    this.#eventStreamCount+=1;
    this.#eventStreamCountsByPrincipal.set(principalId,principalStreams+1);
    this.#eventStreamResponses.add(response);
    response.writeHead(200,{
      'content-type':'text/event-stream; charset=utf-8',
      'cache-control':'no-cache, no-transform',
      connection:'keep-alive',
      'x-accel-buffering':'no',
      'x-content-type-options':'nosniff',
    });
    response.flushHeaders();
    let closed=false,version=0,wake:(()=>void)|undefined;
    const onClose=()=>{closed=true;wake?.();};
    response.once('close',onClose);
    const unsubscribe=this.store.subscribeEvents(()=>{version+=1;wake?.();});
    const write=async(chunk:string):Promise<boolean>=>{
      if(closed||response.destroyed||response.writableEnded)return false;
      if(response.write(chunk))return true;
      const drained=await waitForEventStreamDrain(response,()=>closed,EVENT_STREAM_DRAIN_TIMEOUT_MS);
      if(!drained)closed=true;
      return drained;
    };
    const checkStream = (): string | undefined => {
      if (!this.#eventStreamAuthorized(request, botId)) {
        return 'event: authorization_revoked\ndata: {"error":"unauthorized"}\n\n';
      }
      const dataEpoch = this.store.getDataEpoch();
      if (dataEpoch !== epoch) {
        return 'event: reset\ndata: ' + JSON.stringify({ reason: 'data_epoch_changed', dataEpoch }) + '\n\n';
      }
      return undefined;
    };
    try{
      while(!closed){
        const observedVersion=version;
        const notice = checkStream();
        if (notice) { await write(notice); return; }
        const retentionFloor=readEventRetentionFloor(this.store);
        if(lastId<retentionFloor&&(supplied!==undefined||retentionFloor>openingRetentionFloor)){
          await write('event: reset\ndata: '+JSON.stringify({reason:'retention_floor_advanced',dataEpoch:epoch,retentionFloor})+'\n\n');
          break;
        }
        const rows=this.store.read((db)=>db.prepare('SELECT id,bot_id,run_id,type,payload,created_at FROM events WHERE bot_id=? AND id>? ORDER BY id LIMIT 200').all(botId,lastId)) as Row[];
        if(rows.length){
          for(const row of rows){
            const reset = checkStream();
            if (reset) { await write(reset); return; }
            lastId=Number(row.id);
            const type=String(row.type);
            if(!publicEventTypes.has(type))continue;
            const data={id:lastId,dataEpoch:epoch,botId:String(row.bot_id),runId:row.run_id===null?null:String(row.run_id),type,payload:JSON.parse(String(row.payload)),createdAt:Number(row.created_at)};
            if(!await write('id: '+epoch+':'+lastId+'\nevent: '+type+'\ndata: '+JSON.stringify(data)+'\n\n'))return;
          }
          const reset = checkStream();
          if (reset) { await write(reset); return; }
          if(!await write('id: '+epoch+':'+lastId+'\nevent: cursor\ndata: '+JSON.stringify({dataEpoch:epoch,eventId:lastId})+'\n\n'))return;
          continue;
        }
        if(lastId<retentionFloor){
          lastId=retentionFloor;
          if(!await write('id: '+epoch+':'+lastId+'\nevent: cursor\ndata: '+JSON.stringify({dataEpoch:epoch,eventId:lastId})+'\n\n'))return;
          continue;
        }
        await new Promise<void>((resolve)=>{
          if(closed||version!==observedVersion){resolve();return;}
          let done=false;
          const finish=()=>{if(done)return;done=true;clearTimeout(timer);if(wake===finish)wake=undefined;resolve();};
          const timer=setTimeout(finish,15_000);
          wake=finish;
        });
        if(!closed&&!await write(': keep-alive\n\n'))return;
      }
    }finally{
      unsubscribe();response.off('close',onClose);
      this.#eventStreamResponses.delete(response);
      this.#eventStreamCount=Math.max(0,this.#eventStreamCount-1);
      const activePrincipalStreams=this.#eventStreamCountsByPrincipal.get(principalId)??0;
      if(activePrincipalStreams<=1)this.#eventStreamCountsByPrincipal.delete(principalId);
      else this.#eventStreamCountsByPrincipal.set(principalId,activePrincipalStreams-1);
      if(!response.writableEnded&&!response.destroyed)response.end();
    }
  }

  #eventStreamAuthorized(request:IncomingMessage,botId:string):boolean{
    try{
      const principal=this.#authenticate(request);
      return principal.roles.includes('client')&&principal.botIds.includes(botId);
    }catch{
      return false;
    }
  }

  #authenticate(request: IncomingMessage): Principal {
    const value = request.headers.authorization;
    const match = typeof value === 'string' ? /^Bearer ([A-Za-z0-9._~-]{32,512})$/.exec(value) : null;
    if (!match) throw new HttpError(401, 'unauthorized');
    const keyHash = createHash('sha256').update(match[1]!).digest('hex');
    const row = this.store.read((db) => db.prepare(`
      SELECT p.id,p.type,p.scope,p.status AS principalStatus,k.status AS keyStatus,k.expires_at AS expiresAt
      FROM api_keys k JOIN principals p ON p.id=k.principal_id WHERE k.key_hash=?
    `).get(keyHash)) as Row | undefined;
    if (!row || row.principalStatus !== 'active' || row.keyStatus !== 'active'
      || (row.expiresAt !== null && Number(row.expiresAt) <= Date.now())) throw new HttpError(401, 'unauthorized');
    if (row.type !== 'user' && row.type !== 'service') throw new HttpError(403, 'forbidden');
    let scope: unknown;
    try { scope = JSON.parse(String(row.scope)); } catch { throw new HttpError(403, 'forbidden'); }
    if (!isPrincipalScope(scope)) throw new HttpError(403, 'forbidden');
    return { id: String(row.id), roles: scope.roles, botIds: scope.botIds };
  }

  #requireRole(principal: Principal, role: string): void {
    if (!principal.roles.includes(role)) throw new HttpError(403, 'forbidden');
  }

  async #admitMessage(input: AdmissionInput): Promise<RunReference> {
    try {
      const existingOperationId = this.#existingAdmissionOperationId(input);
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

  #hasBot(principal: Principal, botId: string): boolean { return principal.botIds.includes(botId); }

  #decodeId(value: string): string {
    try { return decodeURIComponent(value); }
    catch { throw new HttpError(400, 'invalid_path'); }
  }

  #uniqueBotIds(values: string[]): string[] { return [...new Set(values)].slice(0, 500); }

  async #readJson(request: IncomingMessage): Promise<unknown> {
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) throw new HttpError(415, 'content_type_required');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.byteLength;
      if (size > 65_536) throw new HttpError(413, 'request_too_large');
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
    if (!server.listening) return;
    for (const response of this.#eventStreamResponses) response.destroy();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    this.logger.info({ event: 'gateway.http.closed' }, 'Gateway HTTP access closed');
  }
}

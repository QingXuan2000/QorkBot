import type { ClientRequest, ClientResponse } from './client-transport.js';
import type { GatewayStore } from '../store/sqlite-store.js';
import { readEventRetentionFloor } from '../ops/event-retention.js';

type Row = Record<string, unknown>;
const MAX_EVENT_STREAMS = 128;
const MAX_EVENT_STREAMS_PER_PRINCIPAL = 4;
const EVENT_STREAM_DRAIN_TIMEOUT_MS = 30_000;
const publicEventTypes=new Set([
  'bot.created','bot.context_reset','bot.configuration_changed','bot.deleting','bot.deleted','bot.paused','bot.resumed',
  'bot.memory_updated','bot.memory_deleted','run.admitted','run.claimed','run.cancellation_requested','run.aborted','run.settled',
  'run.recovery_started','run.recovery_manual_review','run.recovery_resumed',
  'model.response_committed','tool.awaiting_approval','approval.expired','approval.denied','approval.consumed','tool.intent_committed','tool.executing',
  'tool.succeeded','tool.failed','tool.denied','tool.protocol_failed',
]);

function json(response: ClientResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(JSON.stringify(body));
}
export function waitForEventStreamDrain(response: ClientResponse, isClosed: () => boolean, timeoutMs: number): Promise<boolean> {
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

export class ClientEventStreams {
  #eventStreamCount = 0;
  #eventStreamCountsByPrincipal = new Map<string, number>();
  #eventStreamResponses = new Set<ClientResponse>();
  constructor(private readonly store: GatewayStore, private readonly authorized: (request: ClientRequest, botId: string) => boolean) {}
  close() { for (const response of this.#eventStreamResponses) response.destroy(); }
  async stream(request:ClientRequest,response:ClientResponse,botId:string,url:URL,principalId:string):Promise<void>{
    const epoch=this.store.getDataEpoch();
    const openingRetentionFloor=readEventRetentionFloor(this.store);
    const headerCursor=request.headers['last-event-id'];
    const supplied=Array.isArray(headerCursor)?undefined:headerCursor??url.searchParams.get('cursor')??undefined;
    if(Array.isArray(headerCursor)){json(response,400,{error:'invalid_event_cursor'});return;}
    let lastId=supplied===undefined?openingRetentionFloor:0;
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
    let initialFloorCursorPending=supplied===undefined&&openingRetentionFloor>0;
    let scheduledWake:ReturnType<typeof setImmediate>|undefined;
    let lastWriteAt=Date.now();
    const onClose=()=>{closed=true;wake?.();};
    response.once('close',onClose);
    const unsubscribe=this.store.subscribeEvents(()=>{
      version+=1;
      // Several commits can arrive in one turn. Read the durable cursor once.
      if(wake&&scheduledWake===undefined)scheduledWake=setImmediate(()=>{
        scheduledWake=undefined;
        wake?.();
      });
    });
    const write=async(chunk:string):Promise<boolean>=>{
      if(closed||response.destroyed||response.writableEnded)return false;
      const writable=response.write(chunk);
      lastWriteAt=Date.now();
      if(writable)return true;
      const drained=await waitForEventStreamDrain(response,()=>closed,EVENT_STREAM_DRAIN_TIMEOUT_MS);
      if(!drained)closed=true;
      return drained;
    };
    const checkStream = (): string | undefined => {
      if (!this.authorized(request, botId)) {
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
        if(initialFloorCursorPending){
          initialFloorCursorPending=false;
          if(!await write('id: '+epoch+':'+lastId+'\nevent: cursor\ndata: '+JSON.stringify({dataEpoch:epoch,eventId:lastId})+'\n\n'))return;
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
        const heartbeatDue = await new Promise<boolean>((resolve)=>{
          if(closed||version!==observedVersion){resolve(false);return;}
          let done=false;
          const finish=(heartbeat=false)=>{if(done)return;done=true;clearTimeout(timer);if(wake===finish)wake=undefined;resolve(heartbeat);};
          const timer=setTimeout(()=>finish(true),Math.max(1,15_000-(Date.now()-lastWriteAt)));
          wake=finish;
        });
        if(heartbeatDue&&!closed&&!await write(': keep-alive\n\n'))return;
      }
    }finally{
      unsubscribe();response.off('close',onClose);
      if(scheduledWake!==undefined)clearImmediate(scheduledWake);
      this.#eventStreamResponses.delete(response);
      this.#eventStreamCount=Math.max(0,this.#eventStreamCount-1);
      const activePrincipalStreams=this.#eventStreamCountsByPrincipal.get(principalId)??0;
      if(activePrincipalStreams<=1)this.#eventStreamCountsByPrincipal.delete(principalId);
      else this.#eventStreamCountsByPrincipal.set(principalId,activePrincipalStreams-1);
      if(!response.writableEnded&&!response.destroyed)response.end();
    }
  }

}

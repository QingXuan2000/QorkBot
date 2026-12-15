import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { GatewayStore } from '../store/sqlite-store.js';
import { JsonValueSchema, type JsonValue, type ModelMessage } from './protocol/index.js';
import type { AdapterProtocol } from './routing-catalog.js';
import { parseModelInvocationSnapshot } from './model-invocation-storage.js';

export interface ProviderStateBinding {
  botId: string; invocationId: string; contextVersion: number; channelId: string; channelRevision: number;
  protocol: AdapterProtocol; upstreamModelId: string;
}
export interface ProviderStateInput extends ProviderStateBinding {
  historyDigest: string; payload: JsonValue; expiresAt?: number;
}
export interface ProviderStateRecord extends ProviderStateInput { id: string; createdAt: number; historyMessageCount?: number; }
type Row = Record<string, unknown>;
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Stores adapter-owned continuation data encrypted and bound to its complete invocation route. */
export class ProviderStateStore {
  readonly #key: Buffer;
  constructor(private readonly store: GatewayStore, encryptionKey: string, private readonly now: () => number = Date.now) {
    if (Buffer.byteLength(encryptionKey) < 32) throw new Error('MODEL_STATE_ENCRYPTION_KEY must contain at least 32 bytes.');
    this.#key = createHash('sha256').update(encryptionKey).digest();
  }

  saveInTransaction(db: DatabaseSync, input: ProviderStateInput): string {
    const payload = JsonValueSchema.parse(input.payload);
    if(!/^[a-f0-9]{64}$/.test(input.historyDigest))throw new TypeError('Provider State requires a SHA-256 history digest.');
    const createdAt = this.now(), id = randomUUID();
    if (input.expiresAt !== undefined && input.expiresAt <= createdAt) throw new RangeError('Provider State expiration must be in the future.');
    const expiresAt=input.expiresAt??createdAt+24*60*60*1000;
    const binding: ProviderStateBinding = {
      botId: input.botId, invocationId: input.invocationId, contextVersion: input.contextVersion,
      channelId: input.channelId, channelRevision: input.channelRevision, protocol: input.protocol, upstreamModelId: input.upstreamModelId,
    };
    const aad = this.#aad(id,binding,undefined,input.historyDigest);
    const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm',this.#key,nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload),'utf8'),cipher.final()]);
    const authTag = cipher.getAuthTag();
    const owner = db.prepare('SELECT r.bot_id,r.context_version,i.request_snapshot FROM model_invocations i JOIN runs r ON r.id=i.run_id WHERE i.id=?').get(input.invocationId) as Row | undefined;
    if (!owner || String(owner.bot_id)!==input.botId || Number(owner.context_version)!==input.contextVersion) throw new Error('Provider State binding does not match its Model Invocation.');
    const savedRequest=parseModelInvocationSnapshot(String(owner.request_snapshot)) as { request?: { messages?: unknown } };
    const savedMessages=savedRequest.request?.messages;
    if(!Array.isArray(savedMessages)||digest(savedMessages)!==input.historyDigest)throw new Error('Provider State history digest does not match the persisted QMP request.');
    const attempt = db.prepare('SELECT 1 FROM model_attempts WHERE invocation_id=? AND channel_id=? AND channel_revision=? AND upstream_model_id=?').get(input.invocationId,input.channelId,input.channelRevision,input.upstreamModelId);
    if (!attempt) throw new Error('Provider State binding does not match the Invocation Attempt route.');
    db.prepare(`INSERT INTO provider_states(id,bot_id,invocation_id,context_version,channel_id,channel_revision,protocol,upstream_model_id,
      upstream_response_id,history_digest,nonce,ciphertext,auth_tag,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id,input.botId,input.invocationId,input.contextVersion,input.channelId,input.channelRevision,input.protocol,input.upstreamModelId,
        null,input.historyDigest,nonce,ciphertext,authTag,createdAt,expiresAt);
    return id;
  }

  loadLatestCompatible(
    expected: Omit<ProviderStateBinding,'invocationId'>,
    messages: ModelMessage[],
  ): ProviderStateRecord | undefined {
    const row=this.store.read((db)=>db.prepare(`SELECT ps.id,ps.invocation_id AS invocationId,i.request_snapshot AS requestSnapshot
      FROM provider_states ps JOIN model_invocations i ON i.id=ps.invocation_id
      WHERE ps.bot_id=? AND ps.context_version=? AND ps.channel_id=? AND ps.channel_revision=? AND ps.protocol=? AND ps.upstream_model_id=?
        AND i.status='completed' AND (ps.expires_at IS NULL OR ps.expires_at>?)
      ORDER BY ps.created_at DESC LIMIT 1`).get(expected.botId,expected.contextVersion,expected.channelId,expected.channelRevision,expected.protocol,expected.upstreamModelId,this.now())) as Row | undefined;
    if(!row)return undefined;
    const source=parseModelInvocationSnapshot(String(row.requestSnapshot)) as {request?:{messages?:unknown}};
    const previousMessages=source.request?.messages;
    if(!Array.isArray(previousMessages)||!previousMessages.every((message)=>message!==null&&typeof message==='object'))return undefined;
    const historyDigest=digest(previousMessages);
    if(messages.length<previousMessages.length||digest(messages.slice(0,previousMessages.length))!==historyDigest)return undefined;
    const record=this.load(String(row.id),{...expected,invocationId:String(row.invocationId)});
    if(record.historyDigest!==historyDigest)return undefined;
    return {...record,historyMessageCount:previousMessages.length};
  }

  load(id: string, expected: ProviderStateBinding): ProviderStateRecord {
    const row = this.store.read((db) => db.prepare('SELECT * FROM provider_states WHERE id=?').get(id)) as Row | undefined;
    if (!row) throw new Error('Provider State was not found.');
    const binding: ProviderStateBinding = {
      botId:String(row.bot_id),invocationId:String(row.invocation_id),contextVersion:Number(row.context_version),channelId:String(row.channel_id),
      channelRevision:Number(row.channel_revision),protocol:String(row.protocol) as AdapterProtocol,upstreamModelId:String(row.upstream_model_id),
    };
    if (binding.botId!==expected.botId || binding.invocationId!==expected.invocationId || binding.contextVersion!==expected.contextVersion
      || binding.channelId!==expected.channelId || binding.channelRevision!==expected.channelRevision || binding.protocol!==expected.protocol
      || binding.upstreamModelId!==expected.upstreamModelId) throw new Error('Provider State is incompatible with the requested route or context.');
    const createdAt = Number(row.created_at), expiresAt = row.expires_at===null?undefined:Number(row.expires_at);
    if (expiresAt!==undefined && expiresAt<=this.now()) throw new Error('Provider State has expired.');
    const storedUpstreamResponseId=row.upstream_response_id===null?undefined:String(row.upstream_response_id);
    const historyDigest=row.history_digest===null?undefined:String(row.history_digest);
    if(!historyDigest)throw new Error('Provider State has no verified history digest.');
    const decipher=createDecipheriv('aes-256-gcm',this.#key,Buffer.from(row.nonce as Uint8Array));
    decipher.setAAD(this.#aad(id,binding,storedUpstreamResponseId,historyDigest));
    decipher.setAuthTag(Buffer.from(row.auth_tag as Uint8Array));
    const plaintext=Buffer.concat([decipher.update(Buffer.from(row.ciphertext as Uint8Array)),decipher.final()]).toString('utf8');
    const payload=JsonValueSchema.parse(JSON.parse(plaintext));
    return { id,...binding,historyDigest,payload,createdAt,...(expiresAt!==undefined?{expiresAt}:{}) };
  }

  #aad(id: string,binding: ProviderStateBinding,upstreamResponseId?: string,historyDigest?: string): Buffer {
    return Buffer.from(JSON.stringify({v:1,id,...binding,upstreamResponseId:upstreamResponseId??null,historyDigest:historyDigest??null}));
  }
}

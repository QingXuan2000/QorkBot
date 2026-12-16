export interface PrincipalScope {
  roles: Array<'client' | 'approver'>;
  botIds: string[];
}

export interface AdmitMessageRequest {
  message: string;
  requestId?: string;
  expectedHistoryRevision?: number;
}

export interface RunReference {
  runId: string;
  botId: string;
  admissionSequence: number;
  status: string;
  replayed: boolean;
}

export interface PublicRun {
  runId: string;
  botId: string;
  admissionSequence: number;
  status: string;
  triggerType: string;
  createdAt: number;
  updatedAt: number;
}

export interface StopRunResponse { runId: string; status: string }

export interface PublicMessage {
  id: string;
  runId: string;
  admissionSequence: number;
  contextVersion: number;
  messageOrdinal: number;
  role: string;
  source: string;
  content: string | null;
  visibility: string;
  contentTrust: string;
  instructionAuthority: string;
  provenance: string;
}

export interface PublicEvent { id:number; dataEpoch:string; botId:string; runId:string|null; type:string; payload:Record<string,unknown>; createdAt:number }
export interface EventCursor { dataEpoch: string; eventId: number }
export interface SseResetPayload { reason: 'data_epoch_changed'; dataEpoch: string }
export interface SseAuthorizationRevokedPayload { error: 'unauthorized' }

export interface PublicBot {
  id: string;
  name: string;
  lifecycleStatus: string;
  model: string;
  configRevision: number;
  contextVersion: number;
  historyRevision: number;
  availability: string;
}

export const PrincipalScopeSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['roles', 'botIds'],
  properties: {
    roles: { type: 'array', uniqueItems: true, items: { enum: ['client', 'approver'] } },
    botIds: { type: 'array', uniqueItems: true, items: { type: 'string', minLength: 1 } },
  },
} as const;

export const AdmitMessageRequestSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['message'],
  properties: {
    message: { type: 'string', minLength: 1, maxLength: 32_768 },
    requestId: { type: 'string', minLength: 1, maxLength: 200 },
    expectedHistoryRevision: { type: 'integer', minimum: 1 },
  },
} as const;

export const PublicBotSchema = {
  type: 'object', additionalProperties: true,
  required: ['id','name','lifecycleStatus','model','configRevision','contextVersion','historyRevision','availability'],
  properties: {
    id: { type: 'string', minLength: 1 }, name: { type: 'string' }, lifecycleStatus: { type: 'string' },
    model: { type: 'string', minLength: 1 }, configRevision: { type: 'integer', minimum: 1 },
    contextVersion: { type: 'integer', minimum: 1 }, historyRevision: { type: 'integer', minimum: 1 },
    availability: { enum: ['unavailable','blocked','recovering','paused','busy','available'] },
  },
} as const;

export const RunReferenceSchema = {
  type: 'object', additionalProperties: true,
  required: ['runId','botId','admissionSequence','status','replayed'],
  properties: {
    runId: { type: 'string', minLength: 1 }, botId: { type: 'string', minLength: 1 },
    admissionSequence: { type: 'integer', minimum: 1 }, status: { type: 'string' }, replayed: { type: 'boolean' },
  },
} as const;

export const PublicRunSchema = {
  type: 'object', additionalProperties: true,
  required: ['runId','botId','admissionSequence','status','triggerType','createdAt','updatedAt'],
  properties: {
    runId: { type: 'string', minLength: 1 }, botId: { type: 'string', minLength: 1 },
    admissionSequence: { type: 'integer', minimum: 1 }, status: { type: 'string' },
    triggerType: { type: 'string' }, createdAt: { type: 'integer', minimum: 0 }, updatedAt: { type: 'integer', minimum: 0 },
  },
} as const;

export const StopRunResponseSchema = {
  type: 'object', additionalProperties: true, required: ['runId','status'],
  properties: { runId: { type: 'string', minLength: 1 }, status: { type: 'string' } },
} as const;

export const PublicMessageSchema = {
  type: 'object', additionalProperties: true,
  required: ['id','runId','admissionSequence','contextVersion','messageOrdinal','role','source','content',
    'visibility','contentTrust','instructionAuthority','provenance'],
  properties: {
    id: { type: 'string', minLength: 1 }, runId: { type: 'string', minLength: 1 },
    admissionSequence: { type: 'integer', minimum: 1 }, contextVersion: { type: 'integer', minimum: 1 },
    messageOrdinal: { type: 'integer', minimum: 1 }, role: { enum: ['user','assistant','system','tool'] },
    source: { type: 'string' }, content: { type: ['string','null'] }, visibility: { const: 'public' },
    contentTrust: { enum: ['trusted','untrusted','mixed','unknown'] }, instructionAuthority: { enum: ['system','authorized_user','data'] },
    provenance: { type: 'string' },
  },
} as const;

export const ClientApiPaths = {
  bots: 'GET /api/bots',
  bot: 'GET /api/bots/{id}',
  admitMessage: 'POST /api/bots/{id}/messages',
  chat: 'POST /api/bots/{id}/chat',
  messages: 'GET /api/bots/{id}/messages',
  botEvents: 'GET /api/bots/{id}/events',
  runs: 'GET /api/bots/{id}/runs',
  run: 'GET /api/runs/{id}',
  stopRun: 'POST /api/runs/{id}/stop',
  status: 'GET /api/status',
  capabilities: 'GET /api/capabilities',
} as const;

export interface BotChatRequest { message: string; requestId?: string; stream?: boolean }
export interface BotChatResponse { botId: string; runId: string; status: 'completed'; reply: string }

export function isBotChatRequest(value: unknown): value is BotChatRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => key !== 'message' && key !== 'requestId' && key !== 'stream')) return false;
  return typeof candidate.message === 'string' && candidate.message.trim().length > 0
    && candidate.message.length <= 32_768
    && (candidate.requestId === undefined || typeof candidate.requestId === 'string'
      && candidate.requestId.trim().length > 0 && candidate.requestId.length <= 200)
    && (candidate.stream === undefined || typeof candidate.stream === 'boolean');
}

export function isBotChatResponse(value: unknown): value is BotChatResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.botId === 'string' && candidate.botId.length > 0
    && typeof candidate.runId === 'string' && candidate.runId.length > 0
    && candidate.status === 'completed' && typeof candidate.reply === 'string';
}

export function isAdmitMessageRequest(value: unknown): value is AdmitMessageRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => key !== 'message' && key !== 'requestId' && key !== 'expectedHistoryRevision')) return false;
  return typeof candidate.message === 'string'
    && candidate.message.trim().length > 0
    && candidate.message.length <= 32_768
    && (candidate.requestId === undefined || typeof candidate.requestId === 'string'
      && candidate.requestId.trim().length > 0 && candidate.requestId.length <= 200)
    && (candidate.expectedHistoryRevision === undefined || Number.isSafeInteger(candidate.expectedHistoryRevision)
      && Number(candidate.expectedHistoryRevision) > 0);
}

export function isPrincipalScope(value: unknown): value is PrincipalScope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => key !== 'roles' && key !== 'botIds')) return false;
  return Array.isArray(candidate.roles)
    && candidate.roles.every((role) => role === 'client' || role === 'approver')
    && new Set(candidate.roles).size === candidate.roles.length
    && Array.isArray(candidate.botIds)
    && candidate.botIds.every((botId) => typeof botId === 'string' && botId.length > 0)
    && new Set(candidate.botIds).size === candidate.botIds.length;
}

export const PublicEventSchema = {
  type: 'object',
  additionalProperties: true,
  required: ['id','dataEpoch','botId','runId','type','payload','createdAt'],
  properties: {
    id: { type: 'integer', minimum: 1 },
    dataEpoch: { type: 'string', minLength: 1 },
    botId: { type: 'string', minLength: 1 },
    runId: { type: ['string','null'] },
    type: { type: 'string', minLength: 1 },
    payload: { type: 'object' },
    createdAt: { type: 'integer', minimum: 0 },
  },
} as const;

const dataEpochPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isEventCursor(value: unknown): value is EventCursor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.dataEpoch === 'string' && dataEpochPattern.test(candidate.dataEpoch)
    && Number.isSafeInteger(candidate.eventId) && Number(candidate.eventId) >= 0;
}

export function parseEventCursor(value: string): EventCursor | undefined {
  const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(0|[1-9][0-9]*)$/i.exec(value);
  if (!match || !Number.isSafeInteger(Number(match[2]))) return undefined;
  return { dataEpoch: match[1]!, eventId: Number(match[2]) };
}

export function isPublicEvent(value: unknown): value is PublicEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return Number.isSafeInteger(candidate.id) && Number(candidate.id) > 0
    && typeof candidate.dataEpoch === 'string' && dataEpochPattern.test(candidate.dataEpoch)
    && typeof candidate.botId === 'string' && candidate.botId.length > 0
    && (candidate.runId === null || typeof candidate.runId === 'string')
    && typeof candidate.type === 'string' && candidate.type.length > 0
    && candidate.payload !== null && typeof candidate.payload === 'object' && !Array.isArray(candidate.payload)
    && Number.isSafeInteger(candidate.createdAt) && Number(candidate.createdAt) >= 0;
}

export function isSseResetPayload(value: unknown): value is SseResetPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return candidate.reason === 'data_epoch_changed'
    && typeof candidate.dataEpoch === 'string' && dataEpochPattern.test(candidate.dataEpoch);
}

export function isSseAuthorizationRevokedPayload(value: unknown): value is SseAuthorizationRevokedPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return candidate.error === 'unauthorized';
}

function requiredRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (keys.some((key) => !Object.hasOwn(candidate, key))) return undefined;
  return candidate;
}

function nonEmptyString(value: unknown): value is string { return typeof value === 'string' && value.length > 0; }
function safeIntegerAtLeast(value: unknown, minimum: number): value is number {
  return Number.isSafeInteger(value) && Number(value) >= minimum;
}

export function isPublicBot(value: unknown): value is PublicBot {
  const item = requiredRecord(value, ['id','name','lifecycleStatus','model','configRevision','contextVersion','historyRevision','availability']);
  return Boolean(item && nonEmptyString(item.id) && typeof item.name === 'string'
    && nonEmptyString(item.lifecycleStatus) && nonEmptyString(item.model)
    && safeIntegerAtLeast(item.configRevision, 1) && safeIntegerAtLeast(item.contextVersion, 1)
    && safeIntegerAtLeast(item.historyRevision, 1)
    && ['unavailable','blocked','recovering','paused','busy','available'].includes(String(item.availability)));
}

export function isRunReference(value: unknown): value is RunReference {
  const item = requiredRecord(value, ['runId','botId','admissionSequence','status','replayed']);
  return Boolean(item && nonEmptyString(item.runId) && nonEmptyString(item.botId)
    && safeIntegerAtLeast(item.admissionSequence, 1) && nonEmptyString(item.status) && typeof item.replayed === 'boolean');
}

export function isPublicRun(value: unknown): value is PublicRun {
  const item = requiredRecord(value, ['runId','botId','admissionSequence','status','triggerType','createdAt','updatedAt']);
  return Boolean(item && nonEmptyString(item.runId) && nonEmptyString(item.botId)
    && safeIntegerAtLeast(item.admissionSequence, 1) && nonEmptyString(item.status) && nonEmptyString(item.triggerType)
    && safeIntegerAtLeast(item.createdAt, 0) && safeIntegerAtLeast(item.updatedAt, 0));
}

export function isStopRunResponse(value: unknown): value is StopRunResponse {
  const item = requiredRecord(value, ['runId','status']);
  return Boolean(item && nonEmptyString(item.runId) && nonEmptyString(item.status));
}

export function isPublicMessage(value: unknown): value is PublicMessage {
  const item = requiredRecord(value, ['id','runId','admissionSequence','contextVersion','messageOrdinal','role','source','content',
    'visibility','contentTrust','instructionAuthority','provenance']);
  return Boolean(item && nonEmptyString(item.id) && nonEmptyString(item.runId)
    && safeIntegerAtLeast(item.admissionSequence, 1) && safeIntegerAtLeast(item.contextVersion, 1)
    && safeIntegerAtLeast(item.messageOrdinal, 1) && ['user','assistant','system','tool'].includes(String(item.role))
    && nonEmptyString(item.source) && (item.content === null || typeof item.content === 'string')
    && item.visibility === 'public' && ['trusted','untrusted','mixed','unknown'].includes(String(item.contentTrust))
    && ['system','authorized_user','data'].includes(String(item.instructionAuthority)) && typeof item.provenance === 'string');
}

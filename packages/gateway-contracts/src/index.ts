export interface PrincipalScope {
  roles: Array<'client' | 'approver'>;
  botIds: string[];
  allBots?: boolean;
}

/** Latest reported input usage in the Bot's current context; null means unavailable. */
export interface ContextUsage {
  inputTokens: number | null;
  contextWindow: number | null;
  measuredAt: number | null;
}

export interface MessageContentPart {
  type: 'text' | 'image' | 'audio' | 'video' | 'file';
  text?: string;
  name?: string;
  source?: { type: 'inline'; mediaType: string; data: string } | { type: 'url'; url: string };
}

export interface AdmitMessageRequest {
  message?: string;
  parts?: MessageContentPart[];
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

export type ApprovalGrantScope = 'once' | 'session' | 'always';
export interface PendingToolApproval {
  approvalId: string; runId: string; toolCallId: string; toolName: string;
  arguments: Record<string, unknown>; status: string; requestDigest: string;
  createdAt: number; deadlineAt: number; onceOnly: boolean;
  resolvedTargetPath: string | null; permissionRule: string | null;
}
export interface ToolApprovalDecision {
  decision: 'approve' | 'deny'; answer?: string; grantScope?: ApprovalGrantScope;
}
export interface ToolApprovalResponse {
  approvalId: string; runId: string; status: string; replayed: boolean; resume: boolean;
}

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
  toolNames?: string[];
  toolCalls?: Array<{ id: string; name: string; status: string }>;
}

export interface PublicEvent { id:number; dataEpoch:string; botId:string; runId:string|null; type:string; payload:Record<string,unknown>; createdAt:number }
export interface EventCursor { dataEpoch: string; eventId: number }
export interface SseResetPayload { reason: 'data_epoch_changed'; dataEpoch: string }
export interface SseAuthorizationRevokedPayload { error: 'unauthorized' }

export const BOT_AVATAR_SHAPES = [
  'clover',
  'flower',
  'triangle',
  'square',
  'blob',
  'ghost',
  'circle',
  'drop',
  'star',
  'droid',
  'mech',
  'alien',
  'hexagon',
  'cat',
  'cloud',
  'pill',
  'pebble',
  'puddle',
] as const;

export type BotAvatarShape = typeof BOT_AVATAR_SHAPES[number];

export interface PublicBot {
  id: string;
  name: string;
  lifecycleStatus: string;
  model: string;
  configRevision: number;
  contextVersion: number;
  historyRevision: number;
  availability: string;
  lastAssistantMessage: string | null;
  avatarType?: BotAvatarShape;
  avatarColor?: string;
}

export const PrincipalScopeSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['roles', 'botIds'],
  properties: {
    roles: { type: 'array', uniqueItems: true, items: { enum: ['client', 'approver'] } },
    botIds: { type: 'array', uniqueItems: true, items: { type: 'string', minLength: 1 } },
    allBots: { type: 'boolean' },
  },
} as const;

export const AdmitMessageRequestSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    message: { type: 'string', minLength: 1, maxLength: 32_768 },
    parts: { type: 'array', minItems: 1, maxItems: 8 },
    requestId: { type: 'string', minLength: 1, maxLength: 200 },
    expectedHistoryRevision: { type: 'integer', minimum: 1 },
  },
} as const;

export const PublicBotSchema = {
  type: 'object', additionalProperties: true,
  required: ['id','name','lifecycleStatus','model','configRevision','contextVersion','historyRevision','availability','lastAssistantMessage'],
  properties: {
    id: { type: 'string', minLength: 1 }, name: { type: 'string' }, lifecycleStatus: { type: 'string' },
    model: { type: 'string', minLength: 1 }, configRevision: { type: 'integer', minimum: 1 },
    contextVersion: { type: 'integer', minimum: 1 }, historyRevision: { type: 'integer', minimum: 1 },
    availability: { enum: ['unavailable','recovering','paused','busy','available'] },
    lastAssistantMessage: {
      oneOf: [
        { type: 'string', minLength: 1, maxLength: 240 },
        { type: 'null' },
      ],
    },
    avatarType: { enum: BOT_AVATAR_SHAPES },
    avatarColor: { type: 'string', pattern: '^#[0-9a-f]{6}$' },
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
    toolNames: { type: 'array', items: { type: 'string' } },
    toolCalls: { type: 'array', items: { type: 'object', required: ['id', 'name', 'status'],
      properties: { id: { type: 'string' }, name: { type: 'string' }, status: { type: 'string' } } } },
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

export interface BotChatRequest { message?: string; parts?: MessageContentPart[]; requestId?: string; stream?: boolean }
export interface BotChatResponse { botId: string; runId: string; status: 'completed'; reply: string }

export function isBotChatRequest(value: unknown): value is BotChatRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => key !== 'message' && key !== 'parts' && key !== 'requestId' && key !== 'stream')) return false;
  return requestHasContent(candidate)
    && (candidate.requestId === undefined || typeof candidate.requestId === 'string'
      && candidate.requestId.trim().length > 0 && candidate.requestId.length <= 200)
    && (candidate.stream === undefined || typeof candidate.stream === 'boolean');
}

function requestHasContent(candidate: Record<string, unknown>): boolean {
  const messageOk = candidate.message === undefined || typeof candidate.message === 'string'
    && candidate.message.trim().length > 0 && candidate.message.length <= 32_768;
  const partsOk = candidate.parts === undefined || validMessageParts(candidate.parts);
  const hasMessage = typeof candidate.message === 'string' && candidate.message.trim().length > 0;
  const hasParts = Array.isArray(candidate.parts) && candidate.parts.length > 0;
  return messageOk && partsOk && (hasMessage || hasParts);
}

function validMessageParts(value: unknown): boolean {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) return false;
  let bytes = 0;
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const part = item as Record<string, unknown>;
    if (part.type === 'text') {
      if (typeof part.text !== 'string' || part.text.length > 32_768) return false;
      bytes += part.text.length;
      continue;
    }
    if (!['image', 'audio', 'video', 'file'].includes(String(part.type)) || !part.source || typeof part.source !== 'object' || Array.isArray(part.source)) return false;
    const source = part.source as Record<string, unknown>;
    if (source.type === 'inline') {
      if (typeof source.mediaType !== 'string' || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(source.mediaType)
        || typeof source.data !== 'string' || source.data.length < 1 || source.data.length > 5_500_000
        || !/^[A-Za-z0-9+/]+={0,2}$/.test(source.data)) return false;
      bytes += source.data.length;
    } else if (source.type === 'url') {
      if (typeof source.url !== 'string' || source.url.length < 1 || source.url.length > 2_048) return false;
    } else return false;
    if (part.name !== undefined && (typeof part.name !== 'string' || part.name.length > 256)) return false;
  }
  return bytes <= 5_500_000;
}

/** Persist either plain text or a structured multimodal envelope. */
export function storedMessageContent(input: { message?: string; parts?: MessageContentPart[] }): string {
  if (input.parts?.length) {
    const parts: MessageContentPart[] = [];
    if (input.message?.trim()) parts.push({ type: 'text', text: input.message });
    parts.push(...input.parts);
    return JSON.stringify({ kind: 'qorkbot.content', parts });
  }
  return input.message ?? '';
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
  if (Object.keys(candidate).some((key) => key !== 'message' && key !== 'parts' && key !== 'requestId' && key !== 'expectedHistoryRevision')) return false;
  return requestHasContent(candidate)
    && (candidate.requestId === undefined || typeof candidate.requestId === 'string'
      && candidate.requestId.trim().length > 0 && candidate.requestId.length <= 200)
    && (candidate.expectedHistoryRevision === undefined || Number.isSafeInteger(candidate.expectedHistoryRevision)
      && Number(candidate.expectedHistoryRevision) > 0);
}

export function isPrincipalScope(value: unknown): value is PrincipalScope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => key !== 'roles' && key !== 'botIds' && key !== 'allBots')) return false;
  return Array.isArray(candidate.roles)
    && candidate.roles.every((role) => role === 'client' || role === 'approver')
    && new Set(candidate.roles).size === candidate.roles.length
    && Array.isArray(candidate.botIds)
    && (candidate.allBots === undefined || typeof candidate.allBots === 'boolean')
    && !(candidate.allBots === true && candidate.botIds.length > 0)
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
export function isBotAvatarShape(value: unknown): value is BotAvatarShape {
  return typeof value === 'string' && BOT_AVATAR_SHAPES.includes(value as BotAvatarShape);
}
export function isBotAvatarColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
}

export function isPublicBot(value: unknown): value is PublicBot {
  const item = requiredRecord(value, ['id','name','lifecycleStatus','model','configRevision','contextVersion','historyRevision','availability','lastAssistantMessage']);
  return Boolean(item && nonEmptyString(item.id) && typeof item.name === 'string'
    && nonEmptyString(item.lifecycleStatus) && nonEmptyString(item.model)
    && safeIntegerAtLeast(item.configRevision, 1) && safeIntegerAtLeast(item.contextVersion, 1)
    && safeIntegerAtLeast(item.historyRevision, 1)
    && ['unavailable','recovering','paused','busy','available'].includes(String(item.availability))
    && (item.lastAssistantMessage === null
      || nonEmptyString(item.lastAssistantMessage) && item.lastAssistantMessage.length <= 240)
    && (item.avatarType === undefined || isBotAvatarShape(item.avatarType))
    && (item.avatarColor === undefined || isBotAvatarColor(item.avatarColor)));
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
    && ['system','authorized_user','data'].includes(String(item.instructionAuthority)) && typeof item.provenance === 'string'
    && (item.toolNames === undefined || Array.isArray(item.toolNames) && item.toolNames.every((name) => typeof name === 'string'))
    && (item.toolCalls === undefined || Array.isArray(item.toolCalls) && item.toolCalls.every((tool) =>
      Boolean(tool && typeof tool === 'object' && ['id', 'name', 'status'].every((key) => typeof (tool as Record<string, unknown>)[key] === 'string')))));
}

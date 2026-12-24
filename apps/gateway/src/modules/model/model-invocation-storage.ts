import { canonicalToolName, isToolVisible } from './permitted-tools.js';
import { delegationTools } from './delegation-permissions.js';
import { createHash, randomUUID } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';
import { z } from 'zod';
import type { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';
import { JsonValueSchema, ModelRequestSchema, ModelUsageSchema } from './protocol/index.js';
import { ContextBuilder, ContextLimitError, type ContextSnapshot } from './context-builder.js';
import { parseStoredExecutionReceiptPayload } from '../execution/receipt-storage.js';
import type { ProviderStateStore } from './provider-state-store.js';

type Row = Record<string, unknown>;
type HistoryMessageReference = { kind: 'message'; id: string; digest: string; admissionSequence?: number } | { kind: 'inline'; message: Row; digest: string };
type StoredContextSnapshot = ContextSnapshot & { historyMessageRefs?: unknown };
const REQUEST_SNAPSHOT_COMPRESSION_THRESHOLD_BYTES = 4_096;
const MAX_REQUEST_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const RUN_INPUT_SNAPSHOT_COMPRESSION_THRESHOLD_BYTES = 4_096;
const MAX_RUN_INPUT_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const RUN_TAINT_SOURCES_COMPRESSION_THRESHOLD_BYTES = 1_024;
const MAX_RUN_TAINT_SOURCES_BYTES = 8 * 1024 * 1024;

class ModelBudgetExceededError extends Error {
  readonly code = 'model_budget_exceeded';
  constructor() { super('Monthly model reservation limit reached.'); }
}

function validateRunTaintSources(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 100_000
    || value.some((source) => typeof source !== 'string' || source.length > 4_096)) {
    throw new Error('Run taint sources are invalid.');
  }
  return value as string[];
}

export function serializeRunTaintSources(sources: readonly string[]): string {
  const serialized = JSON.stringify(validateRunTaintSources(sources));
  const bytes = Buffer.from(serialized, 'utf8');
  if (bytes.byteLength > MAX_RUN_TAINT_SOURCES_BYTES) throw new Error('Run taint sources exceed the storage limit.');
  if (bytes.byteLength <= RUN_TAINT_SOURCES_COMPRESSION_THRESHOLD_BYTES) return serialized;
  const compressed = deflateSync(bytes);
  // Keep the persisted value an array to satisfy the schema's json_type(...)=array constraint.
  const envelope = JSON.stringify([{
    kind: 'compressed_run_taint_sources', version: 1, encoding: 'deflate-base64',
    byteLength: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex'),
    data: compressed.toString('base64'),
  }]);
  return Buffer.byteLength(envelope, 'utf8') < bytes.byteLength * 0.9 ? envelope : serialized;
}

export function parseRunTaintSources(serialized: string): string[] {
  const parsed = JSON.parse(serialized) as unknown;
  if (!Array.isArray(parsed)) throw new Error('Run taint sources are invalid.');
  const marker = parsed.length === 1 && parsed[0] && typeof parsed[0] === 'object' && !Array.isArray(parsed[0])
    ? parsed[0] as Row : undefined;
  if (!marker || marker.kind !== 'compressed_run_taint_sources') return validateRunTaintSources(parsed);
  if (marker.version !== 1 || marker.encoding !== 'deflate-base64'
    || !Number.isSafeInteger(marker.byteLength) || Number(marker.byteLength) < 0
    || Number(marker.byteLength) > MAX_RUN_TAINT_SOURCES_BYTES
    || typeof marker.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(marker.sha256)
    || typeof marker.data !== 'string' || marker.data.length > MAX_RUN_TAINT_SOURCES_BYTES * 2) {
    throw new Error('Compressed Run taint source metadata is invalid.');
  }
  const compressed = Buffer.from(marker.data, 'base64');
  if (compressed.toString('base64') !== marker.data) throw new Error('Compressed Run taint source encoding is invalid.');
  let bytes: Buffer;
  try { bytes = inflateSync(compressed, { maxOutputLength: MAX_RUN_TAINT_SOURCES_BYTES }); }
  catch (error) { throw new Error('Compressed Run taint sources cannot be inflated.', { cause: error }); }
  if (bytes.byteLength !== marker.byteLength || createHash('sha256').update(bytes).digest('hex') !== marker.sha256) {
    throw new Error('Compressed Run taint source digest does not match.');
  }
  return validateRunTaintSources(JSON.parse(bytes.toString('utf8')) as unknown);
}

function serializeSnapshot(value: unknown, kind: string, threshold: number): string {
  const serialized = JSON.stringify(value);
  const bytes = Buffer.from(serialized, 'utf8');
  if (bytes.byteLength <= threshold) return serialized;
  const compressed = deflateSync(bytes);
  const envelope = JSON.stringify({
    kind, version: 1, encoding: 'deflate-base64',
    byteLength: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex'),
    data: compressed.toString('base64'),
  });
  return Buffer.byteLength(envelope, 'utf8') < bytes.byteLength * 0.9 ? envelope : serialized;
}

function parseSnapshot(serialized: string, kind: string, maxBytes: number, label: string): Row {
  const parsed = JSON.parse(serialized) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || (parsed as Row).kind !== kind) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(label + ' snapshot is invalid.');
    return parsed as Row;
  }
  const envelope = parsed as Row;
  if (envelope.version !== 1 || envelope.encoding !== 'deflate-base64'
    || !Number.isSafeInteger(envelope.byteLength) || Number(envelope.byteLength) < 0
    || Number(envelope.byteLength) > maxBytes
    || typeof envelope.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.sha256)
    || typeof envelope.data !== 'string' || envelope.data.length > maxBytes * 2) {
    throw new Error('Compressed ' + label + ' snapshot metadata is invalid.');
  }
  const compressed = Buffer.from(envelope.data, 'base64');
  if (compressed.toString('base64') !== envelope.data) throw new Error('Compressed ' + label + ' snapshot encoding is invalid.');
  let bytes: Buffer;
  try { bytes = inflateSync(compressed, { maxOutputLength: maxBytes }); }
  catch (error) { throw new Error('Compressed ' + label + ' snapshot cannot be inflated.', { cause: error }); }
  if (bytes.byteLength !== envelope.byteLength || createHash('sha256').update(bytes).digest('hex') !== envelope.sha256) {
    throw new Error('Compressed ' + label + ' snapshot digest does not match.');
  }
  const value = JSON.parse(bytes.toString('utf8')) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Decompressed ' + label + ' snapshot is invalid.');
  return value as Row;
}

export function serializeRunInputSnapshot(value: unknown): string {
  return serializeSnapshot(value, 'compressed_run_input_snapshot', RUN_INPUT_SNAPSHOT_COMPRESSION_THRESHOLD_BYTES);
}
export function parseRunInputSnapshot(serialized: string): StoredContextSnapshot {
  return parseSnapshot(serialized, 'compressed_run_input_snapshot', MAX_RUN_INPUT_SNAPSHOT_BYTES, 'Run input') as unknown as StoredContextSnapshot;
}
export function serializeModelInvocationSnapshot(value: unknown): string {
  return serializeSnapshot(value, 'compressed_model_invocation_snapshot', REQUEST_SNAPSHOT_COMPRESSION_THRESHOLD_BYTES);
}
export function parseModelInvocationSnapshot(serialized: string): Row {
  return parseSnapshot(serialized, 'compressed_model_invocation_snapshot', MAX_REQUEST_SNAPSHOT_BYTES, 'Model Invocation');
}
const failureSchema = z.strictObject({ category: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), upstreamStatus: z.number().int().min(100).max(599).optional(), retryAfterMs: z.number().int().nonnegative().optional() });
const baseInvocationSchema = z.strictObject({ runId: z.string().min(1), invocationId: z.string().min(1), now: z.number().int().nonnegative() });
const dispatchSchema = baseInvocationSchema.extend({ deadlineMs: z.number().int().positive() });
const pricingSchema = z.strictObject({ channelModelId: z.string().min(1), revision: z.number().int().positive(), currency: z.string().length(3),
  inputMicrosPerMillion: z.number().int().nonnegative(), outputMicrosPerMillion: z.number().int().nonnegative(),
  cachedInputMicrosPerMillion: z.number().int().nonnegative().nullable(), effectiveAt: z.number().int().nonnegative(), createdAt: z.number().int().nonnegative() });
const routeSchema = z.strictObject({
  logicalModelId: z.string().min(1), providerId: z.string().min(1), baseUrl: z.string().min(1), channelId: z.string().min(1),
  channelRevision: z.number().int().positive(), channelModelId: z.string().min(1),
  protocol: z.enum(['mock', 'openai-responses', 'openai-chat', 'anthropic-messages', 'google-generate-content']),
  upstreamModelId: z.string().min(1), credentialRef: z.string().nullable(), adapterConfig: z.record(z.string(), z.unknown()),
  capabilities: z.array(z.enum(['text', 'tools', 'vision', 'json', 'streaming', 'reasoning'])),
  contextWindow: z.number().int().positive().optional(), maxOutputTokens: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive(),
  attemptLimit: z.number().int().positive(), routingStrategy: z.enum(['fixed', 'priority', 'weighted']), allowFailover: z.boolean(),
  allowCrossProviderFailover: z.boolean(), maxConcurrentRequests: z.number().int().positive().nullable(), pricing: pricingSchema.optional(),
});
const retrySchema = z.strictObject({
  runId: z.string().min(1), invocationId: z.string().min(1), attemptNumber: z.number().int().positive(),
  route: routeSchema, request: ModelRequestSchema, reservationMicros: z.number().int().nonnegative(), now: z.number().int().nonnegative(),
});
const toolDescriptorSchema = z.strictObject({ name: z.string().min(1).max(128), description: z.string().max(4096), parameters: z.record(z.string(), z.unknown()) });
const workspaceProfileSchema = z.strictObject({
  agents: z.string().max(24_000).optional(),
  identity: z.string().max(24_000).optional(),
  soul: z.string().max(24_000).optional(),
  tools: z.string().max(24_000).optional(),
  user: z.string().max(24_000).optional(),
  memory: z.string().max(24_000).optional(),
}).refine((profile) => Object.values(profile).reduce((total, value) => total + (value?.length ?? 0), 0) <= 24_000,
  'Bot workspace profile exceeds the context limit.');
const prepareSchema = z.strictObject({ runId: z.string().min(1), route: routeSchema, tools: z.array(toolDescriptorSchema).max(128),
  delegationCallId: z.string().min(1).optional(),
  contextCharacterLimit: z.number().int().min(1_000).max(1_000_000), reservationMicros: z.number().int().nonnegative(), now: z.number().int().nonnegative(),
  skillCatalog: z.string().max(16_384).optional(), workspaceProfile: workspaceProfileSchema.optional() });
const MAX_STAGED_RESPONSE_BYTES = 8 * 1024 * 1024;
const responseChunkSchema = z.strictObject({ invocationId: z.string().min(1), attemptNumber: z.number().int().positive(), chunkIndex: z.number().int().nonnegative(),
  chunkCount: z.number().int().positive().max(64), payloadSha256: z.string().regex(/^[a-f0-9]{64}$/), chunkBase64: z.string().min(1).max(220_000), now: z.number().int().nonnegative() });
const responseCommitSchema = z.strictObject({ runId: z.string().min(1), invocationId: z.string().min(1), attemptNumber: z.number().int().positive(),
  route: routeSchema, requestHistoryDigest: z.string().regex(/^[a-f0-9]{64}$/), usage: ModelUsageSchema.nullable(), estimatedCost: z.number().int().nonnegative().nullable(),
  toolCallIds: z.array(z.string().uuid()).max(128), preserveAffinity: z.boolean(), payloadSha256: z.string().regex(/^[a-f0-9]{64}$/),
  inlineBase64: z.string().min(1).max(32768).optional(), chunkCount: z.number().int().positive().max(64), now: z.number().int().nonnegative(),
  settle: z.boolean().optional() });
const responsePayloadSchema = z.strictObject({ text: z.string(), calls: z.array(z.strictObject({ providerToolCallId: z.string().min(1), name: z.string().min(1), arguments: z.record(z.string(), JsonValueSchema) })).max(128),
  providerStatePayload: JsonValueSchema.optional() });
const retryableFailureSchema = z.strictObject({ invocationId: z.string().min(1), channelId: z.string().min(1), attemptNumber: z.number().int().positive(),
  failure: z.strictObject({ code: z.string().min(1), upstreamStatus: z.number().int().min(100).max(599), retryAfterMs: z.number().int().nonnegative().optional() }), now: z.number().int().nonnegative() });
const knownFailureSchema = baseInvocationSchema.extend({ failure: z.strictObject({ category: z.string().min(1), code: z.string().min(1), upstreamStatus: z.number().int().min(100).max(599) }) });
const unknownSchema = baseInvocationSchema.extend({ providerFailure: failureSchema.optional() });
const rejectedSchema = baseInvocationSchema.extend({ attemptNumber: z.number().int().positive(), channelId: z.string().min(1), providerFailure: failureSchema.extend({ upstreamStatus: z.number().int().min(400).max(599) }) });

function configuredProviderOptions(route: z.infer<typeof routeSchema>): Record<string, Record<string, import('./protocol/index.js').JsonValue>> | undefined {
  const models = route.adapterConfig.models;
  if (!Array.isArray(models)) return undefined;
  const model = models.find((value) => value !== null && typeof value === 'object' && !Array.isArray(value)
    && (value as Record<string, unknown>).id === route.upstreamModelId) as Record<string, unknown> | undefined;
  const options = model?.providerOptions;
  if (options === null || typeof options !== 'object' || Array.isArray(options)) return undefined;
  const selected = (options as Record<string, unknown>)[route.protocol];
  if (selected === null || typeof selected !== 'object' || Array.isArray(selected)) return undefined;
  return { [route.protocol]: selected as Record<string, import('./protocol/index.js').JsonValue> };
}

export function historyMessageDigest(row: Row): string {
  const message = {
    id: String(row.id), runId: String(row.runId), admissionSequence: Number(row.admissionSequence),
    messageOrdinal: Number(row.messageOrdinal), role: String(row.role), source: String(row.source),
    content: row.content, contentTrust: String(row.contentTrust),
    instructionAuthority: String(row.instructionAuthority), provenance: row.provenance,
  };
  return createHash('sha256').update(JSON.stringify(message)).digest('hex');
}

export function compactRunInputSnapshotForStorage(value: unknown): StoredContextSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Run input snapshot is invalid.');
  const snapshot = value as StoredContextSnapshot;
  if (Object.hasOwn(snapshot, 'historyMessageRefs')) return snapshot;
  if (typeof snapshot.runId !== 'string' || !Array.isArray(snapshot.messages)) {
    throw new Error('Run history snapshot has no Run ID or message list.');
  }
  const refs = snapshot.messages.map((value): HistoryMessageReference => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Run history message is invalid.');
    const message = value as Row;
    if (message.id === 'heartbeat:' + snapshot.runId && message.runId === snapshot.runId && message.source === 'heartbeat') {
      return { kind: 'inline', message, digest: historyMessageDigest(message) };
    }
    if (typeof message.id !== 'string' || message.id.length === 0) throw new Error('Run history message has no stable ID.');
    return { kind: 'message', id: message.id, digest: historyMessageDigest(message),
      ...(Number.isSafeInteger(message.admissionSequence) && Number(message.admissionSequence) > 0
        ? { admissionSequence: Number(message.admissionSequence) } : {}) };
  });
  return { ...snapshot, messages: [], historyMessageRefs: refs };
}

function resolveHistoryMessageReferences(
  db: import('node:sqlite').DatabaseSync,
  botId: string,
  runId: string,
  refs: HistoryMessageReference[],
): Row[] {
  const messageRefs = refs.filter((ref): ref is Extract<HistoryMessageReference, { kind: 'message' }> => ref.kind === 'message');
  const ids = messageRefs.map((ref) => ref.id);
  if (new Set(ids).size !== ids.length) throw new Error('Run history contains duplicate message references.');
  const hasAdmissionSequences = messageRefs.every((ref) => Number.isSafeInteger(ref.admissionSequence) && Number(ref.admissionSequence) > 0);
  const rows = ids.length === 0 ? [] : hasAdmissionSequences
    ? db.prepare(`SELECT m.id,m.run_id AS runId,m.message_ordinal AS messageOrdinal,m.role,m.source,m.content,
        m.content_trust AS contentTrust,m.instruction_authority AS instructionAuthority,m.provenance
      FROM json_each(?) AS refs JOIN messages m ON m.id=refs.value WHERE m.bot_id=?`)
      .all(JSON.stringify(ids), botId) as Row[]
    : db.prepare(`SELECT m.id,m.run_id AS runId,r.admission_sequence AS admissionSequence,
      m.message_ordinal AS messageOrdinal,m.role,m.source,m.content,m.content_trust AS contentTrust,
      m.instruction_authority AS instructionAuthority,m.provenance
    FROM json_each(?) AS refs JOIN messages m ON m.id=refs.value JOIN runs r ON r.id=m.run_id
    WHERE m.bot_id=?`).all(JSON.stringify(ids), botId) as Row[];
  if (rows.length !== ids.length) throw new Error('Run history message reference is missing or belongs to another Bot.');
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  const refById = new Map(messageRefs.map((ref) => [ref.id, ref]));
  for (const row of rows) {
    const ref = refById.get(String(row.id));
    if (hasAdmissionSequences && ref) row.admissionSequence = ref.admissionSequence;
    if (historyMessageDigest(row) !== ref?.digest) {
      throw new Error('Run history message reference digest does not match its canonical message.');
    }
  }
  return refs.map((ref) => {
    if (ref.kind === 'inline') {
      if (ref.message.id !== 'heartbeat:' + runId || ref.message.runId !== runId || ref.message.source !== 'heartbeat'
        || historyMessageDigest(ref.message) !== ref.digest) {
        throw new Error('Run history contains an unsupported inline message.');
      }
      return ref.message;
    }
    const row = byId.get(ref.id);
    if (!row) throw new Error('Run history message reference could not be resolved.');
    return row;
  });
}

function compactAndResolveRunHistory(
  db: import('node:sqlite').DatabaseSync,
  run: Row,
  originalSnapshot: StoredContextSnapshot,
): { snapshot: ContextSnapshot } {
  const runId = String(run.id), botId = String(run.bot_id);
  let refs: HistoryMessageReference[];
  let snapshot = originalSnapshot;
  if (Object.hasOwn(originalSnapshot, 'historyMessageRefs')) {
    if (!Array.isArray(originalSnapshot.historyMessageRefs)) throw new Error('Compact Run history references are invalid.');
    if (!Array.isArray(originalSnapshot.messages) || originalSnapshot.messages.length !== 0) {
      throw new Error('Compact Run history snapshot contains inline messages.');
    }
    refs = originalSnapshot.historyMessageRefs.map((value): HistoryMessageReference => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Run history reference is invalid.');
      const ref = value as Row;
      if (ref.kind === 'inline' && ref.message && typeof ref.message === 'object' && !Array.isArray(ref.message)) {
        if (typeof ref.digest === 'string' && /^[a-f0-9]{64}$/.test(ref.digest)) {
          return { kind: 'inline', message: ref.message as Row, digest: ref.digest };
        }
        throw new Error('Run inline history reference digest is invalid.');
      }
      if (ref.kind === 'message' && typeof ref.id === 'string' && ref.id.length > 0
        && typeof ref.digest === 'string' && /^[a-f0-9]{64}$/.test(ref.digest)) {
        return { kind: 'message', id: ref.id, digest: ref.digest,
          ...(Number.isSafeInteger(ref.admissionSequence) && Number(ref.admissionSequence) > 0
            ? { admissionSequence: Number(ref.admissionSequence) } : {}) };
      }
      throw new Error('Run history reference is invalid.');
    });
  } else {
    const compact = compactRunInputSnapshotForStorage({ ...originalSnapshot, runId });
    refs = compact.historyMessageRefs as HistoryMessageReference[];
    const changed = db.prepare("UPDATE runs SET input_snapshot=? WHERE id=? AND status='running' AND input_snapshot=?")
      .run(serializeRunInputSnapshot(compact), runId, String(run.input_snapshot));
    if (changed.changes !== 1) throw new Error('Run history snapshot changed during compaction.');
    snapshot = compact;
  }
  const historyMessages = resolveHistoryMessageReferences(db, botId, runId, refs);
  return { snapshot: { ...snapshot, messages: historyMessages } };
}

type SettleCompletedRun = (
  database: import('node:sqlite').DatabaseSync,
  input: { runId: string; target: 'completed'; finalContent: string },
  now: number,
) => void;

export function registerModelInvocationStorageCommands(
  processor: StorageWriteCommandProcessor,
  getProviderStates: () => ProviderStateStore | undefined = () => undefined,
  settleCompletedRun?: SettleCompletedRun,
  monthlyReservationLimitMicros = Number.MAX_SAFE_INTEGER,
): void {
  if (!Number.isSafeInteger(monthlyReservationLimitMicros) || monthlyReservationLimitMicros < 0) {
    throw new RangeError('Monthly model reservation limit must be a non-negative safe integer.');
  }
  // Called inside the same write transaction as the attempt creation. Reservations
  // are charged conservatively even on failure and survive history retention.
  function chargeMonthlyBudget(db: import('node:sqlite').DatabaseSync, amount: number, now: number): void {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new RangeError('Invalid model reservation.');
    if (amount === 0) return;
    if (amount > monthlyReservationLimitMicros) throw new ModelBudgetExceededError();
    const period = new Date(now).toISOString().slice(0, 7);
    const result = db.prepare(`INSERT INTO model_budget_periods(period,reserved_micros) VALUES (?,?)
      ON CONFLICT(period) DO UPDATE SET reserved_micros=reserved_micros+excluded.reserved_micros
      WHERE reserved_micros<=?`).run(period, amount, monthlyReservationLimitMicros - amount);
    if (result.changes !== 1) throw new ModelBudgetExceededError();
  }
  processor.register('model.invocation.prepare', (value) => prepareSchema.parse(value), (db, input) => {
    const run = db.prepare('SELECT id,bot_id,context_version,status,input_snapshot,trigger_snapshot,checkpoint FROM runs WHERE id=?').get(input.runId) as Row | undefined;
    if (!run || run.status !== 'running') throw new Error('Run does not exist in running state.');
    const unresolved = Number(db.prepare("SELECT COUNT(*) AS n FROM model_invocations WHERE run_id=? AND status IN ('prepared','invoking','unknown')").get(input.runId)?.n);
    if (unresolved > 0) throw new Error('Run has an unresolved model invocation; automatic retry is unsafe.');
    if (typeof run.input_snapshot !== 'string') throw new Error('Run has no immutable input snapshot.');
    const snapshot = parseRunInputSnapshot(run.input_snapshot);
    const { snapshot: resolvedSnapshot } = compactAndResolveRunHistory(db, run, snapshot);
    const staged = db.prepare("SELECT m.id,m.run_id AS runId,r.admission_sequence AS admissionSequence,m.message_ordinal AS messageOrdinal,m.role,m.source,m.content,m.tool_call_id AS toolCallId,t.provider_tool_call_id AS providerToolCallId,(SELECT json_group_array(json_object('providerToolCallId',tc.provider_tool_call_id,'name',tc.tool_name,'arguments',json(tc.arguments))) FROM tool_calls tc WHERE tc.invocation_id=m.model_invocation_id) AS toolCalls,m.provenance,m.content_trust AS contentTrust,m.instruction_authority AS instructionAuthority,t.logical_result AS logicalResult,er.execution_id AS resultReceiptExecutionId,er.payload AS resultReceiptPayload,er.adopted_at AS resultReceiptAdoptedAt FROM messages m JOIN runs r ON r.id=m.run_id LEFT JOIN tool_calls t ON t.id=m.tool_call_id LEFT JOIN execution_receipts er ON er.execution_id=t.selected_execution_id AND er.adopted_at IS NOT NULL WHERE m.run_id=? AND m.visibility='staged' ORDER BY m.message_ordinal").all(input.runId) as Row[];
    const delegationByMessage = new Map((db.prepare(`SELECT m.id, i.delegation_call_id AS delegation FROM messages m
      JOIN model_invocations i ON i.id=m.model_invocation_id WHERE m.run_id=?`).all(input.runId) as Row[])
      .map(row => [String(row.id), row.delegation == null ? undefined : String(row.delegation)]));
    const scopedStaged = staged.filter(row => delegationByMessage.get(String(row.id)) === input.delegationCallId);
    let childPrompt: string | undefined;
    if (input.delegationCallId) {
      const parent = db.prepare(`SELECT arguments FROM tool_calls WHERE id=? AND run_id=? AND tool_name='task' AND status='executing'`)
        .get(input.delegationCallId,input.runId);
      if (!parent) throw new Error('delegation_not_owned');
      const spec = JSON.parse(String(parent.arguments)) as { prompt: string; tools?: string[]; permissions?: Record<string, boolean> };
      const allowed = delegationTools(spec);
      if (input.tools.some(tool => tool.name === 'task' || !allowed.has(canonicalToolName(tool.name)))) throw new Error('delegation_tool_escalation');
      childPrompt = spec.prompt;
    }
    for (const row of scopedStaged) {
      if (typeof row.resultReceiptPayload === 'string') row.resultReceiptPayload = JSON.stringify(parseStoredExecutionReceiptPayload(row.resultReceiptPayload));
    }
    const reservedOutputTokens = input.route.maxOutputTokens ?? 0;
    if (input.route.contextWindow !== undefined && reservedOutputTokens >= input.route.contextWindow) throw new ContextLimitError('token_limit');
    const built = new ContextBuilder(input.contextCharacterLimit).build({
      ...resolvedSnapshot,
      ...(childPrompt === undefined ? {} : { messages: [{ role: 'user', content: childPrompt, instructionAuthority: 'data', source: 'delegated_task' }] }),
      soul: resolvedSnapshot.soul,
      ...(input.workspaceProfile ? { workspaceProfile: input.workspaceProfile } : {}),
    }, scopedStaged, {
      ...(input.route.contextWindow === undefined ? {} : { maxInputTokens: input.route.contextWindow - reservedOutputTokens }),
    });
    const invocationId = randomUUID();
    const providerOptions = configuredProviderOptions(input.route);
    const request = ModelRequestSchema.parse({
      protocolVersion: '1', requestId: randomUUID(), invocationId, model: input.route.upstreamModelId,
      messages: built.messages.map((message, index) => {
        const structured = message.parts;
        const content = message.role === 'tool'
          ? [{ type: 'tool_result' as const, result: { callId: message.toolCallId ?? 'unknown-tool-call',
              content: structured ?? [{ type: 'text' as const, text: message.content }], isError: message.toolError === true } }]
          : [...(structured ?? [{ type: 'text' as const, text: message.content }]), ...(message.toolCalls ?? []).map((call) => ({
              type: 'tool_call' as const, call: { id: call.providerToolCallId, name: call.name, arguments: call.arguments as Record<string, import('./protocol/index.js').JsonValue> },
            }))];
        return { id: 'context-' + index, role: message.role, content };
      }),
      tools: input.tools.filter((tool) => isToolVisible(resolvedSnapshot.permissionProfile, tool.name)).map((tool) => ({
        name: tool.name, description: tool.description, inputSchema: tool.parameters as Record<string, import('./protocol/index.js').JsonValue>,
      })),
      ...(providerOptions ? { providerOptions } : {}),
    });
    const { route } = input;
    if (route.maxConcurrentRequests !== null) {
      const active = Number(db.prepare("SELECT COUNT(*) AS n FROM model_attempts WHERE channel_id=? AND status IN ('prepared','dispatched')").get(route.channelId)?.n);
      if (active >= route.maxConcurrentRequests) throw new Error('NoAvailableChannel: Channel reached its concurrency limit before dispatch.');
    }
    const ordinal = Number(db.prepare('SELECT COALESCE(MAX(ordinal),0)+1 AS n FROM model_invocations WHERE run_id=?').get(input.runId)?.n);
    chargeMonthlyBudget(db, input.reservationMicros, input.now);
    const requestDigest = sha256(request);
    const requestSnapshot = serializeModelInvocationSnapshot({ protocolVersion: request.protocolVersion, route, request });
    db.prepare("INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,created_at) VALUES (?,?,?,?,?,'prepared','not_dispatched','not_reported',?,?,?)")
      .run(invocationId,input.runId,ordinal,route.protocol,request.model,requestDigest,requestSnapshot,input.now);
    if (input.delegationCallId) db.prepare('UPDATE model_invocations SET delegation_call_id=? WHERE id=?').run(input.delegationCallId,invocationId);
    // The invocation snapshot already contains this exact first-attempt request and digest.
    // Keep an explicit reference so attempt audit rows remain resolvable without a second copy.
    db.prepare(`INSERT INTO model_attempts(id,invocation_id,attempt_number,channel_id,channel_revision,channel_model_id,upstream_model_id,status,transport_status,request_digest,request_snapshot,reserved_micros,created_at)
      VALUES (?,?,1,?,?,?,?, 'prepared','not_dispatched',?,?,?,?)`)
      .run(randomUUID(),invocationId,route.channelId,route.channelRevision,route.channelModelId,route.upstreamModelId,requestDigest,
        JSON.stringify({ kind: 'invocation_request_ref', invocationId }),input.reservationMicros,input.now);
    if (route.pricing) db.prepare('UPDATE model_attempts SET pricing_revision=? WHERE invocation_id=? AND attempt_number=1').run(route.pricing.revision,invocationId);
    db.prepare("INSERT INTO budget_reservations(id,invocation_id,reserved_micros,currency,status,created_at) VALUES (?,?,?,'USD','reserved',?)")
      .run(randomUUID(),invocationId,input.reservationMicros,input.now);
    const checkpoint = JSON.parse(String(run.checkpoint || '{}')) as Row;
    const rawSources = db.prepare('SELECT taint_sources FROM runs WHERE id=?').get(input.runId)?.taint_sources;
    const sources = new Set<string>(parseRunTaintSources(String(rawSources || '[]')));
    for (const source of built.taintSources) sources.add(source);
    db.prepare('UPDATE runs SET tainted=CASE WHEN tainted=1 OR ?=1 THEN 1 ELSE 0 END,taint_sources=?,model_call_count=model_call_count+1,checkpoint=?,updated_at=? WHERE id=?')
      .run(built.tainted ? 1 : 0,serializeRunTaintSources([...sources].sort()),JSON.stringify({ ...checkpoint,phase:'invocation_prepared',invocationId,
        updatedAt:input.now }),input.now,input.runId);
    return { invocationId, botId: String(run.bot_id), contextVersion: Number(run.context_version) };
  });
  function stageChunk(db: import('node:sqlite').DatabaseSync, input: z.infer<typeof responseChunkSchema>) {
    if (input.chunkIndex >= input.chunkCount) throw new RangeError('Response staging chunk index is outside the declared sequence.');
    const active = db.prepare("SELECT 1 FROM model_invocations i JOIN model_attempts a ON a.invocation_id=i.id WHERE i.id=? AND i.status='invoking' AND a.attempt_number=? AND a.status='dispatched'")
      .get(input.invocationId,input.attemptNumber);
    if (!active) throw new Error('Model Invocation Attempt is no longer active for response staging.');
    db.prepare(`INSERT INTO model_invocation_response_staging(invocation_id,attempt_number,chunk_index,chunk_count,payload_sha256,chunk_base64,created_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(invocation_id,attempt_number,chunk_index) DO NOTHING`)
      .run(input.invocationId,input.attemptNumber,input.chunkIndex,input.chunkCount,input.payloadSha256,input.chunkBase64,input.now);
    const stored = db.prepare('SELECT chunk_count,payload_sha256,chunk_base64 FROM model_invocation_response_staging WHERE invocation_id=? AND attempt_number=? AND chunk_index=?')
      .get(input.invocationId,input.attemptNumber,input.chunkIndex) as Row | undefined;
    if (!stored || Number(stored.chunk_count) !== input.chunkCount || String(stored.payload_sha256) !== input.payloadSha256 || String(stored.chunk_base64) !== input.chunkBase64) {
      throw new Error('Response staging chunk conflicts with a previously persisted chunk.');
    }
    const stagedBytes = Number(db.prepare('SELECT COALESCE(SUM(length(CAST(chunk_base64 AS BLOB))),0) AS bytes FROM model_invocation_response_staging WHERE invocation_id=? AND attempt_number=?')
      .get(input.invocationId,input.attemptNumber)?.bytes);
    if (stagedBytes > Math.ceil(MAX_STAGED_RESPONSE_BYTES * 4 / 3) + 64) throw new RangeError('Staged model response exceeds the configured limit.');
    return { staged: true };
  }
  processor.register('model.invocation.stage_response_chunk', (value) => responseChunkSchema.parse(value), stageChunk);
  processor.register('model.invocation.commit_response', (value) => responseCommitSchema.parse(value), (db, input) => {
    if (input.inlineBase64 !== undefined) {
      if (input.chunkCount !== 1) throw new RangeError('Inline response must contain exactly one chunk.');
      stageChunk(db, { invocationId: input.invocationId, attemptNumber: input.attemptNumber, chunkIndex: 0,
        chunkCount: 1, payloadSha256: input.payloadSha256, chunkBase64: input.inlineBase64, now: input.now });
    }
    const rows = db.prepare('SELECT chunk_index,chunk_count,payload_sha256,chunk_base64 FROM model_invocation_response_staging WHERE invocation_id=? AND attempt_number=? ORDER BY chunk_index')
      .all(input.invocationId,input.attemptNumber) as Row[];
    if (rows.length !== input.chunkCount || rows.some((row,index) => Number(row.chunk_index)!==index || Number(row.chunk_count)!==input.chunkCount || String(row.payload_sha256)!==input.payloadSha256)) {
      throw new Error('Staged model response is incomplete or inconsistent.');
    }
    const encoded = Buffer.concat(rows.map((row) => {
      const base64 = String(row.chunk_base64), buffer = Buffer.from(base64,'base64');
      if (buffer.toString('base64') !== base64) throw new Error('Staged model response contains invalid base64.');
      return buffer;
    }));
    if (encoded.byteLength > MAX_STAGED_RESPONSE_BYTES || createHash('sha256').update(encoded).digest('hex') !== input.payloadSha256) throw new Error('Staged model response digest or size is invalid.');
    const payload = responsePayloadSchema.parse(JSON.parse(encoded.toString('utf8')));
    const { route, usage } = input;
    const invocation = db.prepare("SELECT ordinal FROM model_invocations WHERE id=? AND run_id=? AND status='invoking'").get(input.invocationId,input.runId);
    const run = db.prepare("SELECT bot_id,context_version,checkpoint FROM runs WHERE id=? AND status='running'").get(input.runId) as Row | undefined;
    if (!invocation || !run) throw new Error('Run or invocation changed before response commit.');
    if (input.toolCallIds.length !== payload.calls.length) throw new Error('Response Tool Call identifiers do not match the staged calls.');
    payload.calls.forEach((call,index) => db.prepare("INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,provider_tool_call_id,ordinal,tool_name,arguments,request_digest,status,idempotency_class,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,'proposed','unknown',?,?)")
      .run(input.toolCallIds[index]!,String(run.bot_id),input.runId,input.invocationId,call.providerToolCallId,index+1,call.name,JSON.stringify(call.arguments),sha256(call.arguments),input.now,input.now));
    const providerStates = getProviderStates();
    const providerStateRef = payload.providerStatePayload && providerStates ? providerStates.saveInTransaction(db, {
      botId:String(run.bot_id),invocationId:input.invocationId,contextVersion:Number(run.context_version),channelId:route.channelId,
      channelRevision:route.channelRevision,protocol:route.protocol,upstreamModelId:route.upstreamModelId,
      historyDigest:input.requestHistoryDigest,payload:payload.providerStatePayload,
    }) : undefined;
    const attemptId = db.prepare("SELECT id FROM model_attempts WHERE invocation_id=? AND attempt_number=? AND status='dispatched'").get(input.invocationId,input.attemptNumber)?.id;
    if (typeof attemptId !== 'string') throw new Error('Current Model Attempt changed before usage commit.');
    if (usage && input.estimatedCost !== null && route.pricing) {
      db.prepare(`INSERT INTO model_attempt_usage(attempt_id,logical_model_id,channel_id,channel_revision,channel_model_id,upstream_model_id,
        input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_write_tokens,reasoning_tokens,cost_micros,currency,usage_status,cost_status,
        pricing_revision,usage_source,usage_completeness,recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'known','estimated',?,?,?,?)`)
        .run(attemptId,route.logicalModelId,route.channelId,route.channelRevision,route.channelModelId,route.upstreamModelId,usage.inputTokens!,usage.outputTokens!,
          usage.totalTokens??null,usage.cachedInputTokens??null,usage.cacheWriteTokens??null,usage.reasoningTokens??null,input.estimatedCost,route.pricing.currency,
          route.pricing.revision,usage.source,usage.completeness==='unknown'?'partial':usage.completeness,input.now);
    } else if (usage) {
      db.prepare(`INSERT INTO model_attempt_usage(attempt_id,logical_model_id,channel_id,channel_revision,channel_model_id,upstream_model_id,
        input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_write_tokens,reasoning_tokens,usage_status,cost_status,usage_source,usage_completeness,recorded_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'tokens_only','unknown',?,?,?)`)
        .run(attemptId,route.logicalModelId,route.channelId,route.channelRevision,route.channelModelId,route.upstreamModelId,usage.inputTokens!,usage.outputTokens!,
          usage.totalTokens??null,usage.cachedInputTokens??null,usage.cacheWriteTokens??null,usage.reasoningTokens??null,usage.source,usage.completeness,input.now);
    } else recordUnknownAttemptUsage(db,input.invocationId,input.attemptNumber,input.now);
    const invocationUsageKnown = input.attemptNumber===1 && usage!==null;
    db.prepare("UPDATE model_invocations SET status='completed',transport_status='succeeded',usage_status=?,response=?,settled_at=? WHERE id=? AND status='invoking'")
      .run(invocationUsageKnown?'reported':'unknown',JSON.stringify({text:payload.text,toolCalls:payload.calls,usage,...(providerStateRef?{providerStateRef}:{})}),input.now,input.invocationId);
    // The completed Invocation owns this successful response; keep only a
    // reference in the Attempt row instead of duplicating generated text/tools.
    db.prepare("UPDATE model_attempts SET status='succeeded',transport_status='succeeded',input_tokens=?,output_tokens=?,response_snapshot=?,settled_at=? WHERE invocation_id=? AND attempt_number=? AND status='dispatched'")
      .run(usage?.inputTokens??null,usage?.outputTokens??null,JSON.stringify({ kind: 'invocation_response_ref', invocationId: input.invocationId, attemptNumber: input.attemptNumber }),input.now,input.invocationId,input.attemptNumber);
    db.prepare("UPDATE channel_health SET state='healthy',consecutive_failures=0,cooldown_until=NULL,last_error=NULL,updated_at=? WHERE channel_id=?").run(input.now,route.channelId);
    if (usage && input.attemptNumber===1) {
      if (input.estimatedCost!==null && route.pricing) db.prepare("INSERT INTO usage(id,invocation_id,input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_write_tokens,reasoning_tokens,cost_micros,currency,usage_status,cost_status,pricing_revision,usage_source,usage_completeness) VALUES (?,?,?,?,?,?,?,?,?,?,'known','estimated',?,?,?)")
        .run(randomUUID(),input.invocationId,usage.inputTokens!,usage.outputTokens!,usage.totalTokens??null,usage.cachedInputTokens??null,usage.cacheWriteTokens??null,
          usage.reasoningTokens??null,input.estimatedCost,route.pricing.currency,route.pricing.revision,usage.source,usage.completeness==='unknown'?'partial':usage.completeness);
      else db.prepare("INSERT INTO usage(id,invocation_id,input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_write_tokens,reasoning_tokens,usage_status,cost_status,usage_source,usage_completeness) VALUES (?,?,?,?,?,?,?,?,'tokens_only','unknown',?,?)")
        .run(randomUUID(),input.invocationId,usage.inputTokens!,usage.outputTokens!,usage.totalTokens??null,usage.cachedInputTokens??null,usage.cacheWriteTokens??null,usage.reasoningTokens??null,usage.source,usage.completeness);
      db.prepare("UPDATE budget_reservations SET status='unknown',settled_at=? WHERE invocation_id=?").run(input.now,input.invocationId);
    } else {
      db.prepare("INSERT INTO usage(id,invocation_id,usage_status) VALUES (?,?,'unknown')").run(randomUUID(),input.invocationId);
      db.prepare("UPDATE budget_reservations SET status='unknown',settled_at=? WHERE invocation_id=?").run(input.now,input.invocationId);
    }
    let messageOrdinal=Number(db.prepare('SELECT COALESCE(MAX(message_ordinal),0) AS n FROM messages WHERE run_id=?').get(input.runId)?.n);
    if (payload.text || payload.calls.length) db.prepare("INSERT INTO messages(id,bot_id,run_id,model_invocation_id,message_ordinal,role,source,content,visibility,content_trust,instruction_authority,provenance,created_at) VALUES (?,?,?, ?,?,'assistant','provider_response',?,'staged','unknown','data','[]',?)")
      .run(randomUUID(),String(run.bot_id),input.runId,input.invocationId,++messageOrdinal,payload.text,input.now);
    payload.calls.forEach((_,index)=>db.prepare("INSERT INTO messages(id,bot_id,run_id,tool_call_id,model_invocation_id,message_ordinal,role,source,content,visibility,content_trust,instruction_authority,provenance,created_at) VALUES (?,?,?,?,?,?, 'tool','tool_reference',NULL,'staged','unknown','data','[]',?)")
      .run(randomUUID(),String(run.bot_id),input.runId,input.toolCallIds[index]!,input.invocationId,++messageOrdinal,input.now));
    const checkpoint=JSON.parse(String(run.checkpoint||'{}')) as Row;
    if(input.preserveAffinity&&!checkpoint.modelRouteAffinity)checkpoint.modelRouteAffinity=route;
    db.prepare('UPDATE runs SET tool_call_count=tool_call_count+?,checkpoint=?,updated_at=? WHERE id=?')
      .run(payload.calls.length,JSON.stringify({...checkpoint,phase:payload.calls.length || db.prepare('SELECT delegation_call_id FROM model_invocations WHERE id=?').get(input.invocationId)?.delegation_call_id ? 'tool_governance':'model_response_committed',invocationId:input.invocationId,updatedAt:input.now}),input.now,input.runId);
    db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,'model.response_committed',?,?)")
      .run(String(run.bot_id),input.runId,JSON.stringify({invocationId:input.invocationId,toolCallCount:payload.calls.length,usageStatus:invocationUsageKnown?(input.estimatedCost!==null?'known':'tokens_only'):'unknown'}),input.now);
    db.prepare('DELETE FROM model_invocation_response_staging WHERE invocation_id=? AND attempt_number=?').run(input.invocationId,input.attemptNumber);
    let settled = false;
    if (input.settle === true && settleCompletedRun && payload.calls.length === 0 && payload.text.trim()) {
      db.exec('SAVEPOINT final_response_settle');
      try {
        settleCompletedRun(db, { runId: input.runId, target: 'completed', finalContent: payload.text }, input.now);
        db.exec('RELEASE final_response_settle');
        settled = true;
      } catch {
        db.exec('ROLLBACK TO final_response_settle');
        db.exec('RELEASE final_response_settle');
      }
    }
    return { committed: true, invocationId: input.invocationId, runId: input.runId, toolCallIds: input.toolCallIds,
      usageStatus: invocationUsageKnown ? (input.estimatedCost!==null?'known':'tokens_only') : 'unknown',
      ...(settled ? { settled: true } : {}) };
  });
  processor.register('model.invocation.dispatch', (value) => dispatchSchema.parse(value), (db, input) => {
    const run = db.prepare('SELECT status,cancellation_intent,checkpoint FROM runs WHERE id=?').get(input.runId) as Row | undefined;
    if (!run || run.status !== 'running' || run.cancellation_intent !== null) throw new Error('Run is cancelling or unavailable before provider dispatch.');
    const dispatched = db.prepare("UPDATE model_invocations SET status='invoking',transport_status='dispatched',dispatched_at=?,deadline_at=? WHERE id=? AND status='prepared'")
      .run(input.now,input.now+input.deadlineMs,input.invocationId);
    if (dispatched.changes !== 1) throw new Error('Prepared Invocation changed before dispatch.');
    db.prepare("UPDATE model_attempts SET status='dispatched',transport_status='dispatched',started_at=? WHERE invocation_id=? AND status='prepared'")
      .run(input.now,input.invocationId);
    const checkpoint = JSON.parse(String(run.checkpoint || '{}')) as Row;
    db.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=?')
      .run(JSON.stringify({ ...checkpoint, phase:'provider_dispatched',invocationId:input.invocationId,updatedAt:input.now }),input.now,input.runId);
    return { dispatched: true };
  });
  processor.register('model.invocation.fail_not_dispatched', (value) => baseInvocationSchema.parse(value), (db, input) => {
    db.prepare('DELETE FROM model_invocation_response_staging WHERE invocation_id=?').run(input.invocationId);
    db.prepare("UPDATE model_invocations SET status='failed',transport_status='not_dispatched',usage_status='unknown',settled_at=? WHERE id=? AND status='prepared'").run(input.now,input.invocationId);
    db.prepare("UPDATE model_attempts SET status='failed',transport_status='not_dispatched',settled_at=? WHERE invocation_id=? AND status='prepared'").run(input.now,input.invocationId);
    db.prepare("UPDATE budget_reservations SET status='settled',settled_at=? WHERE invocation_id=? AND status='reserved'").run(input.now,input.invocationId);
    db.prepare("INSERT INTO usage(id,invocation_id,usage_status) VALUES (?,?,'unknown') ON CONFLICT(invocation_id) DO NOTHING").run(randomUUID(),input.invocationId);
    return { settled: true };
  });
  processor.register('model.invocation.prepare_retry', (value) => retrySchema.parse(value), (db, input) => {
    const route = input.route;
    const run = db.prepare('SELECT status,cancellation_intent,checkpoint FROM runs WHERE id=?').get(input.runId) as Row | undefined;
    if (!run || run.status !== 'running' || run.cancellation_intent !== null) throw new Error('Run is cancelling or unavailable before failover dispatch.');
    if (!db.prepare("SELECT 1 FROM model_invocations WHERE id=? AND run_id=? AND status='invoking'").get(input.invocationId,input.runId)) throw new Error('Invocation is no longer active before failover dispatch.');
    if (route.maxConcurrentRequests !== null && route.maxConcurrentRequests !== undefined) {
      const active=Number(db.prepare("SELECT COUNT(*) AS n FROM model_attempts WHERE channel_id=? AND status IN ('prepared','dispatched')").get(String(route.channelId))?.n);
      if(active>=Number(route.maxConcurrentRequests))throw new Error('NoAvailableChannel: failover Channel reached its concurrency limit before dispatch.');
    }
    const reservationUpdated=db.prepare("UPDATE budget_reservations SET reserved_micros=reserved_micros+? WHERE invocation_id=? AND status='reserved' AND reserved_micros<=?")
      .run(input.reservationMicros,input.invocationId,Number.MAX_SAFE_INTEGER-input.reservationMicros);
    if(reservationUpdated.changes!==1)throw new Error('Invocation reservation could not cover another Attempt.');
    chargeMonthlyBudget(db, input.reservationMicros, input.now);
    db.prepare(`INSERT INTO model_attempts(id,invocation_id,attempt_number,channel_id,channel_revision,channel_model_id,upstream_model_id,status,transport_status,request_digest,request_snapshot,reserved_micros,started_at,created_at)
      VALUES (?,?,?,?,?,?,?,'dispatched','dispatched',?,?,?,?,?)`)
      .run(randomUUID(),input.invocationId,input.attemptNumber,String(route.channelId),Number(route.channelRevision),String(route.channelModelId),String(route.upstreamModelId),sha256(input.request),JSON.stringify(input.request),input.reservationMicros,input.now,input.now);
    const pricing=route.pricing as Record<string,unknown>|undefined;
    if(pricing)db.prepare('UPDATE model_attempts SET pricing_revision=? WHERE invocation_id=? AND attempt_number=?').run(String(pricing.revision),input.invocationId,input.attemptNumber);
    const checkpoint=JSON.parse(String(run.checkpoint||'{}')) as Row;
    db.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=?').run(JSON.stringify({ ...checkpoint,phase:'provider_failover_dispatched',invocationId:input.invocationId,
      attemptNumber:input.attemptNumber,channelId:String(route.channelId),updatedAt:input.now }),input.now,input.runId);
    return { prepared: true };
  });
  processor.register('model.invocation.mark_retryable_failure', (value) => retryableFailureSchema.parse(value), (db, input) => {
    const failure=input.failure;
    db.prepare("UPDATE model_attempts SET status='failed',transport_status='succeeded',response_snapshot=?,settled_at=? WHERE invocation_id=? AND attempt_number=? AND status='dispatched'")
      .run(JSON.stringify({failure}),input.now,input.invocationId,input.attemptNumber);
    recordUnknownAttemptUsage(db,input.invocationId,input.attemptNumber,input.now);
    const until=input.now+(failure.retryAfterMs??30_000);
    db.prepare(`UPDATE channel_health SET consecutive_failures=consecutive_failures+1,
      state=CASE WHEN ?=429 THEN 'rate_limited' WHEN consecutive_failures+1>=3 THEN 'unhealthy' ELSE 'degraded' END,
      cooldown_until=CASE WHEN ?=429 THEN ? WHEN consecutive_failures+1>=3 THEN ? ELSE cooldown_until END,
      last_error=?,updated_at=? WHERE channel_id=?`).run(failure.upstreamStatus,failure.upstreamStatus,until,input.now+30_000,
        `Provider returned HTTP ${failure.upstreamStatus} (${failure.code})`,input.now,input.channelId);
    return { marked: true };
  });
  processor.register('model.invocation.finalize_known_failure', (value) => knownFailureSchema.parse(value), (db, input) => {
    db.prepare('DELETE FROM model_invocation_response_staging WHERE invocation_id=?').run(input.invocationId);
    db.prepare("UPDATE model_invocations SET status='failed',transport_status='succeeded',usage_status='unknown',response=NULL,settled_at=? WHERE id=? AND status='invoking'").run(input.now,input.invocationId);
    db.prepare("UPDATE budget_reservations SET status='unknown',settled_at=? WHERE invocation_id=? AND status='reserved'").run(input.now,input.invocationId);
    db.prepare("INSERT INTO usage(id,invocation_id,usage_status) VALUES (?,?,'unknown') ON CONFLICT(invocation_id) DO NOTHING").run(randomUUID(),input.invocationId);
    const run=db.prepare('SELECT checkpoint FROM runs WHERE id=?').get(input.runId) as Row|undefined;
    const checkpoint=JSON.parse(String(run?.checkpoint||'{}')) as Row;
    db.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=?').run(JSON.stringify({...checkpoint,phase:'provider_rejected',invocationId:input.invocationId,
      providerFailure:{category:input.failure.category,code:input.failure.code,upstreamStatus:input.failure.upstreamStatus},updatedAt:input.now}),input.now,input.runId);
    return { finalized: true };
  });
  processor.register('model.invocation.mark_unknown', (value) => unknownSchema.parse(value), (db, input) => {
    db.prepare('DELETE FROM model_invocation_response_staging WHERE invocation_id=?').run(input.invocationId);
    db.prepare("UPDATE model_invocations SET status='unknown',transport_status='unknown',usage_status='unknown',response=NULL,settled_at=? WHERE id=? AND status='invoking'").run(input.now,input.invocationId);
    db.prepare("UPDATE model_attempts SET status='unknown',transport_status='unknown',settled_at=? WHERE invocation_id=? AND status='dispatched'").run(input.now,input.invocationId);
    const attempts=db.prepare("SELECT attempt_number FROM model_attempts WHERE invocation_id=? AND status='unknown'").all(input.invocationId) as Row[];
    for(const attempt of attempts)recordUnknownAttemptUsage(db,input.invocationId,Number(attempt.attempt_number),input.now);
    db.prepare(`UPDATE channel_health SET consecutive_failures=consecutive_failures+1,
      state=CASE WHEN consecutive_failures+1>=3 THEN 'unhealthy' ELSE 'degraded' END,
      cooldown_until=CASE WHEN consecutive_failures+1>=3 THEN ? ELSE cooldown_until END,
      last_error='Invocation outcome unknown',updated_at=? WHERE channel_id=(SELECT channel_id FROM model_attempts WHERE invocation_id=? AND status='unknown' ORDER BY attempt_number DESC LIMIT 1)`)
      .run(input.now+30_000,input.now,input.invocationId);
    db.prepare("UPDATE budget_reservations SET status='unknown',settled_at=? WHERE invocation_id=? AND status='reserved'").run(input.now,input.invocationId);
    db.prepare("INSERT INTO usage(id,invocation_id,usage_status) VALUES (?,?,'unknown') ON CONFLICT(invocation_id) DO UPDATE SET input_tokens=NULL,output_tokens=NULL,total_tokens=NULL,cached_input_tokens=NULL,cache_write_tokens=NULL,reasoning_tokens=NULL,cost_micros=NULL,currency=NULL,usage_status='unknown',cost_status='unknown',pricing_revision=NULL,usage_source=NULL,usage_completeness='unknown'").run(randomUUID(),input.invocationId);
    const run=db.prepare('SELECT checkpoint FROM runs WHERE id=?').get(input.runId) as Row|undefined;
    const checkpoint=JSON.parse(String(run?.checkpoint||'{}')) as Row;
    const failure=input.providerFailure;
    const safeFailure=failure&&/^[a-z][a-z0-9_]{0,63}$/.test(failure.category)&&/^[a-z][a-z0-9_]{0,63}$/.test(failure.code)
      &&(failure.upstreamStatus===undefined||(Number.isSafeInteger(failure.upstreamStatus)&&failure.upstreamStatus>=100&&failure.upstreamStatus<=599))
      ?{providerFailure:{category:failure.category,code:failure.code,...(failure.upstreamStatus===undefined?{}:{upstreamStatus:failure.upstreamStatus})}}:{};
    db.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=?').run(JSON.stringify({...checkpoint,...safeFailure,phase:'invocation_outcome_unknown',invocationId:input.invocationId,updatedAt:input.now}),input.now,input.runId);
    return { marked: true };
  });
  processor.register('model.invocation.mark_rejected', (value) => rejectedSchema.parse(value), (db, input) => {
    db.prepare('DELETE FROM model_invocation_response_staging WHERE invocation_id=?').run(input.invocationId);
    const failure=input.providerFailure;
    db.prepare("UPDATE model_invocations SET status='failed',transport_status='succeeded',usage_status='unknown',response=NULL,settled_at=? WHERE id=? AND status='invoking'").run(input.now,input.invocationId);
    db.prepare("UPDATE model_attempts SET status='failed',transport_status='succeeded',response_snapshot=?,settled_at=? WHERE invocation_id=? AND attempt_number=? AND status='dispatched'")
      .run(JSON.stringify({failure}),input.now,input.invocationId,input.attemptNumber);
    recordUnknownAttemptUsage(db,input.invocationId,input.attemptNumber,input.now);
    const until=input.now+(failure.retryAfterMs??30_000);
    db.prepare(`UPDATE channel_health SET consecutive_failures=consecutive_failures+1,
      state=CASE WHEN ?=429 THEN 'rate_limited' WHEN consecutive_failures+1>=3 THEN 'unhealthy' ELSE 'degraded' END,
      cooldown_until=CASE WHEN ?=429 THEN ? WHEN consecutive_failures+1>=3 THEN ? ELSE cooldown_until END,
      last_error=?,updated_at=? WHERE channel_id=?`).run(failure.upstreamStatus,failure.upstreamStatus,until,input.now+30_000,
        `Provider returned HTTP ${failure.upstreamStatus}`,input.now,input.channelId);
    db.prepare("UPDATE budget_reservations SET status='unknown',settled_at=? WHERE invocation_id=? AND status='reserved'").run(input.now,input.invocationId);
    db.prepare("INSERT INTO usage(id,invocation_id,usage_status) VALUES (?,?,'unknown') ON CONFLICT(invocation_id) DO UPDATE SET input_tokens=NULL,output_tokens=NULL,total_tokens=NULL,cached_input_tokens=NULL,cache_write_tokens=NULL,reasoning_tokens=NULL,cost_micros=NULL,currency=NULL,usage_status='unknown',cost_status='unknown',pricing_revision=NULL,usage_source=NULL,usage_completeness='unknown'").run(randomUUID(),input.invocationId);
    const run=db.prepare('SELECT checkpoint FROM runs WHERE id=?').get(input.runId) as Row|undefined;
    const checkpoint=JSON.parse(String(run?.checkpoint||'{}')) as Row;
    const safeFailure=/^[a-z][a-z0-9_]{0,63}$/.test(failure.category)&&/^[a-z][a-z0-9_]{0,63}$/.test(failure.code)
      &&Number.isSafeInteger(failure.upstreamStatus)&&failure.upstreamStatus>=400&&failure.upstreamStatus<600?{providerFailure:failure}:{};
    db.prepare('UPDATE runs SET checkpoint=?,updated_at=? WHERE id=?').run(JSON.stringify({...checkpoint,...safeFailure,phase:'provider_rejected',invocationId:input.invocationId,updatedAt:input.now}),input.now,input.runId);
    return { rejected: true };
  });
}

function recordUnknownAttemptUsage(db: import('node:sqlite').DatabaseSync, invocationId: string, attemptNumber: number, recordedAt: number): void {
  db.prepare(`INSERT OR IGNORE INTO model_attempt_usage(attempt_id,logical_model_id,channel_id,channel_revision,channel_model_id,upstream_model_id,
    input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_write_tokens,reasoning_tokens,cost_micros,currency,usage_status,cost_status,
    pricing_revision,usage_source,usage_completeness,recorded_at)
    SELECT a.id,cm.logical_model_id,a.channel_id,a.channel_revision,a.channel_model_id,a.upstream_model_id,
      NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'unknown','unknown',NULL,NULL,'unknown',?
    FROM model_attempts a JOIN channel_models cm ON cm.id=a.channel_model_id WHERE a.invocation_id=? AND a.attempt_number=?`)
    .run(recordedAt,invocationId,attemptNumber);
}

function sha256(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

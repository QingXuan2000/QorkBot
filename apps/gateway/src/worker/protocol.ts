import { z } from 'zod';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../supervisor/evidence.js';

export const NATIVE_PROTOCOL_VERSION = 1;
export const MAX_NATIVE_FRAME_BYTES = 1_048_576;

export const nativeMessageTypes = [
  'execution.prepare', 'execution.prepared', 'execution.launch', 'execution.launch_consumed',
  'execution.started', 'execution.output', 'execution.mutation_planned', 'execution.mutation_ack',
  'execution.mutation_applied', 'execution.result', 'execution.revoke', 'execution.revoke_ack',
  'execution.stop', 'execution.stop_evidence', 'execution.receipt_available', 'execution.commit_ack',
  'execution.error',
] as const;

const identity = z.string().min(1).max(256).refine((value) => !value.includes('\0'));
const digest = z.string().regex(/^[a-f0-9]{64}$/i);

export const executionEnvelopeSchema = z.object({
  protocolVersion: z.literal(NATIVE_PROTOCOL_VERSION),
  requestId: identity,
  executionId: identity,
  workerIdentity: identity,
  botId: identity,
  runId: identity,
  toolCallId: identity,
  purpose: z.enum(['tool_attempt', 'reconciliation']),
  permissionProfileId: identity,
  permissionDigest: digest,
  sandboxProfileDigest: digest,
  payload: z.record(z.string(), z.unknown()),
}).strict();

export const launchAuthorizationSchema = z.object({
  version: z.literal(1),
  executionId: identity,
  requestId: identity,
  workerIdentity: identity,
  requestDigest: digest,
  permissionDigest: digest,
  sandboxProfileDigest: digest,
  latestStartAt: z.number().int().nonnegative(),
  executionDeadlineAt: z.number().int().positive(),
  status: z.literal('consumed'),
  issuedAt: z.number().int().nonnegative(),
  consumedAt: z.number().int().nonnegative(),
}).strict();

const mutationPlanPayloadSchema = z.strictObject({
  tool: z.enum(['write','edit']),
  relativePath: z.string().min(1).max(4096).refine((value) => !value.startsWith('/') && !value.includes('\\')
    && !value.includes('\0') && value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')),
  targetIdentityDigest: digest,
  beforeContentDigest: z.union([z.literal('absent'), digest]),
  beforeMetadataDigest: digest.nullable(),
  afterContentDigest: digest,
  afterMetadataDigest: digest.nullable(),
  protocolVersion: z.number().int().positive(),
}).strict();
const mutationAckPayloadSchema = z.strictObject({ planDigest: digest }).strict();
const mutationAppliedPayloadSchema = z.strictObject({ planDigest: digest, receipt: z.record(z.string(), z.unknown()) }).strict();

export const executionMessageSchema = executionEnvelopeSchema.extend({
  type: z.enum(nativeMessageTypes),
}).strict().superRefine((message, context) => {
  if (message.type === 'execution.mutation_planned' && !mutationPlanPayloadSchema.safeParse(message.payload).success) {
    context.addIssue({ code: 'custom', path: ['payload'], message: 'A complete single-file mutation plan is required.' });
  }
  if (message.type === 'execution.mutation_ack' && !mutationAckPayloadSchema.safeParse(message.payload).success) {
    context.addIssue({ code: 'custom', path: ['payload'], message: 'A durable mutation plan digest is required.' });
  }
  if (message.type === 'execution.mutation_applied' && !mutationAppliedPayloadSchema.safeParse(message.payload).success) {
    context.addIssue({ code: 'custom', path: ['payload'], message: 'A mutation receipt is required.' });
  }
  if (message.type !== 'execution.launch') return;
  const parsed = launchAuthorizationSchema.safeParse(message.payload.authorization);
  if (!parsed.success) {
    context.addIssue({ code: 'custom', path: ['payload', 'authorization'], message: 'A consumed launch authorization is required.' });
    return;
  }
  const authorization = parsed.data;
  const now = Date.now();
  if (authorization.executionId !== message.executionId
    || authorization.workerIdentity !== message.workerIdentity
    || authorization.permissionDigest !== message.permissionDigest
    || authorization.sandboxProfileDigest !== message.sandboxProfileDigest
    || authorization.issuedAt > authorization.consumedAt
    || authorization.consumedAt > now
    || authorization.latestStartAt < authorization.consumedAt
    || authorization.latestStartAt < now
    || authorization.executionDeadlineAt <= authorization.consumedAt
    || authorization.executionDeadlineAt <= authorization.latestStartAt
    || authorization.executionDeadlineAt <= now) {
    context.addIssue({ code: 'custom', path: ['payload', 'authorization'], message: 'Launch authorization does not match the execution envelope or validity window.' });
  }
});
export const workerReadySchema = z.object({
  type: z.literal('worker.ready'),
  protocolVersion: z.literal(NATIVE_PROTOCOL_VERSION),
  workerIdentity: identity,
  supervisorIdentity: z.object({
    deploymentId: identity,
    backend: z.literal('linux_systemd_bubblewrap'),
    hostBootId: identity,
    supervisorIdentity: identity,
    supervisorPid: z.number().int().positive(),
    supervisorStartTime: identity,
    supervisorPublicKey: z.string().min(1).max(4096),
  }).strict(),
}).strict();
export const engineReadySchema = z.object({
  type: z.literal('engine.ready'),
  protocolVersion: z.literal(NATIVE_PROTOCOL_VERSION),
}).strict();

export type ExecutionEnvelope = z.infer<typeof executionEnvelopeSchema>;
export type NativeMessage = z.infer<typeof executionMessageSchema>;
export type WorkerReadyMessage = z.infer<typeof workerReadySchema>;
export type EngineReadyMessage = z.infer<typeof engineReadySchema>;

/** Hashes the durable Mutation Plan shape shared by Gateway and Worker. */
export function mutationPlanDigest(message: NativeMessage): string {
  if (message.type !== 'execution.mutation_planned') throw new NativeProtocolError('invalid_envelope');
  const plan = mutationPlanPayloadSchema.parse(message.payload);
  return createHash('sha256').update(canonicalJson({
    executionId: message.executionId,
    requestId: message.requestId,
    toolCallId: message.toolCallId,
    botId: message.botId,
    tool: plan.tool,
    relativePath: plan.relativePath,
    targetIdentityDigest: plan.targetIdentityDigest,
    beforeContentDigest: plan.beforeContentDigest,
    beforeMetadataDigest: plan.beforeMetadataDigest,
    afterContentDigest: plan.afterContentDigest,
    afterMetadataDigest: plan.afterMetadataDigest,
    protocolVersion: plan.protocolVersion,
  })).digest('hex');
}

/** Extracts a Supervisor response carried inside WorkerHost's launch wrapper. */
export function launchMutationPlan(launch: NativeMessage, response: NativeMessage): NativeMessage | undefined {
  if (launch.type !== 'execution.launch' || response.type !== 'execution.launch_consumed') {
    throw new NativeProtocolError('invalid_envelope');
  }
  const raw = response.payload.response;
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new NativeProtocolError('invalid_envelope');
  let nested: NativeMessage;
  try { nested = parseNativeMessage(JSON.stringify(raw)); }
  catch { throw new NativeProtocolError('invalid_envelope'); }
  const authorization = launch.payload.authorization;
  if (!authorization || typeof authorization !== 'object' || Array.isArray(authorization)) {
    throw new NativeProtocolError('invalid_envelope');
  }
  const requestId = (authorization as Record<string, unknown>).requestId;
  if (nested.requestId !== requestId || nested.executionId !== launch.executionId
    || nested.workerIdentity !== launch.workerIdentity || nested.botId !== launch.botId
    || nested.runId !== launch.runId || nested.toolCallId !== launch.toolCallId
    || nested.purpose !== launch.purpose || nested.permissionProfileId !== launch.permissionProfileId
    || nested.permissionDigest !== launch.permissionDigest || nested.sandboxProfileDigest !== launch.sandboxProfileDigest
    || (nested.type !== 'execution.result' && nested.type !== 'execution.error' && nested.type !== 'execution.mutation_planned')) {
    throw new NativeProtocolError('invalid_envelope');
  }
  return nested.type === 'execution.mutation_planned' ? nested : undefined;
}

export class NativeProtocolError extends Error {
  constructor(readonly code: 'frame_too_large' | 'invalid_json' | 'invalid_envelope') {
    super(code);
    this.name = 'NativeProtocolError';
  }
}

export function parseNativeMessage(frame: string | Buffer): NativeMessage {
  const text = Buffer.isBuffer(frame) ? frame.toString('utf8') : frame;
  if (Buffer.byteLength(text, 'utf8') > MAX_NATIVE_FRAME_BYTES) throw new NativeProtocolError('frame_too_large');
  let value: unknown;
  try { value = JSON.parse(text) as unknown; }
  catch { throw new NativeProtocolError('invalid_json'); }
  const parsed = executionMessageSchema.safeParse(value);
  if (!parsed.success) throw new NativeProtocolError('invalid_envelope');
  return parsed.data;
}

export function encodeNativeMessage(message: NativeMessage): Buffer {
  const value = executionMessageSchema.safeParse(message);
  if (!value.success) throw new NativeProtocolError('invalid_envelope');
  const frame = Buffer.from(JSON.stringify(value.data) + '\n', 'utf8');
  if (frame.byteLength > MAX_NATIVE_FRAME_BYTES) throw new NativeProtocolError('frame_too_large');
  return frame;
}

export function parseWorkerReady(value: unknown): WorkerReadyMessage | undefined {
  const parsed = workerReadySchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function parseEngineReady(value: unknown): EngineReadyMessage | undefined {
  const parsed = engineReadySchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

import { z } from 'zod';

export const SUPERVISOR_PROTOCOL_VERSION = 1;

const identity = z.string().min(1).max(256).refine((value) => !value.includes('\0'));
const key = z.string().min(1).max(256);
const requestId = identity;
const executionPayload = z.record(z.string(), z.unknown());

export const supervisorExecutionPrepareSchema = z.object({
  type: z.literal('supervisor.execution.prepare'), protocolVersion: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  supervisorIdentity: identity, requestId, execution: executionPayload,
}).strict();
export const supervisorExecutionLaunchSchema = z.object({
  type: z.literal('supervisor.execution.launch'), protocolVersion: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  supervisorIdentity: identity, requestId, message: z.unknown(),
}).strict();
export const supervisorExecutionMutationAckSchema = z.object({
  type: z.literal('supervisor.execution.mutation_ack'), protocolVersion: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  supervisorIdentity: identity, requestId, message: z.unknown(),
}).strict();
export const supervisorExecutionStopSchema = z.object({
  type: z.literal('supervisor.execution.stop'), protocolVersion: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  supervisorIdentity: identity, requestId, executionId: identity,
}).strict();
export const supervisorExecutionReceiptSchema = z.object({
  type: z.literal('supervisor.execution.receipt'), protocolVersion: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  supervisorIdentity: identity, requestId, executionId: identity,
  evidenceReferences: z.array(identity).min(2).max(128),
}).strict();
const evidence = z.object({ version: z.literal(1), executionId: identity,
  evidenceType: z.enum(['resource_prepared', 'launch_gate_closed', 'resource_group_closed', 'process_started', 'process_stopped']),
  createdAt: z.number().int().nonnegative(), payload: z.record(z.string(), z.unknown()), signature: key }).strict();
export const supervisorExecutionResultSchema = z.object({
  type: z.literal('supervisor.execution_result'), protocolVersion: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  supervisorIdentity: identity, requestId, operation: z.enum(['prepare', 'launch', 'mutation_ack', 'stop', 'receipt']),
  evidence: z.array(evidence).max(4), response: z.unknown().optional(), receipt: z.unknown().optional(),
}).strict();
export const supervisorExecutionErrorSchema = z.object({
  type: z.literal('supervisor.execution_error'), protocolVersion: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  supervisorIdentity: identity, requestId, operation: z.enum(['prepare', 'launch', 'mutation_ack', 'stop', 'receipt']), reason: z.string().min(1).max(256),
}).strict();

export const supervisorReadySchema = z.object({
  type: z.literal('supervisor.ready'),
  protocolVersion: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  supervisorIdentity: identity,
  pid: z.number().int().positive(),
  publicKey: key,
}).strict();

export const supervisorChallengeProofSchema = z.object({
  type: z.literal('supervisor.challenge_proof'),
  protocolVersion: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  supervisorIdentity: identity,
  pid: z.number().int().positive(),
  nonce: z.string().regex(/^[a-f0-9]{64}$/),
  signature: z.string().min(1).max(256),
}).strict();

export const supervisorChallengeAckSchema = z.object({
  type: z.literal('supervisor.challenge_ack'),
  protocolVersion: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  supervisorIdentity: identity,
  nonce: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

export const supervisorHandshakeCompleteSchema = z.object({
  type: z.literal('supervisor.handshake_complete'),
  protocolVersion: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  supervisorIdentity: identity,
  nonce: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

export const supervisorClosedSchema = z.object({
  type: z.literal('supervisor.closed'),
  protocolVersion: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  supervisorIdentity: identity,
  requestId: identity,
}).strict();

const probeReportSchema = z.object({
  version: z.literal(1),
  probeId: identity,
  createdAt: z.number().int().nonnegative(),
  checks: z.record(z.string(), z.boolean()),
  signature: key,
}).strict();

export const supervisorProbeResultSchema = z.object({
  type: z.literal('supervisor.probe_result'),
  protocolVersion: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  supervisorIdentity: identity,
  requestId: identity,
  report: probeReportSchema,
}).strict();

export const supervisorProbeErrorSchema = z.object({
  type: z.literal('supervisor.probe_error'),
  protocolVersion: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  supervisorIdentity: identity,
  requestId: identity,
  reason: z.string().min(1).max(256),
}).strict();

export type SupervisorReadyMessage = z.infer<typeof supervisorReadySchema>;
export type SupervisorChallengeProof = z.infer<typeof supervisorChallengeProofSchema>;


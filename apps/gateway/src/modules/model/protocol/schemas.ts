import { z } from 'zod';

export const ProtocolIdSchema = z.enum([
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
  'google-generate-content',
]);
export type ProtocolId = z.infer<typeof ProtocolIdSchema>;

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.null(),
  z.boolean(),
  z.number().finite(),
  z.string(),
  z.array(JsonValueSchema),
  z.record(z.string(), JsonValueSchema),
]));
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export const ModelCapabilitySchema = z.enum([
  'text',
  'image_input',
  'audio_input',
  'video_input',
  'file_input',
  'tool_calling',
  'parallel_tool_calls',
  'structured_output',
  'strict_json_schema',
  'reasoning',
  'reasoning_summary',
  'streaming',
  'provider_state_replay',
]);
export type ModelCapability = z.infer<typeof ModelCapabilitySchema>;

export const MediaSourceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('asset'), assetId: z.string().min(1) }).strict(),
  z.object({ type: z.literal('inline'), mediaType: z.string().min(1), data: z.string() }).strict(),
  z.object({ type: z.literal('url'), url: z.string().url() }).strict(),
]);
export type MediaSource = z.infer<typeof MediaSourceSchema>;

export const ToolCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.record(z.string(), JsonValueSchema),
}).strict();
export type ToolCall = z.infer<typeof ToolCallSchema>;

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image' | 'audio' | 'video'; source: MediaSource }
  | { type: 'file'; source: MediaSource; name?: string }
  | { type: 'reasoning_summary'; text: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'tool_result'; result: { callId: string; content: ContentPart[]; isError: boolean } }
  | { type: 'refusal'; text?: string; reason?: string };

export const ContentPartSchema: z.ZodType<ContentPart> = z.lazy((): z.ZodType<ContentPart> => z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }).strict(),
  z.object({ type: z.literal('image'), source: MediaSourceSchema }).strict(),
  z.object({ type: z.literal('audio'), source: MediaSourceSchema }).strict(),
  z.object({ type: z.literal('video'), source: MediaSourceSchema }).strict(),
  z.object({ type: z.literal('file'), source: MediaSourceSchema, name: z.string().optional() }).strict(),
  z.object({ type: z.literal('reasoning_summary'), text: z.string() }).strict(),
  z.object({ type: z.literal('tool_call'), call: ToolCallSchema }).strict(),
  z.object({
    type: z.literal('tool_result'),
    result: z.object({
      callId: z.string().min(1),
      content: z.array(ContentPartSchema),
      isError: z.boolean(),
    }).strict(),
  }).strict(),
  z.object({ type: z.literal('refusal'), text: z.string().optional(), reason: z.string().optional() }).strict(),
]));

export const ModelMessageSchema = z.object({
  id: z.string().min(1),
  role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
  content: z.array(ContentPartSchema),
  providerStateRef: z.string().min(1).optional(),
}).strict();
export type ModelMessage = z.infer<typeof ModelMessageSchema>;

export const ToolDefinitionSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), JsonValueSchema),
  strict: z.boolean().optional(),
}).strict();
export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>;

export const ToolChoiceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('auto') }).strict(),
  z.object({ type: z.literal('none') }).strict(),
  z.object({ type: z.literal('required') }).strict(),
  z.object({ type: z.literal('specific'), name: z.string().min(1) }).strict(),
]);
export type ToolChoice = z.infer<typeof ToolChoiceSchema>;

export const GenerationConfigSchema = z.object({
  maxOutputTokens: z.number().int().positive().optional(),
  temperature: z.number().finite().min(0).max(2).optional(),
  topP: z.number().finite().min(0).max(1).optional(),
  topK: z.number().int().positive().optional(),
  stopSequences: z.array(z.string()).optional(),
  seed: z.number().int().optional(),
}).strict();
export type GenerationConfig = z.infer<typeof GenerationConfigSchema>;

export const ReasoningConfigSchema = z.object({
  mode: z.enum(['auto', 'enabled', 'disabled']),
  effort: z.enum(['minimal', 'low', 'medium', 'high', 'max']).optional(),
  budgetTokens: z.number().int().positive().optional(),
  includeSummary: z.boolean().optional(),
}).strict();
export type ReasoningConfig = z.infer<typeof ReasoningConfigSchema>;

export const ResponseFormatSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text') }).strict(),
  z.object({ type: z.literal('json') }).strict(),
  z.object({
    type: z.literal('json_schema'),
    name: z.string().min(1),
    schema: z.record(z.string(), JsonValueSchema),
    strict: z.boolean().optional(),
  }).strict(),
]);
export type ResponseFormat = z.infer<typeof ResponseFormatSchema>;

export const ModelRequestSchema = z.object({
  protocolVersion: z.literal('1'),
  requestId: z.string().min(1),
  invocationId: z.string().min(1),
  model: z.string().min(1),
  messages: z.array(ModelMessageSchema).min(1),
  tools: z.array(ToolDefinitionSchema).optional(),
  toolChoice: ToolChoiceSchema.optional(),
  generation: GenerationConfigSchema.optional(),
  reasoning: ReasoningConfigSchema.optional(),
  responseFormat: ResponseFormatSchema.optional(),
  requiredCapabilities: z.array(ModelCapabilitySchema).max(32).optional(),
  providerOptions: z.record(z.string(), z.record(z.string(), JsonValueSchema)).optional(),
}).strict();
export type ModelRequest = z.infer<typeof ModelRequestSchema>;

export const FinishReasonSchema = z.enum([
  'stop',
  'length',
  'tool_calls',
  'content_filter',
  'refusal',
  'continuation_required',
  'cancelled',
  'error',
  'unknown',
]);
export type FinishReason = z.infer<typeof FinishReasonSchema>;

export const ModelUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  source: z.enum(['provider', 'estimated']),
  completeness: z.enum(['complete', 'partial', 'unknown']),
}).strict();
export type ModelUsage = z.infer<typeof ModelUsageSchema>;

export const ModelResponseSchema = z.object({
  requestId: z.string().min(1),
  invocationId: z.string().min(1),
  model: z.string().min(1),
  message: ModelMessageSchema,
  finishReason: FinishReasonSchema,
  usage: ModelUsageSchema.optional(),
  providerStateRef: z.string().min(1).optional(),
  providerState: JsonValueSchema.optional(),
}).strict();
export type ModelResponse = z.infer<typeof ModelResponseSchema>;

export const ModelErrorSchema = z.object({
  category: z.enum(['authentication', 'billing', 'rate_limit', 'invalid_request', 'unsupported_capability', 'provider_unavailable', 'transport', 'stream_interrupted', 'cancelled', 'unknown']),
  code: z.string().min(1),
  message: z.string().min(1),
  retryable: z.boolean(),
  upstreamStatus: z.number().int().min(100).max(599).optional(),
  retryAfterMs: z.number().int().nonnegative().max(3_600_000).optional(),
  requestId: z.string().min(1).optional(),
}).strict();
export type ModelError = z.infer<typeof ModelErrorSchema>;

const EventBaseSchema = z.object({
  invocationId: z.string().min(1),
  sequence: z.number().int().positive(),
  timestamp: z.number().int().nonnegative(),
});
export const ModelEventSchema = z.discriminatedUnion('type', [
  EventBaseSchema.extend({ type: z.literal('response.started'), responseId: z.string().min(1) }).strict(),
  EventBaseSchema.extend({ type: z.literal('content.started'), partId: z.string().min(1), partType: z.string().min(1) }).strict(),
  EventBaseSchema.extend({ type: z.literal('text.delta'), partId: z.string().min(1), text: z.string() }).strict(),
  EventBaseSchema.extend({ type: z.literal('reasoning_summary.delta'), partId: z.string().min(1), text: z.string() }).strict(),
  EventBaseSchema.extend({ type: z.literal('tool_call.started'), callId: z.string().min(1), name: z.string().min(1) }).strict(),
  EventBaseSchema.extend({ type: z.literal('tool_call.arguments.delta'), callId: z.string().min(1), delta: z.string() }).strict(),
  EventBaseSchema.extend({ type: z.literal('tool_call.completed'), call: ToolCallSchema }).strict(),
  EventBaseSchema.extend({ type: z.literal('content.completed'), partId: z.string().min(1), content: ContentPartSchema }).strict(),
  EventBaseSchema.extend({ type: z.literal('usage.updated'), usage: ModelUsageSchema }).strict(),
  EventBaseSchema.extend({ type: z.literal('response.completed'), response: ModelResponseSchema }).strict(),
  EventBaseSchema.extend({ type: z.literal('response.failed'), error: ModelErrorSchema }).strict(),
  EventBaseSchema.extend({ type: z.literal('response.cancelled') }).strict(),
]);
export type ModelEvent = z.infer<typeof ModelEventSchema>;

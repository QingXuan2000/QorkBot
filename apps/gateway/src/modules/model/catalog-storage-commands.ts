import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';
import type { ModelRoutingCatalog, ModelCapability } from './routing-catalog.js';
import type { ModelPricingCatalog } from './pricing-catalog.js';
import type { BudgetReconciliationService } from '../ops/budget-reconciliation.js';
import { JsonValueSchema } from './protocol/index.js';

const capabilities = z.array(z.enum(['text', 'tools', 'vision', 'json', 'streaming', 'reasoning']));
const logicalModelInputSchema = z.strictObject({
  id: z.string(), displayName: z.string(), requiredCapabilities: capabilities.optional(), enabled: z.boolean().optional(),
});
const channelInputSchema = z.strictObject({
  id: z.string().min(1), name: z.string(),
  protocol: z.enum(['mock', 'openai-responses', 'openai-chat', 'anthropic-messages', 'google-generate-content']),
  enabled: z.boolean().optional(), priority: z.number().int().nonnegative().optional(), weight: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().optional(), maxConcurrentRequests: z.number().int().positive().nullable().optional(),
  credentialRef: z.string().nullable().optional(), baseUrl: z.string().optional(),
  adapterConfig: z.record(z.string(), z.unknown()).optional(), retryPolicy: z.record(z.string(), z.unknown()).optional(),
});
const channelModelInputSchema = z.strictObject({
  id: z.string().optional(), channelId: z.string().min(1), logicalModelId: z.string().min(1), upstreamModelId: z.string().min(1),
  enabled: z.boolean().optional(), priority: z.number().int().optional(), weight: z.number().int().optional(),
  capabilities: z.strictObject({ supported: capabilities, contextWindow: z.number().int().positive().optional(), maxOutputTokens: z.number().int().positive().optional() }),
});
const routingPolicySchema = z.strictObject({
  logicalModelId: z.string().min(1), strategy: z.enum(['fixed', 'priority', 'weighted']), fixedChannelId: z.string().optional(),
  maxAttempts: z.number().int().positive(), preserveAffinity: z.boolean(), allowFailover: z.boolean(), allowCrossProviderFailover: z.boolean(),
});
const usageReconciliationSchema = z.strictObject({
  invocationId: z.string().min(1), principalId: z.string().min(1), expectedRevision: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative(), costMicros: z.number().int().nonnegative(),
  currency: z.string(), evidenceRef: z.string(), reason: z.string(),
  attempts: z.array(z.strictObject({
    attemptId: z.string().min(1), inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative(),
    costMicros: z.number().int().nonnegative(), currency: z.string(),
  })).optional(),
});
const pricingInputSchema = z.strictObject({
  channelModelId: z.string().min(1), currency: z.string(), inputMicrosPerMillion: z.number().int().nonnegative(),
  outputMicrosPerMillion: z.number().int().nonnegative(), cachedInputMicrosPerMillion: z.number().int().nonnegative().nullable().optional(),
  effectiveAt: z.number().int().nonnegative().optional(),
});

export function registerModelCatalogStorageCommands(
  processor: StorageWriteCommandProcessor,
  routing: ModelRoutingCatalog,
  pricing: ModelPricingCatalog,
  budget: BudgetReconciliationService,
): void {
  processor.register('model.logical_model.create', (value) => logicalModelInputSchema.parse(value),
    (database, input) => routing.createLogicalModelInTransaction(database, input));
  processor.register('model.channel.create', (value) => channelInputSchema.parse(value),
    (database, input) => routing.createChannelInTransaction(database, input));
  const channelRevisionSchema = z.strictObject({ channel: channelInputSchema, expectedRevision: z.number().int().positive() });
  processor.register('model.channel.revise', (value) => channelRevisionSchema.parse(value), (database, input) => {
    const { id, ...revision } = input.channel;
    return { id, revision: routing.reviseChannelInTransaction(database, id, input.expectedRevision, revision) };
  });
  processor.register('model.channel_model.create', (value) => channelModelInputSchema.parse(value),
    (database, input) => routing.putChannelModelInTransaction(database, input));
  processor.register('model.routing_policy.update', (value) => routingPolicySchema.parse(value),
    (database, input) => routing.setPolicyInTransaction(database, input.logicalModelId, input));
  processor.register('model.usage.reconcile', (value) => usageReconciliationSchema.parse(value),
    (database, input) => budget.reconcileInTransaction(database, input));
  processor.register('model.pricing.create', (value) => pricingInputSchema.parse(value),
    (database, input) => pricing.createRevisionInTransaction(database, input));
}

const providerSyncSchema = z.strictObject({
  id: z.string().min(1), name: z.string(), protocol: z.enum(['mock', 'openai-responses', 'openai-chat', 'anthropic-messages', 'google-generate-content']),
  baseUrl: z.string(), credentialRef: z.string().nullable(), priority: z.number().int(),
  models: z.array(z.strictObject({
    upstreamModelId: z.string().min(1), capabilities,
    contextWindow: z.number().int().positive().optional(), maxOutputTokens: z.number().int().positive().optional(),
    providerOptions: z.record(z.string(), z.record(z.string(), JsonValueSchema)).optional(),
  })).min(1),
  defaultModelId: z.string().min(1), isDefault: z.boolean(), modelsDiscovered: z.boolean(), keyEnv: z.string().optional(),
});
const inactiveProvidersSchema = z.strictObject({ activeIds: z.array(z.string()) });

export function registerModelProviderStorageCommands(processor: StorageWriteCommandProcessor, routing: ModelRoutingCatalog): void {
  processor.register('model.provider.sync', (value) => providerSyncSchema.parse(value), (database, input) => {
    if (input.credentialRef && input.keyEnv) {
      const existing = database.prepare('SELECT status FROM secret_refs WHERE name=?').get(input.credentialRef) as { status: string } | undefined;
      const now = Date.now(), externalRef = 'env:' + input.keyEnv;
      if (!existing) database.prepare("INSERT INTO secret_refs(id,name,provider,external_ref,status,created_at,updated_at) VALUES (?,?,'env',?,'active',?,?)")
        .run(randomUUID(), input.credentialRef, externalRef, now, now);
      else if (existing.status === 'active') database.prepare("UPDATE secret_refs SET provider='env',external_ref=?,updated_at=? WHERE name=? AND status='active'")
        .run(externalRef, now, input.credentialRef);
    }
    return routing.syncConfiguredProviderInTransaction(database, input as typeof input & { models: Array<{ upstreamModelId: string; capabilities: ModelCapability[]; contextWindow?: number; maxOutputTokens?: number; providerOptions?: Record<string, Record<string, import('./protocol/index.js').JsonValue>> }> });
  });
  processor.register('model.providers.disable_missing', (value) => inactiveProvidersSchema.parse(value),
    (database, input) => routing.disableMissingConfiguredProvidersInTransaction(database, input.activeIds));
}

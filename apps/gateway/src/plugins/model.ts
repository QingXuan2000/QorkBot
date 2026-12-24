import type { Plugin } from 'cordis';
import type { GatewayContext } from '../kernel/context.js';
import { ModelInvocationService } from '../modules/model/model-invocation.js';
import { ModelPricingCatalog } from '../modules/model/pricing-catalog.js';
import { ProviderStateStore } from '../modules/model/provider-state-store.js';
import { observeNativeResources } from '../modules/ops/native-resource-inventory.js';
import { configuredMonthlyModelLimit } from '../modules/ops/budget-reconciliation.js';
import { applyMutationCapabilityProbe, applyReadOnlyCapabilityProbe, getMutationCapabilityProbeFailures,
  getReadOnlyCapabilityProbeFailures, isMutationCapabilityProbeVerified, isReadOnlyCapabilityProbeVerified,
  resolveToolCapabilities } from '../modules/execution/capabilities.js';

export const modelPlugin: Plugin.Function<GatewayContext> = async (ctx) => {
  const configuredToolMode = ctx.gatewayConfig.tools.mode;
  if (configuredToolMode === 'sandboxed_read' || configuredToolMode === 'sandboxed_mutation') {
    try {
      const report = await ctx.workerPool.runIsolationProbe(ctx.startupSignal);
      const capacity = await ctx.controlPlaneCapacityProtection.ensureProtection();
      const mutationMode = configuredToolMode === 'sandboxed_mutation';
      const workspaceQuotas = mutationMode
        ? await ctx.nativeMutationExecutor.verifyEnabledWorkspaceQuotas()
        : undefined;
      const resources = await observeNativeResources(ctx.store);
      const resourcesSafe = resources.status === 'observed' && resources.findingsCount === 0;
      const verified = (mutationMode ? isMutationCapabilityProbeVerified(report) : isReadOnlyCapabilityProbeVerified(report))
        && capacity.status === 'protected' && resourcesSafe;
      // Each Bot's mutation tools are separately gated by verifyBotWorkspaceQuota at invocation.
      const readFallback = mutationMode && !verified && isReadOnlyCapabilityProbeVerified(report)
        && capacity.status === 'protected' && resourcesSafe;
      ctx.gatewayConfig.tools = { ...ctx.gatewayConfig.tools, mode: readFallback ? 'sandboxed_read' : mutationMode
        ? applyMutationCapabilityProbe(configuredToolMode, verified)
        : applyReadOnlyCapabilityProbe(configuredToolMode, verified) };
      const failedChecks = [
        ...(mutationMode ? getMutationCapabilityProbeFailures(report) : getReadOnlyCapabilityProbeFailures(report)),
        ...(capacity.status === 'protected' ? [] : ['controlPlaneCapacity']),
        ...(resourcesSafe ? [] : ['nativeResourceInventory']),
      ];
      const capability = mutationMode ? 'sandboxed_mutation' : 'sandboxed_read';
      ctx.gatewayLogger[verified ? 'info' : 'warn']({ event: 'gateway.capability.probe.completed',
        capability, verified, effectiveMode: ctx.gatewayConfig.tools.mode, probeId: report.probeId, failedChecks,
        controlPlaneCapacity: capacity.status,
        workspaceQuotas: workspaceQuotas && { verified: workspaceQuotas.verified,
          checkedBotCount: workspaceQuotas.checkedBotCount, failedBotIds: workspaceQuotas.failedBotIds } },
      verified ? 'Native execution capability was verified' : 'Native execution capability was disabled because an isolation or storage check failed');
      if (mutationMode && !workspaceQuotas?.verified) {
        ctx.gatewayLogger.warn({ event: 'gateway.workspace_quota.unverified', failedBotIds: workspaceQuotas?.failedBotIds },
          'Mutation tools remain disabled for Bots without a verified workspace quota');
      }
    } catch (error) {
      if (ctx.startupSignal.aborted) throw error;
      const mutationMode = configuredToolMode === 'sandboxed_mutation';
      ctx.gatewayConfig.tools = { ...ctx.gatewayConfig.tools, mode: mutationMode
        ? applyMutationCapabilityProbe(configuredToolMode, false)
        : applyReadOnlyCapabilityProbe(configuredToolMode, false) };
      ctx.gatewayLogger.warn({ event: 'gateway.capability.probe.failed', capability: mutationMode ? 'sandboxed_mutation' : 'sandboxed_read',
        error: error instanceof Error ? error.message : 'probe_failed' },
      'Native execution capability was disabled because the Supervisor probe failed');
    }
  }
  ctx.set('verifyRestoreCapabilities', async () => {
    if (configuredToolMode !== 'sandboxed_read' && configuredToolMode !== 'sandboxed_mutation') return [];
    if (ctx.gatewayConfig.tools.mode !== configuredToolMode) return ['native_capability_disabled'];
    const failures: string[] = [];
    try {
      const report = await ctx.workerPool.runIsolationProbe(ctx.startupSignal);
      const mutation = configuredToolMode === 'sandboxed_mutation';
      if (!(mutation ? isMutationCapabilityProbeVerified(report) : isReadOnlyCapabilityProbeVerified(report))) failures.push('native_isolation');
      if ((await ctx.controlPlaneCapacityProtection.ensureProtection()).status !== 'protected') failures.push('control_plane_capacity');
      const resources = await observeNativeResources(ctx.store);
      if (resources.status !== 'observed' || resources.findingsCount !== 0) failures.push('native_resource_inventory');
    } catch (error) {
      if (ctx.startupSignal.aborted) throw error;
      failures.push('native_probe_failed');
    }
    return failures;
  });
  const isRemoteAdapter = Object.values(ctx.gatewayConfig.providers).some((provider) => provider.api_mode !== 'mock');
  const reservationMicros = isRemoteAdapter ? Number(process.env.MODEL_MAX_RESERVATION_MICROS) : 0;
  if (!Number.isSafeInteger(reservationMicros) || reservationMicros < 0 || (isRemoteAdapter && reservationMicros === 0)) {
    throw new Error('MODEL_MAX_RESERVATION_MICROS must be a positive integer when a remote model adapter is enabled.');
  }
  if (process.env.QORKBOT_REQUIRE_PRODUCTION_BUDGET === '1' && isRemoteAdapter) {
    const monthlyLimit = configuredMonthlyModelLimit();
    if (monthlyLimit === undefined || monthlyLimit < reservationMicros) {
      throw new Error('Production requires MODEL_MONTHLY_RESERVATION_LIMIT_MICROS to cover at least one MODEL_MAX_RESERVATION_MICROS reservation.');
    }
  }
  const pricing = new ModelPricingCatalog(ctx.store, Date.now, (db, action, payload) => {
    db.prepare('INSERT INTO audit_log(principal_id,action,decision,payload,created_at) VALUES (?,?,?,?,?)')
      .run('local-admin', action, 'allow', JSON.stringify(payload), Date.now());
  });
  ctx.set('modelPricing', pricing);

  let providerStates: ProviderStateStore | undefined;
  const stateKey = process.env.MODEL_STATE_ENCRYPTION_KEY;
  providerStates = stateKey?.trim() ? new ProviderStateStore(ctx.store, stateKey) : undefined;
  if (providerStates) ctx.set('providerStates', providerStates);

  const capabilities = resolveToolCapabilities(ctx.gatewayConfig);
  const pluginTools = ctx.pluginTools?.descriptors() ?? [];
  ctx.set('modelInvocations', new ModelInvocationService(ctx.store, ctx.modelAdapter, undefined, [...capabilities.tools, ...pluginTools],
    Date.now, reservationMicros, 60_000, ctx.modelRouting, ctx.modelAdapters, pricing, providerStates, ctx.modelWrites,
    (runId) => {
      const botId = ctx.store.read((db) => db.prepare('SELECT bot_id FROM runs WHERE id=?').get(runId)?.bot_id);
      return typeof botId === 'string' ? ctx.nativeMutationExecutor.verifyBotWorkspaceQuota(botId) : Promise.resolve(false);
    }));
  ctx.gatewayLogger.info({ event: 'gateway.plugin.loaded', plugin: 'model-invocation', adapter: ctx.modelAdapter.id }, 'Model invocation service is ready');
};
modelPlugin.inject = ['store', 'modelAdapter', 'modelRouting', 'modelAdapters', 'budgetReconciliation', 'storageWriteProcessor',
  'modelWrites', 'workerPool', 'nativeMutationExecutor', 'controlPlaneCapacityProtection', 'startupSignal', 'gatewayLogger', 'gatewayConfig', 'pluginTools'];

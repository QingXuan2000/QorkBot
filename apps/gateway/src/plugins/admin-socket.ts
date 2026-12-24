import type { Plugin } from 'cordis';
import type { GatewayContext } from '../kernel/context.js';
import { AdminSocket } from '../modules/api/admin-socket.js';
import { QuiescentBackupService } from '../modules/ops/backup.js';

export const adminSocketPlugin: Plugin.Function<GatewayContext> = (ctx) => {
  const quiescentBackup = new QuiescentBackupService(ctx.gatewayConfig, ctx.store, ctx.scheduler, ctx.agentLoop, ctx.persistentAlerts, ctx.workspaceUsage, ctx.walMaintenance, ctx.eventRetention, ctx.modelWrites);
  ctx.set('quiescentBackup', quiescentBackup);
  const socket = new AdminSocket(ctx.gatewayConfig, ctx.gatewayLogger, ctx.store, ctx.botRuntime, ctx.administratorAuthorizer, ctx.modelRouting, ctx.modelPricing, ctx.modelWrites, ctx.agentLoop, ctx.executionReceiptSpool, ctx.readiness, ctx.scheduler, ctx.persistentAlerts, ctx.budgetReconciliation, ctx.workspaceUsage, ctx.walMaintenance, ctx.runStorageCapacity, ctx.eventRetention, quiescentBackup, ctx.verifyRestoreCapabilities, ctx.pluginTools, ctx.pluginApis);
  ctx.set('adminSocket', socket);
  ctx.on('dispose', () => { void socket.close(); });
  ctx.gatewayLogger.info({ event: 'gateway.plugin.loaded', plugin: 'admin-socket' }, 'Admin Socket is configured');
};
adminSocketPlugin.inject = ['gatewayConfig', 'gatewayLogger', 'store', 'storageWriteProcessor', 'botRuntime', 'administratorAuthorizer', 'modelRouting', 'modelPricing', 'modelWrites', 'agentLoop', 'executionReceiptSpool', 'readiness', 'scheduler', 'persistentAlerts', 'budgetReconciliation', 'workspaceUsage', 'walMaintenance', 'runStorageCapacity', 'eventRetention', 'verifyRestoreCapabilities', 'pluginTools', 'pluginApis'];

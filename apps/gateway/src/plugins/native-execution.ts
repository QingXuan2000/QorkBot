import type { Plugin } from 'cordis';
import type { GatewayContext } from '../kernel/context.js';
import { join } from 'node:path';
import { NativeReadExecutor } from '../modules/execution/native-read-executor.js';
import { NativeMutationExecutor } from '../modules/execution/native-mutation-executor.js';
import { ControlPlaneCapacityProtection } from '../modules/ops/control-plane-capacity-protection.js';
import { ExecutionReceiptSpool } from '../modules/execution/receipt-spool.js';
import { WorkspaceProjectQuotaVerifier } from '../modules/ops/workspace-project-quota.js';

export const nativeExecutionPlugin: Plugin.Function<GatewayContext> = (ctx) => {
  ctx.set('executionReceiptSpool', new ExecutionReceiptSpool(join(ctx.gatewayConfig.dataDir, 'execution', 'receipts')));
  ctx.set('nativeReadExecutor', new NativeReadExecutor(ctx.store, ctx.gatewayConfig.dataDir, ctx.workerPool, ctx.modelWrites));
  const controlPlaneStorage = ctx.gatewayConfig.storage?.control_plane;
  const minimumFreeBytes = ctx.gatewayConfig.workspace?.global?.min_free_disk_bytes ?? 5_368_709_120;
  const capacityProtection = new ControlPlaneCapacityProtection(ctx.gatewayConfig.dataDir, {
    reserveBytes: controlPlaneStorage?.emergency_reserve_bytes ?? 536_870_912,
    reserveInodes: controlPlaneStorage?.emergency_reserve_inodes ?? 2_048,
    minimumFreeBytes, minimumFreeInodes: 8_192,
  });
  ctx.set('controlPlaneCapacityProtection', capacityProtection);
  const workspaceProjectQuota = new WorkspaceProjectQuotaVerifier();
  ctx.set('nativeMutationExecutor', new NativeMutationExecutor(ctx.store, ctx.gatewayConfig.dataDir, ctx.workerPool,
    ctx.modelWrites, capacityProtection, ctx.workspaceUsage, workspaceProjectQuota));
  ctx.gatewayLogger.info({ event: 'gateway.plugin.loaded', plugin: 'native-execution', capabilitiesPublished: false },
    'Native execution coordinator is ready; capability publication remains gated');
};
nativeExecutionPlugin.inject = ['store', 'gatewayConfig', 'workerPool', 'storageWriteProcessor', 'modelWrites', 'workspaceUsage', 'gatewayLogger'];

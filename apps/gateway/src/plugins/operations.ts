import type { Plugin } from 'cordis';
import type { GatewayContext } from '../kernel/context.js';
import { PersistentAlertService } from '../modules/ops/alerts.js';
import { BudgetReconciliationService, configuredMonthlyModelLimit } from '../modules/ops/budget-reconciliation.js';
import { WorkspaceUsageService } from '../modules/ops/workspace-usage.js';
import { WalMaintenanceService } from '../modules/ops/wal-maintenance.js';
import { EventRetentionService } from '../modules/ops/event-retention.js';
import { RunStorageCapacityService, defaultRunStorageReservationBytes } from '../modules/ops/run-storage-capacity.js';

export const operationsPlugin: Plugin.Function<GatewayContext> = (ctx) => {
  const minFreeDiskBytes = ctx.gatewayConfig.workspace?.global.min_free_disk_bytes ?? 5_368_709_120;
  ctx.set('persistentAlerts', new PersistentAlertService(ctx.store, ctx.gatewayLogger, ctx.gatewayConfig.dataDir, ctx.modelWrites, 30_000, minFreeDiskBytes));
  const reservationBytes = ctx.gatewayConfig.storage?.control_plane.run_reservation_bytes ?? defaultRunStorageReservationBytes;
  const runStorageCapacity = new RunStorageCapacityService(ctx.store, ctx.gatewayConfig.dataDir, minFreeDiskBytes, ctx.modelWrites, reservationBytes);
  ctx.scope.ensure(async () => {
    const capacityReconciled = await runStorageCapacity.reconcile();
    if (!capacityReconciled) ctx.gatewayLogger.warn({ event: 'gateway.storage_capacity.reconcile_incomplete', ...runStorageCapacity.snapshot() },
      'Some queued or owned Runs remain unreserved; Gateway retries blocked work every 30 seconds when capacity allows');
  });
  ctx.set('runStorageCapacity', runStorageCapacity);
  ctx.set('budgetReconciliation', new BudgetReconciliationService(ctx.store, configuredMonthlyModelLimit()));
  const protection = ctx.gatewayConfig.workspace?.protection ?? {
    soft_limit_bytes: 5_368_709_120,
    stop_threshold_bytes: 8_589_934_592,
    max_files: 200_000,
    max_single_file_bytes: 134_217_728,
    scan_interval: '60s',
  };
  const scanIntervalSeconds = Number(protection.scan_interval.slice(0, -1));
  const scanIntervalMs = scanIntervalSeconds * 1_000;
  if (!Number.isSafeInteger(scanIntervalMs)) throw new RangeError('workspace.protection.scan_interval is too large.');
  ctx.set('workspaceUsage', new WorkspaceUsageService(ctx.store, ctx.gatewayLogger, {
    softLimitBytes: protection.soft_limit_bytes,
    stopThresholdBytes: protection.stop_threshold_bytes,
    maxFiles: protection.max_files,
    maxSingleFileBytes: protection.max_single_file_bytes,
    scanIntervalMs,
    minimumFreeBytes: minFreeDiskBytes,
  }, ctx.modelWrites));
  const walPolicy = ctx.gatewayConfig.storage?.wal ?? { checkpoint_threshold_bytes: 67_108_864, pressure_threshold_bytes: 268_435_456, recovery_threshold_bytes: 134_217_728 };
  ctx.set('walMaintenance', new WalMaintenanceService(ctx.store, ctx.gatewayLogger, 60_000, Date.now, walPolicy));
  const retention = ctx.gatewayConfig.retention;
  const retentionDays = Number((retention?.streaming_events ?? '7d').slice(0, -1));
  const settledJobRunDays = Number((retention?.settled_job_runs ?? '30d').slice(0, -1));
  const toolOutputDays = Number((retention?.unreferenced_tool_output ?? '30d').slice(0, -1));
  const operationLedgerDays = Number((retention?.operation_ledger ?? '7d').slice(0, -1));
  ctx.set('eventRetention', new EventRetentionService(ctx.store, ctx.gatewayLogger, retentionDays * 86_400_000, 60_000, Date.now,
    retention?.enabled ?? true, settledJobRunDays * 86_400_000, toolOutputDays * 86_400_000, ctx.modelWrites, undefined, false,
    operationLedgerDays * 86_400_000));
  ctx.gatewayLogger.info({ event: 'gateway.plugin.loaded', plugin: 'operations' }, 'Persistent Operations services are ready');
};
operationsPlugin.inject = ['store', 'storageWriteProcessor', 'modelWrites', 'gatewayLogger', 'gatewayConfig'];

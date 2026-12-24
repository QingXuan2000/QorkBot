import { Context } from 'cordis';
import { LocalMemoryPipeline } from '../modules/runtime/local-memory-pipeline.js';
import pino, { type Logger } from 'pino';
import type { AddressInfo } from 'node:net';
import { loadConfig, protocolForApiMode, type GatewayConfig } from '../config.js';
import { accessPlugin } from '../plugins/access.js';
import { adminSocketPlugin } from '../plugins/admin-socket.js';
import { corePlugin } from '../plugins/core.js';
import { webSearchPlugin } from '../plugins/web-search.js';
import { modelAdapterPlugin } from '../plugins/model-adapter.js';
import { modelPlugin } from '../plugins/model.js';
import { agentLoopPlugin } from '../plugins/agent-loop.js';
import { schedulerPlugin } from '../plugins/scheduler.js';
import { operationsPlugin } from '../plugins/operations.js';
import { storePlugin } from '../plugins/store.js';
import { runtimePlugin } from "../plugins/runtime.js";
import { toolsPlugin } from '../plugins/tools.js';
import { workerPoolPlugin } from '../plugins/worker-pool.js';
import { nativeExecutionPlugin } from '../plugins/native-execution.js';
import type { ReadinessService } from '../modules/core/readiness.js';
import type { GatewayStore } from '../modules/store/sqlite-store.js';
import type { AdminSocket } from '../modules/api/admin-socket.js';
import { isStorageAdmissionAvailable, observeDataFilesystem, observeWorkspaceFilesystem } from '../modules/ops/storage-policy.js';
import type { CanonicalModelAdapter } from '../modules/model/service.js';
import type { BotRuntime } from "../modules/runtime/bot-runtime.js";
import { GatewayInstanceLock } from '../modules/core/instance-lock.js';
import { readBackupMaintenanceIntent } from '../modules/ops/backup.js';
import { readRestoreState } from '../modules/ops/restore-state.js';
import { observeNativeResources } from '../modules/ops/native-resource-inventory.js';
import { ReceiptSpoolError, type ExecutionReceiptSpool } from '../modules/execution/receipt-spool.js';
import { importExecutionRecoveryHandoff } from '../modules/execution/recovery-handoff.js';
import { recordStartupToolMode } from '../modules/api/tool-mode-settings.js';
import './context.js';

export interface StartGatewayOptions {
  onRestart?: () => void;
  config?: GatewayConfig;
  logger?: Logger;
  authorizeAdministrator?: (principalId: string) => void;
  isSystemAvailable?: () => boolean;
  /** Trusted in-process QMP adapter injection for acceptance fixtures and host integrations. */
  adapterOverride?: CanonicalModelAdapter;
  signal?: AbortSignal;
}

export class GatewayStartupInterruptedError extends Error {
  constructor(cause?: unknown) {
    super('Gateway startup was interrupted before readiness.', { cause });
    this.name = 'GatewayStartupInterruptedError';
  }
}

function throwIfStartupInterrupted(signal: AbortSignal): void {
  if (signal.aborted) throw new GatewayStartupInterruptedError(signal.reason);
}

export interface GatewayHandle {
  readonly config: GatewayConfig;
  readonly address: AddressInfo | undefined;
  readonly logger: Logger;
  readonly runtime: BotRuntime;
  readonly agentLoop: import('../modules/runtime/agent-loop.js').AgentLoop;
  readonly adminSocketPath: string;
  readonly readiness: ReadinessService;
  stop(): Promise<void>;
}

export async function startGateway(options: StartGatewayOptions = {}): Promise<GatewayHandle> {
  const bootstrapLogger = options.logger ?? pino({ level: process.env.QORKBOT_LOG_LEVEL ?? 'info' });
  const signal = options.signal ?? new AbortController().signal;
  let config: GatewayConfig;

  try {
    config = options.config ?? await loadConfig({ signal });
    throwIfStartupInterrupted(signal);
  } catch (error) {
    if (signal.aborted) {
      const interrupted = new GatewayStartupInterruptedError(signal.reason ?? error);
      bootstrapLogger.warn({ event: 'gateway.startup.interrupted', err: interrupted }, interrupted.message);
      throw interrupted;
    }
    bootstrapLogger.error({ event: 'gateway.config.invalid', err: error }, 'Gateway configuration failed');
    throw error;
  }

  const logger = options.logger ?? pino({ level: config.logLevel });
  const requestedToolsMode = config.tools.mode;
  const supportedToolsMode = () => config.tools.mode === requestedToolsMode
    || requestedToolsMode === 'sandboxed_mutation' && config.tools.mode === 'sandboxed_read';
  recordStartupToolMode(config);
  let nativeInventoryHealthy = true;
  const context = new Context();
  let lockLost = false;
  context.set('gatewayConfig', config);
  context.set('gatewayLogger', logger);
  context.set('startupSignal', signal);
  context.set('modelAdapterOverride', { adapter: options.adapterOverride });
  context.set('administratorAuthorizer', options.authorizeAdministrator ?? ((principalId: string) => {
    if (principalId !== 'local-admin') throw new Error('Administrator authorization is not configured for this Principal.');
  }));
  const minFreeDiskBytes = config.workspace?.global.min_free_disk_bytes ?? 5_368_709_120;
  const createAvailabilitySnapshot = () => {
    const systemReady = !lockLost && (options.isSystemAvailable?.() ?? true) && nativeInventoryHealthy
      && supportedToolsMode() && readiness?.state !== 'failed'
      && (!store || store.getSystemMode() === 'ready')
      && (!walMaintenance || ['available', 'busy'].includes(walMaintenance.snapshot().status))
      && isStorageAdmissionAvailable(observeDataFilesystem(config.dataDir, minFreeDiskBytes));
    return (workspacePath?: string) => systemReady
      && (!workspacePath || isStorageAdmissionAvailable(observeWorkspaceFilesystem(workspacePath, minFreeDiskBytes)));
  };
  context.set('createAvailabilitySnapshot', createAvailabilitySnapshot);
  context.set('systemAvailability', (workspacePath?: string) => createAvailabilitySnapshot()(workspacePath));
  logger.info(
    { event: 'gateway.starting', modelAdapter: protocolForApiMode(config.providers[config.default_provider]!.api_mode), tools: config.tools.mode },
    'Starting QorkBot Gateway',
  );

  let store: GatewayStore | undefined;
  let modelWrites: import('../modules/store/storage-write-command-queue.js').StorageWriteCommandQueue | undefined;
  let runtime: BotRuntime | undefined;
  let access: import('../modules/api/http-access.js').HttpAccess | undefined;
  let adminSocket: AdminSocket | undefined;
  let receiptSpool: ExecutionReceiptSpool | undefined;
  let readiness: ReadinessService | undefined;
  let instanceLock: GatewayInstanceLock | undefined;
  let persistentAlerts: import('../modules/ops/alerts.js').PersistentAlertService | undefined;
  let workspaceUsage: import('../modules/ops/workspace-usage.js').WorkspaceUsageService | undefined;
  let walMaintenance: import('../modules/ops/wal-maintenance.js').WalMaintenanceService | undefined;
  let eventRetention: import('../modules/ops/event-retention.js').EventRetentionService | undefined;
  let storageRetryTimer: NodeJS.Timeout | undefined;
  let storageRetryPass: Promise<void> | undefined;
  let nativeInventoryTimer: NodeJS.Timeout | undefined;
  let nativeInventoryScan: Promise<void> | undefined;

  try {
    instanceLock = await GatewayInstanceLock.acquire(config.dataDir, (error) => {
      lockLost = true;
      readiness?.markFailed();
      logger.error({ event: 'gateway.instance_lock.lost', err: error }, 'Gateway lost exclusive ownership of its Data Directory');
      void access?.close();
      void adminSocket?.close();
      void context.get('scheduler')?.stop();
      void persistentAlerts?.stop();
      void context.get('workspaceUsage')?.stop();
      void context.get('walMaintenance')?.stop();
      void context.get('eventRetention')?.stop();
      if (storageRetryTimer) clearInterval(storageRetryTimer);
      storageRetryTimer = undefined;
      if (nativeInventoryTimer) clearInterval(nativeInventoryTimer);
      nativeInventoryTimer = undefined;
      void context.get('agentLoop')?.shutdown('instance_lock_lost');
    });
    logger.info({ event: 'gateway.instance_lock.acquired', instanceId: instanceLock.instanceId, dataDir: instanceLock.canonicalDataDir }, 'Gateway Data Directory is exclusively owned');
    const pendingRestore = await readRestoreState(instanceLock.canonicalDataDir);
    if (pendingRestore?.stage === 'installing') {
      throw new Error('Restore installation is incomplete; Gateway will not open this Data Directory. Stop the service and resume with `pnpm restore <backup-dir>`.');
    }
    const pluginScopes = [
      context.plugin(corePlugin),
      context.plugin(storePlugin),
      context.plugin(operationsPlugin),
      context.plugin(runtimePlugin),
      context.plugin(modelAdapterPlugin),
      context.plugin(workerPoolPlugin),
      context.plugin(nativeExecutionPlugin),
      context.plugin(toolsPlugin),
      context.plugin(webSearchPlugin),
      context.plugin(modelPlugin),
      context.plugin(agentLoopPlugin),
      context.plugin(schedulerPlugin),
      context.plugin(adminSocketPlugin),
      context.plugin(accessPlugin),
    ];

    await context.start();
    throwIfStartupInterrupted(signal);
    const failedPlugin = pluginScopes.find((scope) => scope.runtime.error);
    if (failedPlugin) throw failedPlugin.runtime.error;

    store = context.get('store');
    modelWrites = context.get('modelWrites');
    runtime = context.get('botRuntime');
    access = context.get('access');
    adminSocket = context.get('adminSocket');
    adminSocket?.setRestartHandler(options.onRestart);
    receiptSpool = context.get('executionReceiptSpool');
    readiness = context.get('readiness');
    persistentAlerts = context.get('persistentAlerts');
    workspaceUsage = context.get('workspaceUsage');
    walMaintenance = context.get('walMaintenance');
    eventRetention = context.get('eventRetention');
    if (!store || !modelWrites || !runtime || !access || !adminSocket || !receiptSpool || !readiness || !persistentAlerts || !workspaceUsage || !walMaintenance || !eventRetention) {
      throw new Error(`Gateway plugins started without registering all required services (store=${Boolean(store)}, runtime=${Boolean(runtime)}, access=${Boolean(access)}, adminSocket=${Boolean(adminSocket)}, receiptSpool=${Boolean(receiptSpool)}, readiness=${Boolean(readiness)}, persistentAlerts=${Boolean(persistentAlerts)}, workspaceUsage=${Boolean(workspaceUsage)}, walMaintenance=${Boolean(walMaintenance)}, eventRetention=${Boolean(eventRetention)}).`);
    }
    readiness.setSystemModeProvider(() => store?.getSystemMode() ?? 'paused');
    readiness.setToolsProvider(() => config.tools.mode);
    readiness.setCapabilityProvider(() => supportedToolsMode() && nativeInventoryHealthy);
    readiness.setStorageProvider(() => observeDataFilesystem(config.dataDir, minFreeDiskBytes));
    readiness.setWalProvider(() => {
      const { status, checkedAt, walBytes, checkpointThresholdBytes, pressureThresholdBytes, recoveryThresholdBytes } = walMaintenance!.snapshot();
      return { status, checkedAt, walBytes, checkpointThresholdBytes, pressureThresholdBytes, recoveryThresholdBytes };
    });
    let systemMode = store.getSystemMode();
    if (!supportedToolsMode() && systemMode !== 'paused') {
      await modelWrites.submitCommand('system.mode.transition', { mode: 'paused' });
      systemMode = 'paused';
      logger.error({ event: 'gateway.capability.admission_paused', requestedToolsMode },
        'Native capability verification failed; persistent Admission and Claim are paused');
    }
    instanceLock.assertHeld();

    const agentLoop = context.get('agentLoop');
    if (!agentLoop) throw new Error('Gateway Agent Loop was not registered.');
    const workerPool = context.get('workerPool');
    if (!workerPool) throw new Error('Gateway Worker Pool was not registered.');
    const scheduler = context.get('scheduler');
    if (!scheduler) throw new Error('Gateway Scheduler was not registered.');
    const backupIntent = await readBackupMaintenanceIntent(config.dataDir);
    const restoreState = await readRestoreState(config.dataDir);
    if (backupIntent) {
      if (systemMode !== 'paused') await modelWrites.submitCommand('system.mode.transition', { mode: 'paused' });
      systemMode = 'paused';
      logger.warn({ event: 'gateway.backup.interrupted', backupId: backupIntent.backupId, stage: backupIntent.stage }, 'Gateway entered paused mode after an interrupted backup');
    } else if (restoreState) {
      if (systemMode !== 'paused') await modelWrites.submitCommand('system.mode.transition', { mode: 'paused' });
      systemMode = 'paused';
      logger.warn({ event: 'gateway.restore.quarantined', backupId: restoreState.backupId, stage: restoreState.stage, completedComponents: restoreState.completedComponents }, 'Gateway entered Restore Quarantine; automatic Run recovery is disabled');
    } else {
      try {
        const orphanTemporaryReceipts = await receiptSpool.reconcileOrphanTemporaryReceipts(store);
        if (orphanTemporaryReceipts.recovered) logger.info({ event: 'gateway.receipt_temps.reconciled', count: orphanTemporaryReceipts.recovered },
          'Recovered complete Receipt temporary files');
        if (orphanTemporaryReceipts.unresolved) logger.warn({ event: 'gateway.receipt_temps.unresolved', count: orphanTemporaryReceipts.unresolved },
          'Unparseable or mismatched Receipt temporary files were retained and remain charged against spool capacity');
        const orphanReservations = await receiptSpool.reconcileOrphanReservations(store);
        if (orphanReservations) logger.info({ event: 'gateway.receipt_reservations.reconciled', count: orphanReservations },
          'Reclaimed Receipt Spool reservations without an execution record');
        const recoveryHandoffs = await receiptSpool.listRecoveryHandoffs();
        for (const recoveryHandoff of recoveryHandoffs) {
          try {
            if (recoveryHandoff.handoff.receipt) await receiptSpool.persist(recoveryHandoff.handoff.receipt);
            const imported = await importExecutionRecoveryHandoff(store, recoveryHandoff, Date.now(), modelWrites);
            await receiptSpool.removeRecoveryHandoff(recoveryHandoff.handoff.executionId);
            await receiptSpool.releaseExecutionReservation(recoveryHandoff.handoff.executionId);
            logger.info({ event: 'gateway.recovery_handoff.imported', executionId: recoveryHandoff.handoff.executionId,
              evidenceCount: imported.evidenceCount, replayedEvidenceCount: imported.replayedEvidenceCount,
              receiptImported: imported.receiptImported, outcome: imported.executionOutcome },
            'Imported a signed Worker/Supervisor Recovery Handoff');
          } catch (error) {
            logger.warn({ event: 'gateway.recovery_handoff.import_failed',
              executionId: recoveryHandoff.handoff.executionId, code: error instanceof Error ? error.message : 'recovery_handoff_failed' },
            'Worker/Supervisor handoff remains on disk; its Run will remain subject to the Recovery Gate');
          }
        }
      } catch (error) {
        logger.warn({ event: 'gateway.recovery_handoff.scan_failed',
          code: error instanceof ReceiptSpoolError ? error.code : 'io_failure' },
        'Recovery Handoff Spool scan failed; unresolved executions will remain in recovery review');
      }
      let spooledReceipts: Awaited<ReturnType<ExecutionReceiptSpool['list']>> = [];
      try {
        const scan = await receiptSpool.scanForRecovery();
        spooledReceipts = scan.receipts;
        if (scan.unresolved.length) logger.warn({ event: 'gateway.receipt_spool.unresolved', count: scan.unresolved.length,
          reasons: scan.unresolved.reduce<Record<string, number>>((counts, receipt) => {
            counts[receipt.reason] = (counts[receipt.reason] ?? 0) + 1;
            return counts;
          }, {}) }, 'Malformed final Receipts remain in the Spool for manual review');
      } catch (error) {
        logger.warn({ event: 'gateway.receipt_spool.scan_failed', code: error instanceof ReceiptSpoolError ? error.code : 'io_failure' },
          'Receipt Spool scan failed; unresolved executions will remain in recovery review');
      }
      for (const receipt of spooledReceipts) {
        try {
          const imported = await receiptSpool.importFromSpool(store, receipt.executionId, Date.now(), modelWrites);
          logger.info({ event: 'gateway.receipt_spool.imported', replayed: imported.replayed }, 'Imported a durable Execution Receipt');
        } catch (error) {
          logger.warn({ event: 'gateway.receipt_spool.import_failed', code: error instanceof ReceiptSpoolError ? error.code : 'receipt_import_failed' },
            'Execution Receipt could not be imported; its Run will remain subject to the Recovery Gate');
        }
      }
      const recoveredRuns = await agentLoop.recoverOwnedRuns();
      for (const result of recoveredRuns) {
        logger.info({ event: 'gateway.run.recovered', runId: result.runId, status: result.status }, 'Recovered persisted Run');
      }
      const receiptsPendingAcknowledgement = store.read((db) => (db.prepare(`SELECT execution_id AS executionId FROM execution_receipts
        WHERE adopted_at IS NOT NULL AND spool_deleted_at IS NULL ORDER BY imported_at,execution_id`).all() as Array<{ executionId: string }>));
      for (const receipt of receiptsPendingAcknowledgement) {
        try {
          await receiptSpool.acknowledgeAdopted(store, receipt.executionId, Date.now(), modelWrites);
        } catch (error) {
          logger.warn({ event: 'gateway.receipt_spool.cleanup_failed', code: error instanceof ReceiptSpoolError ? error.code : 'io_failure' },
            'Adopted Execution Receipt remains pending Spool cleanup');
        }
      }
    }
    await persistentAlerts.start(signal, Boolean(backupIntent || restoreState));
    await workspaceUsage.start(signal, Boolean(backupIntent || restoreState));
    await walMaintenance.start(signal, Boolean(backupIntent || restoreState));
    await eventRetention.start(signal, Boolean(backupIntent || restoreState));
    await adminSocket.start(signal);
    await access.start(signal);
    throwIfStartupInterrupted(signal);
    instanceLock.assertHeld();
    readiness.markReady();
    storageRetryTimer = setInterval(() => {
      if (storageRetryPass) return;
      storageRetryPass = Promise.resolve().then(async () => {
        if (store?.getSystemMode() !== 'ready') return;
        const results = await agentLoop.retryCapacityBlockedRuns();
        for (const result of results) logger.info({ event: 'gateway.run.storage_capacity_retried', runId: result.runId, status: result.status },
          'Retried a Run after storage capacity became available');
        // An owned Run whose Loop disappeared still blocks its Bot queue; recover it here
        // instead of waiting for the next process start.
        const swept = await agentLoop.sweepOwnedRuns();
        for (const result of swept) logger.warn({ event: 'gateway.run.owned_swept', runId: result.runId, status: result.status },
          'Recovered an owned Run whose Agent Loop was no longer running');
        await agentLoop.dispatchQueuedRuns();
      })
        .catch((error: unknown) => logger.error({ event: 'gateway.storage_capacity.retry_failed', err: error },
          'Storage capacity retry pass failed'))
        .finally(() => { storageRetryPass = undefined; });
    }, 30_000);
    storageRetryTimer.unref();
    if (config.tools.mode === 'sandboxed_read' || config.tools.mode === 'sandboxed_mutation') {
      nativeInventoryTimer = setInterval(() => {
        if (nativeInventoryScan || !nativeInventoryHealthy) return;
        nativeInventoryScan = (async () => {
          const inventory = await observeNativeResources(store!);
          if (inventory.status === 'observed' && inventory.findingsCount === 0) return;
          nativeInventoryHealthy = false;
          scheduler.pause();
          logger.error({ event: 'gateway.native_resource_inventory.unsafe', inventory },
            'Native resource inventory is unavailable or contains unregistered resources; pausing Gateway');
          await modelWrites!.submitCommand('system.mode.transition', { mode: 'paused' }, { priority: 'critical' });
        })().catch((error: unknown) => {
          nativeInventoryHealthy = false;
          readiness?.markFailed();
          scheduler.pause();
          logger.error({ event: 'gateway.native_resource_inventory.pause_failed', err: error }, 'Gateway resource safety gate failed');
          void access?.close();
        }).finally(() => { nativeInventoryScan = undefined; });
      }, 30_000);
      nativeInventoryTimer.unref();
    }
    const localMemory = new LocalMemoryPipeline(store, modelWrites, context.get('modelRouting')!, context.get('modelAdapters')!,
      logger, Object.values(config.providers).some(provider => provider.api_mode !== 'mock') ? Number(process.env.MODEL_MAX_RESERVATION_MICROS) : 0);
    if (systemMode === 'ready') localMemory.start();
    if (systemMode === 'ready') scheduler.start(signal);
    else scheduler.pause();
    logger.info(
      { event: 'gateway.ready', address: access.address, databasePath: store.databasePath },
      'Gateway is ready',
    );
    if (!backupIntent && !restoreState) void agentLoop.dispatchQueuedRuns().catch((error: unknown) => {
      logger.error({ event: 'gateway.queued_run_recovery_failed', err: error }, 'Queued Run recovery failed');
    });

    let stopPromise: Promise<void> | undefined;
    return {
      config,
      logger,
      runtime: runtime!,
      agentLoop,
      adminSocketPath: adminSocket.socketPath,
      get address() {
        return access?.address;
      },
      readiness,
      stop() {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          if (storageRetryTimer) clearInterval(storageRetryTimer);
          storageRetryTimer = undefined;
          if (nativeInventoryTimer) clearInterval(nativeInventoryTimer);
          nativeInventoryTimer = undefined;
          await nativeInventoryScan;
          readiness?.markStopping();
          logger.info({ event: 'gateway.stopping' }, 'Stopping QorkBot Gateway');
          const errors: unknown[] = [];
          try {
            await access?.close();
          } catch (error) {
            errors.push(error);
          }
          try {
            await localMemory.stop();
            await scheduler.stop();
          } catch (error) {
            errors.push(error);
          }
          try {
            await persistentAlerts?.stop();
          } catch (error) {
            errors.push(error);
          }
          try {
            await workspaceUsage?.stop();
          } catch (error) {
            errors.push(error);
          }
          try {
            await walMaintenance?.stop();
          } catch (error) {
            errors.push(error);
          }
          try {
            await eventRetention?.stop();
          } catch (error) {
            errors.push(error);
          }
          try {
            await agentLoop.shutdown();
          } catch (error) {
            errors.push(error);
          }
          try {
            await storageRetryPass;
          } catch (error) {
            errors.push(error);
          }
          try {
            await workerPool.close();
          } catch (error) {
            errors.push(error);
          }
          try {
            await adminSocket?.close();
          } catch (error) {
            errors.push(error);
          }
          try {
            await instanceLock?.release();
            logger.info({ event: 'gateway.instance_lock.released', instanceId: instanceLock?.instanceId }, 'Gateway Data Directory ownership released');
          } catch (error) {
            errors.push(error);
          }
          try {
            await context.stop();
          } catch (error) {
            errors.push(error);
          }
          try {
            store?.close();
            logger.info({ event: 'gateway.store.closed', databasePath: store?.databasePath }, 'Gateway Store closed');
          } catch (error) {
            errors.push(error);
          }
          if (errors.length > 0) {
            readiness?.markFailed();
            const error = new AggregateError(errors, 'One or more Gateway shutdown steps failed.');
            logger.error({ event: 'gateway.shutdown.failed', err: error }, 'Gateway shutdown did not complete cleanly');
            throw error;
          }
          readiness?.markStopped();
          logger.info({ event: 'gateway.stopped' }, 'QorkBot Gateway stopped');
        })();
        return stopPromise;
      },
    };
  } catch (error) {
    const interrupted = signal.aborted;
    const startupError = interrupted ? new GatewayStartupInterruptedError(signal.reason ?? error) : error;
    readiness ??= context.get('readiness');
    if (interrupted) readiness?.markStopped();
    else readiness?.markFailed();
    try {
      await access?.close();
    } catch (closeError) {
      logger.error({ event: 'gateway.startup.access_close_failed', err: closeError }, 'Failed to close HTTP access');
    }
    try {
      await adminSocket?.close();
    } catch (closeError) {
      logger.error({ event: 'gateway.startup.admin_socket_close_failed', err: closeError }, 'Failed to close Admin Socket');
    }
    try {
      await persistentAlerts?.stop();
    } catch (stopError) {
      logger.error({ event: 'gateway.startup.alert_monitor_stop_failed', err: stopError }, 'Failed to stop the Alert monitor after startup failure');
    }
    try {
      await workspaceUsage?.stop();
    } catch (stopError) {
      logger.error({ event: 'gateway.startup.workspace_usage_stop_failed', err: stopError }, 'Failed to stop workspace usage accounting after startup failure');
    }
    try {
      await walMaintenance?.stop();
    } catch (stopError) {
      logger.error({ event: 'gateway.startup.wal_maintenance_stop_failed', err: stopError }, 'Failed to stop WAL maintenance after startup failure');
    }
    try {
      await eventRetention?.stop();
    } catch (stopError) {
      logger.error({ event: 'gateway.startup.event_retention_stop_failed', err: stopError }, 'Failed to stop event retention after startup failure');
    }
    try {
      await instanceLock?.release();
    } catch (releaseError) {
      logger.error({ event: 'gateway.startup.instance_lock_release_failed', err: releaseError }, 'Failed to release Gateway instance ownership after startup failure');
    }
    try {
      await context.stop();
    } catch (stopError) {
      logger.error({ event: 'gateway.startup.context_stop_failed', err: stopError }, 'Failed to stop Gateway context');
    }
    try {
      store?.close();
    } catch (closeError) {
      logger.error({ event: 'gateway.startup.store_close_failed', err: closeError }, 'Failed to close Gateway store');
    }
    if (interrupted) {
      logger.warn(
        { event: 'gateway.startup.interrupted', err: startupError },
        'Gateway startup was interrupted before readiness',
      );
    } else {
      logger.error({ event: 'gateway.startup.failed', err: startupError }, 'Gateway startup failed');
    }
    throw startupError;
  }
}

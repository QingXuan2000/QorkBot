import type { Logger } from 'pino';
import { registerLocalMemoryCommands } from '../runtime/local-memory-storage.js';
import { isSafeWorkspaceRoot } from '../execution/path-policy.js';
import type { GatewayConfig } from '../../config.js';
import type { GatewayStore } from './sqlite-store.js';
import { StorageWriteCommandProcessor } from './storage-write-processor.js';
import { StorageWriteCommandQueue } from './storage-write-command-queue.js';
import { BotRuntime } from '../runtime/bot-runtime.js';
import { registerRuntimeStorageCommands } from '../runtime/storage-commands.js';
import { authorizeToolForExecutionInTransaction } from '../runtime/agent-loop-storage.js';
import { assertBotHasNoUnresolvedExecutions, assertRunExecutionSettlementSafe } from '../execution/settlement-safety.js';
import { registerExecutionStorageCommands } from '../execution/storage-commands.js';
import { registerAdminStorageCommands } from '../api/admin-storage-commands.js';
import { registerAdminDispositionStorageCommands } from '../api/admin-disposition-storage-commands.js';
import { registerApprovalStorageCommands } from '../api/approval-storage-commands.js';
import { registerWebSearchStorageCommands } from '../plugins/web-search-storage-commands.js';
import { ModelRoutingCatalog, registerModelRoutingStorageCommands } from '../model/routing-catalog.js';
import { ModelPricingCatalog } from '../model/pricing-catalog.js';
import { ProviderStateStore } from '../model/provider-state-store.js';
import { registerModelCatalogStorageCommands, registerModelProviderStorageCommands } from '../model/catalog-storage-commands.js';
import { registerModelInvocationStorageCommands } from '../model/model-invocation-storage.js';
import { BudgetReconciliationService, configuredMonthlyModelLimit } from '../ops/budget-reconciliation.js';
import { registerAlertStorageCommands } from '../ops/alerts.js';
import { registerRunStorageCapacityCommands, RunStorageCapacityService, defaultRunStorageReservationBytes } from '../ops/run-storage-capacity.js';
import { registerWorkspaceUsageStorageCommands } from '../ops/workspace-usage.js';
import { EventRetentionService } from '../ops/event-retention.js';
import { RecoveryGate } from '../recovery/recovery-gate.js';
import { registerSystemStorageCommands } from './system-storage-commands.js';
import { isStorageAdmissionAvailable, observeDataFilesystem, observeWorkspaceFilesystem } from '../ops/storage-policy.js';

export interface StorageWriterCommandRegistryOptions {
  store: GatewayStore;
  config: GatewayConfig;
  logger: Logger;
  processor: StorageWriteCommandProcessor;
  writes?: StorageWriteCommandQueue;
}

/** Registers the same allow-listed domain commands in Gateway validation and the independent Writer. */
export function registerStorageWriterCommands(options: StorageWriterCommandRegistryOptions): void {
  const { store, config, logger, processor } = options;
  const writes = options.writes ?? new StorageWriteCommandQueue(processor);
  const minFreeDiskBytes = config.workspace?.global.min_free_disk_bytes ?? 5_368_709_120;
  const runStorageCapacity = new RunStorageCapacityService(
    store,
    config.dataDir,
    minFreeDiskBytes,
    writes,
    config.storage?.control_plane.run_reservation_bytes ?? defaultRunStorageReservationBytes,
  );
  const systemAvailable = (workspacePath?: string) => store.getSystemMode() === 'ready'
    && isStorageAdmissionAvailable(observeDataFilesystem(config.dataDir, minFreeDiskBytes))
    && (!workspacePath || isSafeWorkspaceRoot(workspacePath, config.dataDir))
    && (!workspacePath || isStorageAdmissionAvailable(observeWorkspaceFilesystem(workspacePath, minFreeDiskBytes)));
  const runtime = new BotRuntime(store, {
    authorizeAdministrator: (principalId) => {
      if (principalId !== 'local-admin') throw new Error('Administrator authorization is not configured for this Principal.');
    },
    isSystemAvailable: systemAvailable,
    tryReserveStorage: (database, runId) => runStorageCapacity.tryReserve(database, runId),
    assertSettlementSafe: assertRunExecutionSettlementSafe,
    assertNoUnresolvedRecovery: assertBotHasNoUnresolvedExecutions,
    audit: (database, principalId, action, decision, payload, botId) => {
      database.prepare('INSERT INTO audit_log(principal_id,bot_id,action,decision,payload,created_at) VALUES (?,?,?,?,?,?)')
        .run(principalId, botId ?? null, action, decision, JSON.stringify(payload), Date.now());
    },
  });

  const routing = new ModelRoutingCatalog(store, Date.now, Math.random, (database, action, payload) => {
    database.prepare('INSERT INTO audit_log(principal_id,action,decision,payload,created_at) VALUES (?,?,?,?,?)')
      .run('local-admin', action, 'allow', JSON.stringify(payload), Date.now());
  }, writes);
  const pricing = new ModelPricingCatalog(store, Date.now, (database, action, payload) => {
    database.prepare('INSERT INTO audit_log(principal_id,action,decision,payload,created_at) VALUES (?,?,?,?,?)')
      .run('local-admin', action, 'allow', JSON.stringify(payload), Date.now());
  });
  const monthlyLimit = configuredMonthlyModelLimit();
  const budget = new BudgetReconciliationService(store, monthlyLimit);
  const stateKey = process.env.MODEL_STATE_ENCRYPTION_KEY;
  const providerStates = stateKey?.trim() ? new ProviderStateStore(store, stateKey) : undefined;

  registerSystemStorageCommands(processor);
  registerLocalMemoryCommands(processor);
  registerAdminStorageCommands(processor);
  registerAdminDispositionStorageCommands(processor);
  registerApprovalStorageCommands(processor, config);
  registerWebSearchStorageCommands(processor);
  registerRuntimeStorageCommands(processor, runtime);
  registerExecutionStorageCommands(processor, authorizeToolForExecutionInTransaction);
  registerAlertStorageCommands(processor);
  registerRunStorageCapacityCommands(processor);
  registerWorkspaceUsageStorageCommands(processor);
  registerModelRoutingStorageCommands(processor);
  registerModelProviderStorageCommands(processor, routing);
  registerModelCatalogStorageCommands(processor, routing, pricing, budget);
  registerModelInvocationStorageCommands(processor, () => providerStates,
    (database, input, now) => runtime.settleRunInTransaction(database, input, now), monthlyLimit ?? Number.MAX_SAFE_INTEGER);

  const retention = config.retention;
  const retentionDays = Number((retention?.streaming_events ?? '7d').slice(0, -1));
  const settledJobRunDays = Number((retention?.settled_job_runs ?? '30d').slice(0, -1));
  const toolOutputDays = Number((retention?.unreferenced_tool_output ?? '30d').slice(0, -1));
  const operationLedgerDays = Number((retention?.operation_ledger ?? '7d').slice(0, -1));
  new EventRetentionService(store, logger, retentionDays * 86_400_000, 60_000, Date.now,
    retention?.enabled ?? true, settledJobRunDays * 86_400_000, toolOutputDays * 86_400_000, writes, processor, true,
    operationLedgerDays * 86_400_000);
  new RecoveryGate(store, Date.now, writes, processor);
}

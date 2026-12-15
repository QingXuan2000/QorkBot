import { fileURLToPath } from 'node:url';
import type { Plugin } from 'cordis';
import type { GatewayContext } from '../kernel/context.js';
import { GatewayStore } from '../modules/store/sqlite-store.js';
import { gatewayMigrations } from '../modules/store/migrations/index.js';
import { StorageWriteCommandProcessor } from '../modules/store/storage-write-processor.js';
import { StorageWriterProcessSupervisor } from '../modules/store/storage-writer-process-client.js';
import { registerStorageWriterCommands } from '../modules/store/storage-writer-command-registry.js';

export const storePlugin: Plugin.Function<GatewayContext> = (ctx) => {
  ctx.scope.ensure(async () => {
    const logger = ctx.gatewayLogger;
    const readiness = ctx.readiness;
    let store: GatewayStore | undefined;
    let processor: StorageWriteCommandProcessor | undefined;
    const writerEntry = fileURLToPath(new URL(import.meta.url.endsWith('.ts')
      ? '../modules/store/storage-writer-host.ts'
      : '../modules/store/storage-writer-host.js', import.meta.url));
    const writer = new StorageWriterProcessSupervisor({
      entry: writerEntry,
      ...(import.meta.url.endsWith('.ts') ? { execArgv: ['--import', 'tsx'] } : {}),
      startupData: { config: ctx.gatewayConfig },
      expectedSchemaVersion: Math.max(...gatewayMigrations.map((migration) => migration.version)),
      maxConcurrentWrites: 4,
      validateFrame: (frame) => {
        if (!processor) throw new Error('Storage Writer command validation is not ready.');
        return processor.validateFrame(frame);
      },
      onCommitted: () => store?.notifyExternalCommit(),
      onAvailabilityChange: (available) => {
        readiness.setStorageWriterAvailable(available);
        if (!available) logger.warn({ event: 'gateway.storage_writer.recovering' }, 'Storage Writer failed; readiness is temporarily closed');
        else logger.info({ event: 'gateway.storage_writer.recovered' }, 'Storage Writer is available again');
      },
      onFatal: (error) => {
        logger.error({ event: 'gateway.storage_writer.recovery_failed', operationId: error.operationId, err: error },
          'Storage Writer recovery failed; Gateway readiness is closed');
        readiness.markFailed();
      },
    });

    try {
      await writer.start();
      store = await GatewayStore.openReadOnly(ctx.gatewayConfig.dataDir);
      store.setWalCheckpointHandler((mode) => writer.checkpointWal(mode));
      store.setBackupHandler((destination) => writer.backupTo(destination));
      store.onUnhealthy((error) => {
        logger.error({ event: 'gateway.store.unhealthy', err: error }, 'Gateway Store is unhealthy; readiness is closed');
        readiness.markFailed();
      });
      processor = new StorageWriteCommandProcessor(store);
      registerStorageWriterCommands({ store, config: ctx.gatewayConfig, logger: ctx.gatewayLogger, processor, writes: writer.queue });
      ctx.set('store', store);
      ctx.set('storageWriteProcessor', processor);
      ctx.set('modelWrites', writer.queue);
      ctx.on('dispose', async () => {
        try { await writer.close(); }
        finally {
          store?.close();
        }
      });
      logger.info(
        { event: 'gateway.store.opened', databasePath: store.databasePath, schemaVersion: store.getDiagnostics().schemaVersion,
          writerState: writer.state },
        'Gateway read-only Store and independent Writer are ready',
      );
    } catch (error) {
      try { await writer.close(); } catch { /* Preserve startup failure; the Writer client has already closed admissions. */ }
      store?.close();
      throw error;
    }
  });
};
storePlugin.inject = ['gatewayConfig', 'startupSignal', 'gatewayLogger', 'readiness'];

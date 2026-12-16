import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { Plugin } from 'cordis';
import type { GatewayContext } from '../kernel/context.js';
import { WorkerPool } from '../worker/pool.js';

export const workerPoolPlugin: Plugin.Function<GatewayContext> = (ctx) => {
  const gatewayLogger = ctx.gatewayLogger;
  const entryExtension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  const entryPath = fileURLToPath(new URL(`../worker/index.${entryExtension}`, import.meta.url));
  const engineBinaryPath = process.env.QORKBOT_ENGINE_BINARY_PATH;
  const pool = new WorkerPool({
    entryPath,
    receiptSpoolDirectory: join(ctx.gatewayConfig.dataDir, 'execution', 'receipts'),
    ...(engineBinaryPath?.startsWith('/') ? { engineBinaryPath } : {}),
    maxWorkers: 4,
    maxQueuedAcquires: 64,
    idleTimeoutMs: 60_000,
    onWorkerLost(workerIdentity, error) {
      gatewayLogger.error({ event: 'gateway.worker.lost', workerIdentity, err: error }, 'Worker process was retired after an uncertain request');
    },
  });
  ctx.set('workerPool', pool);
  ctx.on('dispose', () => {
    void pool.close().catch((error: unknown) => gatewayLogger.error(
      { event: 'gateway.worker_pool.close_failed', err: error }, 'Worker pool could not close cleanly',
    ));
  });
  ctx.gatewayLogger.info({ event: 'gateway.plugin.loaded', plugin: 'worker-pool', maxWorkers: 4, maxQueuedAcquires: 64 }, 'Worker pool is ready');
};
workerPoolPlugin.inject = ['gatewayLogger', 'gatewayConfig'];

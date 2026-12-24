import { startGateway } from './kernel/gateway.js';
import { loadRepoEnvFile } from './load-env.js';

// Provider credentials are resolved from process.env (see config.ts `key_env`
// and model-adapter.ts `env:` refs). Load the repo-level .env, which is
// gitignored, so local runs pick up MAGPIE_API_KEY and friends. The file is
// optional; a missing or unreadable .env leaves the ambient environment alone.
try {
  loadRepoEnvFile();
} catch {
  // No .env present - rely on the environment the process was started with.
}

const startupController = new AbortController();
let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
let stopping: Promise<void> | undefined;

const shutdown = (signal: NodeJS.Signals) => {
  process.exitCode = signal === 'SIGINT' ? 130 : 143;
  if (!gateway) {
    startupController.abort(new Error(`Startup interrupted by ${signal}.`));
    return;
  }
  if (stopping) return;

  gateway.logger.info({ event: 'gateway.signal.received', signal }, 'Shutdown requested');
  stopping = gateway.stop().catch((error: unknown) => {
    gateway?.logger.error({ event: 'gateway.shutdown.failed', err: error }, 'Gateway shutdown failed');
    process.exitCode = 1;
  });
};

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

try {
  gateway = await startGateway({
    signal: startupController.signal,
    onRestart: process.env.QORKBOT_SUPERVISED_RESTART === '1' ? () => {
      if (!gateway || stopping) return;
      process.exitCode = 75;
      gateway.logger.info({ event: 'gateway.restart.requested' }, 'Restart requested');
      stopping = gateway.stop().catch((error: unknown) => {
        gateway?.logger.error({ event: 'gateway.shutdown.failed', err: error }, 'Gateway shutdown failed');
        process.exitCode = 1;
      });
    } : undefined,
  });
} catch {
  if (!startupController.signal.aborted) process.exitCode = 1;
}

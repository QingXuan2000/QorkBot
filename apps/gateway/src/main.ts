import { startGateway } from './kernel/gateway.js';

// Provider credentials are resolved from process.env (see config.ts `key_env`
// and model-adapter.ts `env:` refs). Load the repo-level .env, which is
// gitignored, so local runs pick up A6_API_API_KEY and friends. The file is
// optional; a missing or unreadable .env leaves the ambient environment alone.
try {
  process.loadEnvFile(new URL('../../../.env', import.meta.url));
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
  gateway = await startGateway({ signal: startupController.signal });
} catch {
  if (!startupController.signal.aborted) process.exitCode = 1;
}

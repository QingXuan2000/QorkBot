import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GatewayConfigurationError, loadConfig, type GatewayConfig } from '../src/config.js';
import { GatewayStartupInterruptedError, startGateway } from '../src/kernel/gateway.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { TestModelRoutingCatalog as ModelRoutingCatalog } from './helpers/model-routing.js';
import { TestBotRuntime as BotRuntime } from './helpers/bot-runtime.js';
import { ModelInvocationService } from '../src/modules/model/model-invocation.js';
import { ModelAdapterRegistry } from '../src/modules/model/service.js';
import { scriptedAdapter, fixtureUsage } from './helpers/model-adapter.js';
import { StorageWriteCommandProcessor } from '../src/modules/store/storage-write-processor.js';
import { StorageWriteCommandQueue } from '../src/modules/store/storage-write-command-queue.js';
import { registerModelInvocationStorageCommands } from '../src/modules/model/model-invocation-storage.js';

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-gateway-acceptance-'));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

function config(port = 4317): GatewayConfig {
  return {
    server: { host: '127.0.0.1', port },
    dataDir,
    logLevel: 'silent',
    default_provider:'mock', providers:{mock:{api_mode:'mock',models:{default:{}},default_model:'default',models_discovered:false,priority:100}},
    tools: { mode: 'mock' },
  };
}

async function findAvailablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  const port = address.port;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  return port;
}

describe('Gateway A1 acceptance', () => {
  it.skipIf(process.platform !== 'linux')('restarts the live Storage Writer and reopens readiness after an unexpected exit', async () => {
    const port = await findAvailablePort();
    const testConfigPath = join(dataDir, 'writer-failure-config.yaml');
    await writeFile(testConfigPath, 'default_provider: mock\nproviders:\n  mock:\n    api_mode: mock\n    models:\n      default: {}\n    default_model: default\n', 'utf8');
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, QORKBOT_CONFIG: testConfigPath, QORKBOT_HOST: '127.0.0.1', QORKBOT_PORT: String(port),
        QORKBOT_DATA_DIR: dataDir, QORKBOT_LOG_LEVEL: 'silent' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const readyDeadline = Date.now() + 20_000;
      let ready = false;
      while (Date.now() < readyDeadline && child.exitCode === null) {
        try {
          const response = await fetch(`${baseUrl}/health/ready`, { signal: AbortSignal.timeout(250) });
          if (response.status === 200) { ready = true; break; }
        } catch { /* Wait for the process and its Writer to start. */ }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(ready, `Gateway child did not become ready. Output: ${output}`).toBe(true);
      if (!child.pid) throw new Error('Gateway child did not expose a process ID.');

      // The production Gateway owns exactly one direct Storage Writer child on Linux.
      const writerDeadline = Date.now() + 2_000;
      let writerPid: number | undefined;
      let visibleChildren: Array<{ pid: number; command: string }> = [];
      while (Date.now() < writerDeadline) {
        const children = (await readFile(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8'))
          .trim().split(/\s+/).filter(Boolean).map(Number);
        visibleChildren = await Promise.all(children.map(async (pid) => ({
          pid, command: (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).replaceAll('\0', ' '),
        })));
        writerPid = visibleChildren.find((item) => item.command.includes('storage-writer-host'))?.pid;
        if (writerPid) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(writerPid, `The live Gateway Storage Writer child was not visible: ${JSON.stringify(visibleChildren)}`).toBeDefined();
      process.kill(writerPid!, 'SIGKILL');

      const recoveryDeadline = Date.now() + 15_000;
      let observedUnavailable = false;
      let readinessStatus: number | undefined;
      let replacementWriterPid: number | undefined;
      let readinessBody: Record<string, unknown> | undefined;
      while (Date.now() < recoveryDeadline && child.exitCode === null) {
        try {
          const response = await fetch(`${baseUrl}/health/ready`, { signal: AbortSignal.timeout(250) });
          readinessStatus = response.status;
          if (response.status === 503) observedUnavailable = true;
          if (response.status === 200) {
            readinessBody = await response.json() as Record<string, unknown>;
            const children = (await readFile(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8'))
              .trim().split(/\s+/).filter(Boolean).map(Number);
            const childCommands = await Promise.all(children.map(async (pid) => ({
              pid, command: (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).replaceAll('\0', ' '),
            })));
            replacementWriterPid = childCommands.find((item) => item.command.includes('storage-writer-host'))?.pid;
            if (replacementWriterPid && replacementWriterPid !== writerPid) break;
          }
        } catch { /* Wait for the replacement Writer handshake and readiness. */ }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(observedUnavailable, 'Readiness never reflected the Writer recovery window.').toBe(true);
      expect(readinessStatus, `Gateway did not recover readiness (exitCode=${child.exitCode}, signal=${child.signalCode}, oldWriterPid=${writerPid}). Output: ${output}`).toBe(200);
      expect(replacementWriterPid).toBeDefined();
      expect(replacementWriterPid).not.toBe(writerPid);
      expect(readinessBody?.storageWriter).toBe('available');
      expect((await fetch(`${baseUrl}/health/live`)).status).toBe(200);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const timeout = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5_000);
          child.once('exit', () => { clearTimeout(timeout); resolve(); });
        });
      }
    }
  }, 30_000);

  it('applies the configured global free-space reserve to readiness', async () => {
    const port = await findAvailablePort();
    const gateway = await startGateway({
      config: {
        ...config(port),
        workspace: {
          protection: {
            mode: 'best_effort', soft_limit_bytes: 5_368_709_120, stop_threshold_bytes: 8_589_934_592,
            max_files: 200_000, max_single_file_bytes: 134_217_728, scan_interval: '60s',
          },
          global: { min_free_disk_bytes: Number.MAX_SAFE_INTEGER },
        },
      },
      logger: pino({ level: 'silent' }),
    });
    try {
      expect(gateway.readiness.snapshot()).toMatchObject({ ready: false, storage: { status: 'warning' } });
      const response = await fetch(`http://127.0.0.1:${port}/health/ready`);
      expect(response.status).toBe(503);
    } finally {
      await gateway.stop();
    }
  });

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(fileURLToPath(new URL('../native/bin/qorkbot-engine', import.meta.url)))
    || !existsSync(fileURLToPath(new URL('../dist/worker/index.js', import.meta.url))))(
    'adopts a real Supervisor Receipt after Gateway, Worker, and Supervisor are SIGKILLed together', async () => {
      const clientKey = 'simultaneous-crash-client-key-material-123';
      const workspacePath = join(dataDir, 'workspaces', 'simultaneous-crash-bot');
      await mkdir(workspacePath, { recursive: true });
      const fixtureBytes = Buffer.alloc(2 * 1024, 0x61);
      for (let index = 0; index < 4096; index++) {
        const bytes = Buffer.from(fixtureBytes);
        if (index === 4095) Buffer.from('UNIQUE_CRASH_MARKER').copy(bytes, 0);
        await writeFile(join(workspacePath, `fixture-${String(index).padStart(4, '0')}.txt`), bytes, { mode: 0o400 });
      }

      const providerPort = await findAvailablePort();
      let providerRequests = 0;
      const provider = createHttpServer((_request, response) => {
        providerRequests++;
        if (providerRequests > 1) {
          response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
          const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
          response.write(frame({ choices: [{ index: 0, delta: { role: 'assistant', content: '搜索完成。' } }] }));
          response.write(frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 6, completion_tokens: 3 } }));
          response.end('data: [DONE]\n\n');
          return;
        }
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
        response.write(frame({ choices: [{ index: 0, delta: { tool_calls: [{
          index: 0, id: 'simultaneous-crash-grep', type: 'function',
          function: { name: 'grep', arguments: '{"pattern":"UNIQUE_CRASH_MARKER"}' },
        }] } }] }));
        response.write(frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 4, completion_tokens: 2 } }));
        response.end('data: [DONE]\n\n');
      });
      await new Promise<void>((resolve, reject) => {
        provider.once('error', reject);
        provider.listen(providerPort, '127.0.0.1', resolve);
      });

      const seedStore = await GatewayStore.open(dataDir);
      new ModelRoutingCatalog(seedStore).ensureBootstrap('mock', 'default');
      const now = Date.now();
      seedStore.transaction((db) => {
        db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('crash-admin','user','Admin','{}','active',?)").run(now);
        db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('crash-client','user','Client',?,'active',?)")
          .run(JSON.stringify({ roles: ['client'], botIds: ['simultaneous-crash-bot'] }), now);
      });
      const seedRuntime = new BotRuntime(seedStore, {
        authorizeAdministrator: (id) => { if (id !== 'crash-admin') throw new Error('not admin'); },
      });
      seedRuntime.createBot('crash-admin', {
        id: 'simultaneous-crash-bot', name: 'Simultaneous Crash Bot', workspacePath, model: 'default',
        permissionProfile: { tools: { grep: true } },
      });
      seedStore.transaction((db) => db.prepare("INSERT INTO api_keys(id,principal_id,key_hash,status) VALUES ('crash-client-key','crash-client',?,'active')")
        .run(createHash('sha256').update(clientKey).digest('hex')));
      seedStore.close();

      const port = await findAvailablePort();
      const testConfigPath = join(dataDir, 'simultaneous-crash-config.yaml');
      const durableReceiptMarker = join(dataDir, 'supervisor-receipt-durable.json');
      await writeFile(testConfigPath, [
        'default_provider: fixture',
        'providers:',
        '  fixture:',
        `    api: http://127.0.0.1:${providerPort}/v1`,
        '    key_env: QORKBOT_CRASH_FIXTURE_KEY',
        '    api_mode: chat_completions',
        '    models:',
        '      fixture-model: {}',
        '    default_model: fixture-model',
        '    models_discovered: false',
        'tools:',
        '  mode: sandboxed_read',
        '',
      ].join('\n'), 'utf8');
      const startGatewayChild = () => spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
        cwd: process.cwd(), detached: true,
        env: {
          ...process.env, QORKBOT_CONFIG: testConfigPath, QORKBOT_HOST: '127.0.0.1', QORKBOT_PORT: String(port),
          QORKBOT_DATA_DIR: dataDir, QORKBOT_LOG_LEVEL: 'silent', QORKBOT_CRASH_FIXTURE_KEY: 'test-only-secret',
          MODEL_MAX_RESERVATION_MICROS: '1000000', NODE_ENV: 'test',
          QORKBOT_TEST_RECEIPT_DURABLE_MARKER: durableReceiptMarker,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const waitReady = async (child: ReturnType<typeof startGatewayChild>, timeoutMs = 30_000) => {
        let output = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline && child.exitCode === null) {
          try {
            const response = await fetch(`http://127.0.0.1:${port}/health/ready`, { signal: AbortSignal.timeout(250) });
            if (response.status === 200) return output;
          } catch { /* Wait for the child process to finish startup. */ }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error(`Gateway child did not become ready. Output: ${output}`);
      };

      let gatewayChild: ReturnType<typeof startGatewayChild> | undefined;
      let observer: GatewayStore | undefined;
      let executionUnit: string | undefined;
      try {
        gatewayChild = startGatewayChild();
        await waitReady(gatewayChild);
        observer = await GatewayStore.open(dataDir);
        const admission = await fetch(`http://127.0.0.1:${port}/api/bots/simultaneous-crash-bot/messages`, {
          method: 'POST',
          headers: { authorization: `Bearer ${clientKey}`, 'content-type': 'application/json', 'idempotency-key': 'simultaneous-crash-input' },
          body: JSON.stringify({ message: 'Search the workspace for the marker.', expectedHistoryRevision: 1 }),
        });
        expect(admission.status).toBe(202);
        const { runId } = await admission.json() as { runId: string };
        const receiptDeadline = Date.now() + 30_000;
        while (!existsSync(durableReceiptMarker) && Date.now() < receiptDeadline && gatewayChild.exitCode === null) {
          if (providerRequests > 1) break;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        expect(existsSync(durableReceiptMarker), `Supervisor Receipt was not durably published; providerRequests=${providerRequests}`).toBe(true);
        const marker = JSON.parse(await readFile(durableReceiptMarker, 'utf8')) as { executionId: string };
        const executionId = marker.executionId;
        const execution = observer.read((db) => db.prepare(`SELECT t.status AS toolStatus,e.anchor_key AS resourceGroupKey,
          e.launch_status AS launchStatus,e.lifecycle_status AS lifecycleStatus,e.start_status AS startStatus,e.outcome
          FROM tool_calls t JOIN execution_instances e ON e.id=t.current_execution_id WHERE e.id=?`).get(executionId)) as Record<string, unknown> | undefined;
        expect(execution).toMatchObject({ launchStatus: 'closed', lifecycleStatus: 'stopped', outcome: 'succeeded' });
        executionUnit = `qorkbot-exec-${String(execution?.resourceGroupKey)}.service`;
        const gatewayPid = gatewayChild.pid;
        if (!gatewayPid) throw new Error('Gateway child did not expose a process ID.');
        const processGroupKilledAt = Date.now();
        process.kill(-gatewayPid, 'SIGKILL');
        const [exitCode, exitSignal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('SIGKILLed Gateway process group did not exit.')), 5_000);
          gatewayChild!.once('exit', (code, signal) => { clearTimeout(timeout); resolve([code, signal]); });
        });
        expect(exitCode).toBeNull();
        expect(exitSignal).toBe('SIGKILL');
        observer.close();
        observer = undefined;

        const unitDeadline = Date.now() + 20_000;
        let unitStatus: number | null = 0;
        while (Date.now() < unitDeadline) {
          const unit = spawnSync('/usr/bin/systemctl', ['--user', 'is-active', executionUnit], { encoding: 'utf8' });
          if (unit.error) throw unit.error;
          unitStatus = unit.status;
          if (unitStatus !== 0) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect([3, 4]).toContain(unitStatus);
        expect(Date.now() - processGroupKilledAt).toBeLessThan(15_000);

        gatewayChild = startGatewayChild();
        await waitReady(gatewayChild);
        observer = await GatewayStore.open(dataDir);
        const recoveryDeadline = Date.now() + 30_000;
        let recoveredRunStatus: string | undefined;
        while (Date.now() < recoveryDeadline) {
          recoveredRunStatus = observer.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status) as string | undefined;
          if (recoveredRunStatus === 'completed' || recoveredRunStatus === 'failed') break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(recoveredRunStatus).toBe('completed');
        expect(observer.read((db) => db.prepare('SELECT outcome,effect_status FROM execution_instances WHERE id=?').get(executionId)))
          .toMatchObject({ outcome: 'succeeded', effect_status: 'none' });
        expect(observer.read((db) => db.prepare('SELECT adopted_at,spool_deleted_at FROM execution_receipts WHERE execution_id=?').get(executionId)))
          .toMatchObject({ adopted_at: expect.any(Number), spool_deleted_at: expect.any(Number) });
        expect(existsSync(join(dataDir, 'execution', 'receipts', `${createHash('sha256').update(executionId).digest('hex')}.receipt`))).toBe(false);
        expect(observer.read((db) => db.prepare(`SELECT COUNT(*) AS count FROM execution_instances e JOIN tool_calls t
          ON t.id=e.tool_call_id WHERE t.run_id=?`).get(runId)?.count)).toBe(1);
        expect(observer.read((db) => db.prepare('SELECT COUNT(*) AS count FROM model_invocations WHERE run_id=?').get(runId)?.count)).toBe(2);
        expect(providerRequests).toBe(2);
        gatewayChild.kill('SIGTERM');
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('Recovered Gateway child did not stop.')), 5_000);
          gatewayChild!.once('exit', () => { clearTimeout(timeout); resolve(); });
        });
        gatewayChild = undefined;
      } finally {
        observer?.close();
        if (gatewayChild?.pid && gatewayChild.exitCode === null && gatewayChild.signalCode === null) {
          try { process.kill(-gatewayChild.pid, 'SIGKILL'); } catch { gatewayChild.kill('SIGKILL'); }
          await new Promise<void>((resolve) => gatewayChild!.once('exit', () => resolve()));
        }
        if (executionUnit) spawnSync('/usr/bin/systemctl', ['--user', 'stop', executionUnit], { encoding: 'utf8' });
        await new Promise<void>((resolve) => provider.close(() => resolve()));
      }
    }, 120_000,
  );

  it('keeps an unresolved native Execution in ManualReview during a real Gateway process restart', async () => {
    const seedStore = await GatewayStore.open(dataDir);
    new ModelRoutingCatalog(seedStore).ensureBootstrap('mock', 'default');
    const now = Date.now();
    seedStore.transaction((db) => {
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('recovery-admin','user','Admin','{}','active',?)").run(now);
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('recovery-client','user','Client','{}','active',?)").run(now);
    });
    const seedRuntime = new BotRuntime(seedStore, {
      authorizeAdministrator: (id) => { if (id !== 'recovery-admin') throw new Error('not admin'); },
    });
    const workspacePath = join(dataDir, 'workspaces', 'unresolved-execution-bot');
    await mkdir(workspacePath, { recursive: true });
    seedRuntime.createBot('recovery-admin', {
      id: 'unresolved-execution-bot', name: 'Unresolved Execution Bot', workspacePath, model: 'default',
      permissionProfile: { tools: ['mock.echo'] },
    });
    const admitted = seedRuntime.admitMessage({
      principalId: 'recovery-client', botId: 'unresolved-execution-bot', idempotencyKey: 'unresolved-execution-input',
      expectedHistoryRevision: 1, content: 'run the tool',
    });
    const claimed = seedRuntime.claimNext('unresolved-execution-bot')!;
    expect(claimed.runId).toBe(admitted.runId);
    const descriptor = { name: 'mock.echo', description: 'Echo', parameters: { type: 'object' } };
    const adapter = scriptedAdapter('unresolved-execution-seed', async function* () {
      yield { type: 'tool', id: 'durable-echo', name: 'mock.echo', arguments: { input: 'durable input' } };
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    const adapters = new ModelAdapterRegistry();
    adapters.register(adapter, 'mock');
    const storageProcessor = new StorageWriteCommandProcessor(seedStore);
    registerModelInvocationStorageCommands(storageProcessor);
    const modelWrites = new StorageWriteCommandQueue(storageProcessor);
    const invocation = new ModelInvocationService(seedStore, adapter, undefined, [descriptor], Date.now, 0, 60_000,
      new ModelRoutingCatalog(seedStore), adapters, undefined, undefined, modelWrites);
    await invocation.invoke(admitted.runId);
    const toolId = String(seedStore.read((db) => db.prepare('SELECT id FROM tool_calls WHERE run_id=?').get(admitted.runId)?.id));
    const invocationId = String(seedStore.read((db) => db.prepare('SELECT invocation_id FROM tool_calls WHERE id=?').get(toolId)?.invocation_id));
    const checkpoint = JSON.stringify({
      version: 1, runId: admitted.runId, invocationId, step: 1, phase: 'execute_tool',
      pendingToolCallId: toolId, updatedAt: Date.now(),
    });
    const requestId = 'restart-unknown-execution-request';
    const workerIdentity = 'restart-unknown-execution-worker';
    const resourceGroupKey = 'restart-unknown-execution-resource';
    const requestDigest = String(seedStore.read((db) => db.prepare('SELECT request_digest FROM tool_calls WHERE id=?').get(toolId)?.request_digest));
    const permissionDigest = 'b'.repeat(64);
    const sandboxProfileDigest = 'c'.repeat(64);
    const launchAuthorization = {
      version: 1, executionId: 'restart-unknown-execution', requestId, workerIdentity, requestDigest,
      permissionDigest, sandboxProfileDigest, latestStartAt: now + 30_000, executionDeadlineAt: now + 60_000,
      status: 'consumed', issuedAt: now - 2, consumedAt: now - 1,
    };
    seedStore.transaction((db) => {
      db.prepare("UPDATE tool_calls SET status='executing',idempotency_class='read_only' WHERE id=?").run(toolId);
      db.prepare('UPDATE runs SET checkpoint=? WHERE id=?').run(checkpoint, admitted.runId);
      db.prepare(`INSERT INTO execution_instances(id,bot_id,tool_call_id,request_id,purpose,attempt_ordinal,permission_profile_id,
        effective_profile,effective_profile_digest,anchor_identity,anchor_key,launch_status,launch_authorization,lifecycle_status,
        start_status,process_status,outcome,effect_status,content_trust,provenance,registered_at)
        SELECT 'restart-unknown-execution',t.bot_id,t.id,?,'tool_attempt',1,r.permission_profile_id,'{}',? ,? ,?,'consumed',?,'unknown',
          'unknown','unknown','unknown','unknown','unknown','[]',? FROM tool_calls t JOIN runs r ON r.id=t.run_id WHERE t.id=?`)
        .run(requestId, 'd'.repeat(64), JSON.stringify({ deploymentId: 'restart-fixture', executionId: 'restart-unknown-execution',
          backend: 'fixture', hostBootId: 'restart-boot', resourceGroupKey, workerIdentity }), resourceGroupKey,
        JSON.stringify(launchAuthorization), now, toolId);
      db.prepare("UPDATE tool_calls SET current_execution_id='restart-unknown-execution' WHERE id=?").run(toolId);
    });
    await modelWrites.close({ rejectQueuedStreaming: false });
    seedStore.close();

    const port = await findAvailablePort();
    const testConfigPath = join(dataDir, 'unresolved-execution-config.yaml');
    await writeFile(testConfigPath, 'default_provider: mock\nproviders:\n  mock:\n    api_mode: mock\n    models:\n      default: {}\n    default_model: default\n', 'utf8');
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, QORKBOT_CONFIG: testConfigPath, QORKBOT_HOST: '127.0.0.1', QORKBOT_PORT: String(port), QORKBOT_DATA_DIR: dataDir, QORKBOT_LOG_LEVEL: 'silent' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    let observer: GatewayStore | undefined;
    try {
      const baseUrl = `http://127.0.0.1:${port}`;
      const readinessDeadline = Date.now() + 20_000;
      let ready = false;
      while (Date.now() < readinessDeadline && child.exitCode === null) {
        try {
          const response = await fetch(`${baseUrl}/health/ready`, { signal: AbortSignal.timeout(250) });
          if (response.status === 200) { ready = true; break; }
        } catch { /* Wait for the child process to finish startup recovery. */ }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(ready, `Gateway child did not become ready. Output: ${output}`).toBe(true);
      observer = await GatewayStore.open(dataDir);
      expect(observer.read((db) => db.prepare('SELECT status FROM runs WHERE id=?').get(admitted.runId)?.status)).toBe('manual_review');
      expect(observer.read((db) => db.prepare('SELECT active_run_id FROM bots WHERE id=?').get('unresolved-execution-bot')?.active_run_id))
        .toBeNull();
      expect(observer.read((db) => db.prepare('SELECT status,reason_code,execution_id FROM recovery_reviews WHERE run_id=?').get(admitted.runId)))
        .toEqual({ status: 'open', reason_code: 'execution_outcome_unresolved', execution_id: 'restart-unknown-execution' });
      expect(observer.read((db) => db.prepare('SELECT count(*) AS count FROM tool_calls WHERE run_id=? AND status=\'executing\'').get(admitted.runId)?.count)).toBe(1);
      expect(observer.read((db) => db.prepare('SELECT count(*) AS count FROM model_invocations WHERE run_id=?').get(admitted.runId)?.count)).toBe(1);
      child.kill('SIGTERM');
      const [exitCode] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Recovery Gateway child did not stop. Output: ${output}`)), 4_000);
        child.once('exit', (code, signal) => { clearTimeout(timeout); resolve([code, signal]); });
      });
      expect(exitCode).toBe(143);

      const firstReviewId = String(observer.read((db) => db.prepare('SELECT id FROM recovery_reviews WHERE run_id=?').get(admitted.runId)?.id));
      observer.close();
      observer = undefined;
      const restartedChild = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
        cwd: process.cwd(),
        env: { ...process.env, QORKBOT_CONFIG: testConfigPath, QORKBOT_HOST: '127.0.0.1', QORKBOT_PORT: String(port),
          QORKBOT_DATA_DIR: dataDir, QORKBOT_LOG_LEVEL: 'silent' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let restartOutput = '';
      restartedChild.stdout.setEncoding('utf8').on('data', (chunk: string) => { restartOutput += chunk; });
      restartedChild.stderr.setEncoding('utf8').on('data', (chunk: string) => { restartOutput += chunk; });
      try {
        const restartDeadline = Date.now() + 20_000;
        let restartedReady = false;
        while (Date.now() < restartDeadline && restartedChild.exitCode === null) {
          try {
            const response = await fetch(`http://127.0.0.1:${port}/health/ready`, { signal: AbortSignal.timeout(250) });
            if (response.status === 200) { restartedReady = true; break; }
          } catch { /* Wait for the second process to finish startup recovery. */ }
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        expect(restartedReady, `Manual Review was not re-entered after restart. Output: ${restartOutput}`).toBe(true);
        const restartObserver = await GatewayStore.open(dataDir);
        try {
          expect(restartObserver.read((db) => db.prepare(`SELECT r.status,b.active_run_id AS activeRunId,t.status AS toolStatus,
              t.current_execution_id AS executionId,rr.id AS reviewId,rr.status AS reviewStatus,
              (SELECT COUNT(*) FROM model_invocations WHERE run_id=r.id) AS invocationCount
            FROM runs r JOIN bots b ON b.id=r.bot_id JOIN tool_calls t ON t.run_id=r.id
            JOIN recovery_reviews rr ON rr.run_id=r.id WHERE r.id=?`).get(admitted.runId)))
            .toEqual({ status: 'manual_review', activeRunId: null, toolStatus: 'executing',
              executionId: 'restart-unknown-execution', reviewId: firstReviewId, reviewStatus: 'open', invocationCount: 1 });
        } finally {
          restartObserver.close();
        }
        restartedChild.kill('SIGTERM');
        const [restartExitCode] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error(`Manual Review Gateway did not stop. Output: ${restartOutput}`)), 4_000);
          restartedChild.once('exit', (code, signal) => { clearTimeout(timeout); resolve([code, signal]); });
        });
        expect(restartExitCode).toBe(143);
      } finally {
        if (restartedChild.exitCode === null && restartedChild.signalCode === null) {
          restartedChild.kill('SIGKILL');
          await new Promise<void>((resolve) => restartedChild.once('exit', () => resolve()));
        }
      }
    } finally {
      observer?.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      }
    }
  }, 60_000);

  it('holds a single Gateway instance lock across data-directory path aliases and releases it on stop', async () => {
    const aliasDir = join(dataDir, 'data-alias');
    await symlink(dataDir, aliasDir, 'dir');
    const first = await startGateway({ config: config(await findAvailablePort()), logger: pino({ level: 'silent' }) });
    try {
      await expect(startGateway({
        config: { ...config(await findAvailablePort()), dataDir: aliasDir },
        logger: pino({ level: 'silent' }),
      })).rejects.toThrow(/Another Gateway process already owns this Data Directory/);
      expect((await fetch(`http://127.0.0.1:${first.address!.port}/health/ready`)).status).toBe(200);
    } finally {
      await first.stop();
    }
    const restarted = await startGateway({
      config: { ...config(await findAvailablePort()), dataDir: aliasDir },
      logger: pino({ level: 'silent' }),
    });
    await restarted.stop();

    await writeFile(join(dataDir, '.qorkbot-gateway.lock'), JSON.stringify({ pid: 2147483647, hostname: 'stale-host', acquiredAt: Date.now() }), 'utf8');
    const recovered = await startGateway({
      config: { ...config(await findAvailablePort()), dataDir: aliasDir },
      logger: pino({ level: 'silent' }),
    });
    await recovered.stop();
  }, 60_000);

  it('rejects the removed provider.mode configuration instead of applying a legacy compatibility path', async () => {
    const configPath = join(dataDir, 'invalid.yaml');
    await writeFile(configPath, 'provider:\n  mode: mock\n', 'utf8');

    await expect(loadConfig({ configPath, env: {} })).rejects.toBeInstanceOf(GatewayConfigurationError);
    await expect(loadConfig({ configPath, env: {} })).rejects.toThrow(/Invalid gateway configuration/);
  });

  it('reports an unavailable data directory instead of starting without a Store', async () => {
    const blockingFile = join(dataDir, 'not-a-directory');
    await writeFile(blockingFile, 'occupied', 'utf8');

    await expect(GatewayStore.open(blockingFile)).rejects.toThrow();
    await expect(startGateway({
      config: { ...config(), dataDir: blockingFile },
      logger: pino({ level: 'silent' }),
    })).rejects.toThrow();
  });

  it('turns startup cancellation into an observable interruption error', async () => {
    const controller = new AbortController();
    const starting = startGateway({ config: config(), logger: pino({ level: 'silent' }), signal: controller.signal });
    controller.abort(new Error('acceptance interruption'));

    await expect(starting).rejects.toBeInstanceOf(GatewayStartupInterruptedError);
  });

  it('recovers a persisted recovering Run, cancellation, snapshots, queued input, Ownership, and due Jobs after process restart', async () => {
    const seedStore = await GatewayStore.open(dataDir);
    new ModelRoutingCatalog(seedStore).ensureBootstrap('mock', 'default');
    const now = Date.now();
    seedStore.transaction((db) => {
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('admin','user','Admin','{}','active',?)").run(now);
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('client','user','Client','{}','active',?)").run(now);
    });
    const seedRuntime = new BotRuntime(seedStore, {
      authorizeAdministrator: (id) => { if (id !== 'admin') throw new Error('not admin'); },
    });
    const workspacePath = join(dataDir, 'workspaces', 'restart-bot');
    await mkdir(workspacePath, { recursive: true });
    await writeFile(join(workspacePath, 'HEARTBEAT.md'), 'Check the restart status.');
    seedRuntime.createBot('admin', { id: 'restart-bot', name: 'Restart bot', workspacePath, model: 'default', soul: 'Be useful.' });
    seedRuntime.admitMessage({ principalId: 'client', botId: 'restart-bot', idempotencyKey: 'restart-input', expectedHistoryRevision: 1, content: 'resume this run' });
    const committed = seedRuntime.claimNext('restart-bot')!;
    const invocationId = 'committed-before-process-restart';
    seedStore.transaction((db) => {
      db.prepare("INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,response,created_at,dispatched_at,settled_at) VALUES (?, ?, 1, 'mock', 'mock/default', 'completed', 'succeeded', 'reported', 'committed-digest', '{}', ?, ?, ?, ?)")
        .run(invocationId, committed.runId, JSON.stringify({ text: 'committed response survived restart', toolCalls: [] }), now, now, now);
      db.prepare("INSERT INTO messages(id,bot_id,run_id,model_invocation_id,message_ordinal,role,source,content,visibility,content_trust,instruction_authority,provenance,created_at) VALUES ('committed-assistant-message','restart-bot',?,?,2,'assistant','provider_response','committed response survived restart','staged','unknown','data','[]',?)")
        .run(committed.runId, invocationId, now);
      db.prepare("UPDATE runs SET status='recovering',model_call_count=1,checkpoint=? WHERE id=?")
        .run(JSON.stringify({ ...committed.checkpoint, phase: 'model_response_committed', invocationId, updatedAt: now }), committed.runId);
    });
    seedRuntime.admitMessage({ principalId: 'client', botId: 'restart-bot', idempotencyKey: 'queued-input', expectedHistoryRevision: 2, content: 'then resume the queued run' });
    const cancellationWorkspace = join(dataDir, 'workspaces', 'cancellation-recovery-bot');
    await mkdir(cancellationWorkspace, { recursive: true });
    seedRuntime.createBot('admin', { id: 'cancellation-recovery-bot', name: 'Cancellation recovery bot', workspacePath: cancellationWorkspace, model: 'default' });
    const cancellationRun = seedRuntime.admitMessage({ principalId: 'client', botId: 'cancellation-recovery-bot',
      idempotencyKey: 'restart-cancellation-input', expectedHistoryRevision: 1, content: 'cancel this safely' });
    seedRuntime.claimNext('cancellation-recovery-bot');
    seedRuntime.requestCancellation(cancellationRun.runId, 'process_restart_cancellation');
    const heartbeatRecoveryWorkspace = join(dataDir, 'workspaces', 'heartbeat-recovery-bot');
    await mkdir(heartbeatRecoveryWorkspace, { recursive: true });
    await writeFile(join(heartbeatRecoveryWorkspace, 'HEARTBEAT.md'), 'Verify restart recovery.');
    seedRuntime.createBot('admin', { id: 'heartbeat-recovery-bot', name: 'Heartbeat recovery bot', workspacePath: heartbeatRecoveryWorkspace, model: 'default' });
    seedRuntime.updateHeartbeat('admin', 'heartbeat-recovery-bot', 0, { enabled: true, intervalMs: 60_000 });
    const heartbeatNow = Date.now();
    seedStore.transaction((db) => db.prepare("UPDATE jobs SET next_run_at=? WHERE bot_id='heartbeat-recovery-bot' AND job_type='heartbeat'").run(heartbeatNow));
    const heartbeatJob = seedStore.read((db) => db.prepare("SELECT id,revision,next_run_at FROM jobs WHERE bot_id='heartbeat-recovery-bot' AND job_type='heartbeat'").get()) as { id: string; revision: number; next_run_at: number };
    const heartbeatAdmission = seedRuntime.admitScheduledOccurrence({
      jobId: heartbeatJob.id, jobRevision: heartbeatJob.revision, expectedNextRunAt: heartbeatJob.next_run_at,
      scheduledOccurrence: heartbeatJob.next_run_at, nextRunAt: heartbeatJob.next_run_at + 60_000,
      heartbeatInstruction: 'Verify restart recovery.', now: heartbeatNow,
    });
    expect(heartbeatAdmission.admitted).toBe(true);
    const heartbeatClaim = seedRuntime.claimNext('heartbeat-recovery-bot')!;
    const heartbeatInvocationId = 'heartbeat-response-before-restart';
    seedStore.transaction((db) => {
      db.prepare("INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,response,created_at,dispatched_at,settled_at) VALUES (?, ?, 1, 'mock', 'mock/default', 'completed', 'succeeded', 'reported', 'heartbeat-digest', '{}', ?, ?, ?, ?)")
        .run(heartbeatInvocationId, heartbeatClaim.runId, JSON.stringify({ text: 'HEARTBEAT_OK', toolCalls: [] }), heartbeatNow, heartbeatNow, heartbeatNow);
      db.prepare("INSERT INTO messages(id,bot_id,run_id,model_invocation_id,message_ordinal,role,source,content,visibility,content_trust,instruction_authority,provenance,created_at) VALUES ('heartbeat-staged-response','heartbeat-recovery-bot',?,?,1,'assistant','provider_response','HEARTBEAT_OK','staged','unknown','data','[]',?)")
        .run(heartbeatClaim.runId, heartbeatInvocationId, heartbeatNow);
      db.prepare('UPDATE runs SET model_call_count=1,checkpoint=? WHERE id=?')
        .run(JSON.stringify({ ...heartbeatClaim.checkpoint, phase: 'model_response_committed', invocationId: heartbeatInvocationId, updatedAt: heartbeatNow }), heartbeatClaim.runId);
    });
    seedStore.transaction((db) => db.prepare(`INSERT INTO jobs(id,bot_id,name,job_type,status,revision,interval_ms,next_run_at,
      missed_trigger_policy,overlap_policy,max_pending_runs,trigger_policy,created_at,updated_at)
      VALUES ('restart-job','restart-bot','Restart Job','interval','enabled',1,60000,?,'skip','skip',1,?,?,?)`)
      .run(now - 100, JSON.stringify({ content: 'scheduled after restart' }), now, now));
    seedRuntime.updateHeartbeat('admin', 'restart-bot', 0, { enabled: true, intervalMs: 60_000 });
    seedStore.transaction((db) => db.prepare("UPDATE jobs SET next_run_at=? WHERE bot_id='restart-bot' AND job_type='heartbeat'").run(now - 100));
    seedStore.close();

    const port = await findAvailablePort();
    const testConfigPath = join(dataDir, 'restart-config.yaml');
    await writeFile(testConfigPath, 'default_provider: mock\nproviders:\n  mock:\n    api_mode: mock\n    models:\n      default: {}\n    default_model: default\n', 'utf8');
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, QORKBOT_CONFIG: testConfigPath, QORKBOT_HOST: '127.0.0.1', QORKBOT_PORT: String(port), QORKBOT_DATA_DIR: dataDir, QORKBOT_LOG_LEVEL: 'silent' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    let observer: GatewayStore | undefined;
    try {
      const baseUrl = `http://127.0.0.1:${port}`;
      const readinessDeadline = Date.now() + 20_000;
      let ready = false;
      while (Date.now() < readinessDeadline && child.exitCode === null) {
        try {
          const response = await fetch(`${baseUrl}/health/ready`, { signal: AbortSignal.timeout(250) });
          if (response.status === 200) { ready = true; break; }
        } catch { /* Wait for the child process to finish startup. */ }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(ready, `Gateway child did not become ready. Output: ${output}`).toBe(true);
      observer = await GatewayStore.open(dataDir);
      const deadline = Date.now() + 8_000;
      let runs: Array<{ id: string; status: string }> = [];
      while (Date.now() < deadline) {
        runs = observer.read((db) => db.prepare("SELECT id,status FROM runs WHERE bot_id='restart-bot' ORDER BY admission_sequence").all()) as Array<{ id: string; status: string }>;
        if (runs.length === 4 && runs.every((run) => run.status === 'completed')) break;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(runs).toHaveLength(4);
      expect(runs.every((run) => run.status === 'completed'), `Runs did not settle: ${JSON.stringify(runs)}. Output: ${output}`).toBe(true);
      expect(observer.read((db) => db.prepare("SELECT active_run_id FROM bots WHERE id='restart-bot'").get()?.active_run_id)).toBeNull();
      expect(observer.read((db) => db.prepare("SELECT count(*) AS count FROM messages WHERE bot_id='restart-bot' AND content='committed response survived restart' AND visibility='public'").get()?.count)).toBe(1);
      expect(String(observer.read((db) => db.prepare("SELECT content FROM messages m JOIN job_runs j ON j.run_id=m.run_id WHERE j.job_id='restart-job' AND m.role='assistant' AND m.visibility='public'").get()?.content))).toContain('scheduled after restart');
      expect(observer.read((db) => db.prepare("SELECT count(*) AS count FROM job_runs WHERE job_id='restart-job'").get()?.count)).toBe(1);
      expect(observer.read((db) => db.prepare("SELECT count(*) AS count FROM job_runs j JOIN jobs b ON b.id=j.job_id WHERE j.bot_id='restart-bot' AND b.job_type='heartbeat'").get()?.count)).toBe(1);
      expect(observer.read((db) => db.prepare("SELECT count(*) AS count FROM events WHERE bot_id='restart-bot' AND type='run.settled'").get()?.count)).toBeGreaterThanOrEqual(4);
      expect(observer.read((db) => db.prepare("SELECT status,active_run_id FROM runs JOIN bots ON bots.id=runs.bot_id WHERE runs.id=?").get(cancellationRun.runId)))
        .toEqual({ status: 'aborted', active_run_id: null });
      expect(observer.read((db) => db.prepare('SELECT COUNT(*) AS count FROM model_invocations WHERE run_id=?').get(cancellationRun.runId)?.count)).toBe(0);
      expect(observer.read((db) => db.prepare("SELECT COUNT(*) AS count FROM events WHERE run_id=? AND type='run.recovery_started'").get(committed.runId)?.count)).toBe(0);
      expect(observer.read((db) => db.prepare("SELECT COUNT(*) AS count FROM events WHERE run_id=? AND type='run.recovery_resumed'").get(committed.runId)?.count)).toBe(1);
      expect(observer.read((db) => db.prepare('SELECT input_snapshot FROM runs WHERE id=?').get(committed.runId)?.input_snapshot)).toBeTruthy();
      expect(observer.read((db) => db.prepare(`SELECT r.status,j.heartbeat_outcome,b.history_revision,m.visibility
        FROM runs r JOIN job_runs j ON j.run_id=r.id JOIN bots b ON b.id=r.bot_id JOIN messages m ON m.run_id=r.id AND m.role='assistant'
        WHERE b.id='heartbeat-recovery-bot'`).get()))
        .toEqual({ status: 'completed', heartbeat_outcome: 'noop', history_revision: 1, visibility: 'internal' });
      child.kill('SIGTERM');
      const [exitCode] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Recovered Gateway child did not stop. Output: ${output}`)), 4_000);
        child.once('exit', (code, signal) => { clearTimeout(timeout); resolve([code, signal]); });
      });
      expect(exitCode).toBe(143);
    } finally {
      observer?.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      }
    }
  }, 60_000);

  it('preserves a pending Approval across a full Gateway restart without redispatching the Provider', async () => {
    const seedStore = await GatewayStore.open(dataDir);
    new ModelRoutingCatalog(seedStore).ensureBootstrap('mock', 'default');
    const now = Date.now();
    seedStore.transaction((db) => {
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('approval-restart-admin','user','Admin','{}','active',?)").run(now);
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('approval-restart-client','user','Client','{}','active',?)").run(now);
    });
    const seedRuntime = new BotRuntime(seedStore, {
      authorizeAdministrator: (id) => { if (id !== 'approval-restart-admin') throw new Error('not admin'); },
    });
    await mkdir(join(dataDir, 'workspaces', 'approval-restart-bot'), { recursive: true });
    seedRuntime.createBot('approval-restart-admin', {
      id: 'approval-restart-bot', name: 'Approval restart bot', workspacePath: join(dataDir, 'workspaces', 'approval-restart-bot'),
      model: 'default', permissionProfile: { askTools: ['todo'] },
    });
    const admission = seedRuntime.admitMessage({
      principalId: 'approval-restart-client', botId: 'approval-restart-bot',
      idempotencyKey: 'approval-restart-input', expectedHistoryRevision: 1, content: 'request an approval',
    });
    seedRuntime.claimNext('approval-restart-bot');
    seedStore.close();

    let providerCalls = 0;
    const adapter = scriptedAdapter('approval-gateway-restart', async function* () {
      providerCalls += 1;
      yield { type: 'tool', id: 'approval-restart-call', name: 'todo', arguments: { items: [{ text: 'waiting', status: 'pending' }] } };
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
    let observer: GatewayStore | undefined;
    const children: ReturnType<typeof spawn>[] = [];
    try {
      gateway = await startGateway({ config: config(await findAvailablePort()), logger: pino({ level: 'silent' }), adapterOverride: adapter });
      const dispatchDeadline = Date.now() + 5_000;
      while (Date.now() < dispatchDeadline && providerCalls === 0) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(providerCalls).toBe(1);
      await gateway.stop();
      gateway = undefined;
      observer = await GatewayStore.open(dataDir);
      expect(observer.read((db) => db.prepare('SELECT status FROM approvals WHERE run_id=?').get(admission.runId)?.status)).toBe('pending');
      observer.close();
      observer = undefined;

      const childConfigPath = join(dataDir, 'approval-restart-config.yaml');
      await writeFile(childConfigPath, 'default_provider: mock\nproviders:\n  mock:\n    api_mode: mock\n    models:\n      default: {}\n    default_model: default\n    models_discovered: false\n    priority: 100\ntools:\n  mode: mock\n', 'utf8');
      const startGatewayProcess = async () => {
        const port = await findAvailablePort();
        const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
          cwd: process.cwd(),
          env: { ...process.env, QORKBOT_CONFIG: childConfigPath, QORKBOT_DATA_DIR: dataDir,
            QORKBOT_HOST: '127.0.0.1', QORKBOT_PORT: String(port), QORKBOT_LOG_LEVEL: 'silent' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        children.push(child);
        let output = '';
        child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
        child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
          try {
            if ((await fetch(`http://127.0.0.1:${port}/health/ready`, { signal: AbortSignal.timeout(250) })).status === 200) {
              return child;
            }
          } catch { /* Wait for Gateway startup. */ }
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        throw new Error(`Gateway process did not become ready. Output: ${output}`);
      };
      const waitForExit = (child: ReturnType<typeof spawn>, timeoutMs = 5_000) => new Promise<number | null>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Gateway child did not exit.')), timeoutMs);
        child.once('exit', (code) => { clearTimeout(timeout); resolve(code); });
      });

      const firstProcess = await startGatewayProcess();
      firstProcess.kill('SIGKILL');
      await waitForExit(firstProcess);
      observer = await GatewayStore.open(dataDir);
      expect(observer.read((db) => db.prepare(`SELECT r.status,b.active_run_id,t.status AS tool_status,a.status AS approval_status,
        (SELECT COUNT(*) FROM model_invocations WHERE run_id=r.id) AS invocation_count
        FROM runs r JOIN bots b ON b.id=r.bot_id JOIN tool_calls t ON t.run_id=r.id JOIN approvals a ON a.run_id=r.id
        WHERE r.id=?`).get(admission.runId)))
        .toEqual({ status: 'awaiting_approval', active_run_id: admission.runId, tool_status: 'awaiting_approval',
          approval_status: 'pending', invocation_count: 1 });
      observer.close();
      observer = undefined;

      const secondProcess = await startGatewayProcess();
      secondProcess.kill('SIGTERM');
      expect(await waitForExit(secondProcess)).toBe(143);
      expect(providerCalls).toBe(1);
      observer = await GatewayStore.open(dataDir);
      expect(observer.read((db) => db.prepare(`SELECT r.status,b.active_run_id,t.status AS tool_status,a.status AS approval_status,
        (SELECT COUNT(*) FROM model_invocations WHERE run_id=r.id) AS invocation_count
        FROM runs r JOIN bots b ON b.id=r.bot_id JOIN tool_calls t ON t.run_id=r.id JOIN approvals a ON a.run_id=r.id
        WHERE r.id=?`).get(admission.runId)))
        .toEqual({ status: 'awaiting_approval', active_run_id: admission.runId, tool_status: 'awaiting_approval',
          approval_status: 'pending', invocation_count: 1 });
    } finally {
      observer?.close();
      await gateway?.stop();
      for (const child of children) {
        if (child.exitCode !== null || child.signalCode !== null) continue;
        child.kill('SIGKILL');
        await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      }
    }
  }, 30_000);

  it('exits unsuccessfully from the real entry point when Store startup fails', async () => {
    const blockingFile = join(dataDir, 'not-a-directory');
    await writeFile(blockingFile, 'occupied', 'utf8');
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        QORKBOT_DATA_DIR: blockingFile,
        QORKBOT_LOG_LEVEL: 'silent',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let output = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });

    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Gateway child did not exit. Output: ${output}`)), 15_000);
        child.once('error', (error) => {
          clearTimeout(timeout);
          reject(error);
        });
        child.once('exit', (exitCode) => {
          clearTimeout(timeout);
          resolve(exitCode);
        });
      });
      expect(code, `Gateway child output: ${output}`).toBe(1);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      }
    }
  }, 20_000);

  it('handles SIGTERM in the real entry point and exits with the documented code', async () => {
    const port = await findAvailablePort();
    const testConfigPath=join(dataDir,'mock-config.yaml');
    await writeFile(testConfigPath,"default_provider: mock\nproviders:\n  mock:\n    api_mode: mock\n    models:\n      default: {}\n    default_model: default\n",'utf8');
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        QORKBOT_CONFIG:testConfigPath,
        QORKBOT_HOST: '127.0.0.1',
        QORKBOT_PORT: String(port),
        QORKBOT_DATA_DIR: dataDir,
        QORKBOT_LOG_LEVEL: 'silent',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });

    try {
      const baseUrl = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + 30_000;
      let ready = false;
      while (Date.now() < deadline && child.exitCode === null) {
        try {
          const response = await fetch(`${baseUrl}/health/ready`, { signal: AbortSignal.timeout(250) });
          if (response.status === 200) {
            ready = true;
            break;
          }
        } catch {
          // Keep polling while the child initializes its modules and Store.
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(ready, `Gateway child did not become ready. Output: ${output}`).toBe(true);
      child.kill('SIGTERM');
      const [code] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Gateway child did not exit. Output: ${output}`)), 3_000);
        child.once('exit', (exitCode, signal) => {
          clearTimeout(timeout);
          resolve([exitCode, signal]);
        });
      });
      expect(code).toBe(143);
      await expect(fetch(`${baseUrl}/health/live`)).rejects.toThrow();
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      }
    }
  }, 40_000);

  it('resolves named environment secret references and fails closed when revoked', async () => {
    const originalSecret = process.env.QORKBOT_TEST_OPENAI_KEY;
    const originalReservation = process.env.MODEL_MAX_RESERVATION_MICROS;
    const secretValue = 'fixture-openai-secret-not-for-logging';
    process.env.QORKBOT_TEST_OPENAI_KEY = secretValue;
    process.env.MODEL_MAX_RESERVATION_MICROS = '1000';
    const seed = await GatewayStore.open(dataDir);
    new ModelRoutingCatalog(seed).ensureBootstrap('mock', 'default');
    seed.transaction((db) => db.prepare(
      "INSERT INTO secret_refs(id,name,provider,external_ref,status,created_at,updated_at) VALUES ('fixture-ref','openai.openai-test.QORKBOT_TEST_OPENAI_KEY','env','env:QORKBOT_TEST_OPENAI_KEY','active',?,?)",
    ).run(Date.now(), Date.now()));
    seed.close();

    const logLines: string[] = [];
    const logger = pino({ level: 'trace' }, new Writable({
      write(chunk, _encoding, callback) { logLines.push(chunk.toString()); callback(); },
    }));
    let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
    try {
      gateway = await startGateway({
        config: { ...config(await findAvailablePort()), default_provider:'openai-test', providers:{'openai-test':{api:'https://api.openai.com/v1',key_env:'QORKBOT_TEST_OPENAI_KEY',api_mode:'responses',models:{'fixture-model':{}},default_model:'fixture-model',models_discovered:false,priority:100}} },
        logger,
      });
      expect(gateway.readiness.snapshot().ready).toBe(true);
      await gateway.stop();
      gateway = undefined;
      await new Promise<void>((resolve, reject) => logger.flush((error) => error ? reject(error) : resolve()));
      const providerLoaded = logLines.map((line) => JSON.parse(line) as Record<string, unknown>)
        .some((record) => record.event === 'gateway.plugin.loaded' && record.plugin === 'model-adapter' && record.adapter === 'openai-responses');
      expect(providerLoaded).toBe(true);
      expect(logLines.join('')).not.toContain(secretValue);

      const update = await GatewayStore.open(dataDir);
      update.transaction((db) => db.prepare("UPDATE secret_refs SET status='revoked',updated_at=? WHERE name='openai.openai-test.QORKBOT_TEST_OPENAI_KEY'").run(Date.now()));
      update.close();
      await expect(startGateway({
        config: { ...config(await findAvailablePort()), default_provider:'openai-test', providers:{'openai-test':{api:'https://api.openai.com/v1',key_env:'QORKBOT_TEST_OPENAI_KEY',api_mode:'responses',models:{'fixture-model':{}},default_model:'fixture-model',models_discovered:false,priority:100}} },
        logger: pino({ level: 'silent' }),
      })).rejects.toThrow(/inactive or unsupported/i);
    } finally {
      await gateway?.stop();
      if (originalSecret === undefined) delete process.env.QORKBOT_TEST_OPENAI_KEY;
      else process.env.QORKBOT_TEST_OPENAI_KEY = originalSecret;
      if (originalReservation === undefined) delete process.env.MODEL_MAX_RESERVATION_MICROS;
      else process.env.MODEL_MAX_RESERVATION_MICROS = originalReservation;
    }
  }, 25_000);

  it('serves liveness and readiness, identifies Mock capabilities, and stops cleanly', async () => {
    const logLines: string[] = [];
    const logStream = new Writable({
      write(chunk, _encoding, callback) {
        logLines.push(chunk.toString());
        callback();
      },
    });
    const logger = pino({ level: 'trace' }, logStream);
    const gatewayConfig = config(await findAvailablePort());
    const gateway = await startGateway({
      config: gatewayConfig,
      logger,
    });
    const address = gateway.address;
    expect(address).toBeDefined();

    try {
      const baseUrl = `http://127.0.0.1:${address!.port}`;
      const live = await fetch(`${baseUrl}/health/live`);
      expect(live.status).toBe(200);
      expect(await live.json()).toEqual({ status: 'alive' });

      const ready = await fetch(`${baseUrl}/health/ready`);
      expect(ready.status).toBe(200);
      expect(await ready.json()).toMatchObject({
        status: 'ready',
        ready: true,
        modelAdapter: 'mock',
        tools: 'mock',
        realExecutionEnabled: false,
      });

      const missing = await fetch(`${baseUrl}/api/`);
      expect(missing.status).toBe(404);

      await gateway.stop();
      const persistedStore = await GatewayStore.open(gatewayConfig.dataDir);
      try {
        expect(persistedStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM storage_commit_ledger WHERE operation='model.provider.sync'").get()?.count))).toBe(1);
        expect(persistedStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM storage_commit_ledger WHERE operation='model.providers.disable_missing'").get()?.count))).toBe(1);
      } finally { persistedStore.close(); }
      await new Promise<void>((resolve, reject) => logger.flush((error) => error ? reject(error) : resolve()));
      expect(gateway.readiness.state).toBe('stopped');
      const events = logLines.map((line) => JSON.parse(line).event as string);
      const orderedEvents = [
        'gateway.store.opened',
        'gateway.http.listening',
        'gateway.ready',
        'gateway.stopping',
        'gateway.http.closed',
        'gateway.store.closed',
        'gateway.stopped',
      ].map((event) => events.indexOf(event));
      expect(orderedEvents.every((index) => index >= 0)).toBe(true);
      expect(orderedEvents).toEqual([...orderedEvents].sort((a, b) => a - b));
      await expect(fetch(`${baseUrl}/health/live`)).rejects.toThrow();
    } finally {
      await gateway.stop();
    }
  });
});

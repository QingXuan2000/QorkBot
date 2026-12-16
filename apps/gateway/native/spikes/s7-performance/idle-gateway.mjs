import { execFileSync } from 'node:child_process';
import { cpus, homedir, release, totalmem } from 'node:os';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { startGateway } from '../../../src/kernel/gateway.ts';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const outputPath = path.resolve(process.argv[2] ?? path.join(scriptDir, `results-wsl-idle-${new Date().toISOString().slice(0, 10)}.json`));
const warmupMs = Number(process.env.QORKBOT_S7_IDLE_WARMUP_MS ?? 10_000);
const durationMs = Number(process.env.QORKBOT_S7_IDLE_DURATION_MS ?? 120_000);
const sampleIntervalMs = 1_000;
const dataDirectory = await mkdtemp(path.join(homedir(), '.qorkbot-s7-idle-data-'));
let gateway;

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

function summarize(values) {
  return {
    count: values.length,
    min: Math.min(...values),
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    p99: percentile(values, 0.99),
    max: Math.max(...values),
    mean: values.reduce((sum, value) => sum + value, 0) / values.length,
  };
}

async function findPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function main() {
  if (process.platform !== 'linux') throw new Error('Idle Gateway benchmark requires Linux.');
  if (!Number.isSafeInteger(warmupMs) || warmupMs < 0 || !Number.isSafeInteger(durationMs) || durationMs < 30_000) {
    throw new Error('Warmup must be non-negative and duration must be at least 30,000 milliseconds.');
  }
  const filesystem = execFileSync('/usr/bin/findmnt', ['-T', dataDirectory, '-no', 'FSTYPE'], { encoding: 'utf8' }).trim();
  if (filesystem !== 'ext4') throw new Error(`Gateway data directory must use Linux ext4; found ${filesystem}.`);

  const port = await findPort();
  gateway = await startGateway({
    config: {
      server: { host: '127.0.0.1', port }, dataDir: dataDirectory, logLevel: 'silent', default_provider: 'mock',
      providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    },
    logger: pino({ level: 'silent' }),
  });
  if (!gateway.address) throw new Error('Gateway did not bind an HTTP address.');
  const healthResponse = await fetch(`http://127.0.0.1:${port}/health/ready`);
  if (!healthResponse.ok) throw new Error(`Gateway readiness returned HTTP ${healthResponse.status}.`);

  await new Promise((resolve) => setTimeout(resolve, warmupMs));
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const rssMiB = [];
  const cpuBefore = process.cpuUsage();
  const wallStarted = process.hrtime.bigint();
  const startedAt = new Date().toISOString();
  const sampler = setInterval(() => rssMiB.push(process.memoryUsage.rss() / 1024 ** 2), sampleIntervalMs);
  await new Promise((resolve) => setTimeout(resolve, durationMs));
  clearInterval(sampler);
  rssMiB.push(process.memoryUsage.rss() / 1024 ** 2);
  const elapsedMs = Number(process.hrtime.bigint() - wallStarted) / 1e6;
  const cpuAfter = process.cpuUsage(cpuBefore);
  delay.disable();
  const eventLoopDelayMs = {
    min: Number(delay.min) / 1e6,
    p50: Number(delay.percentile(50)) / 1e6,
    p95: Number(delay.percentile(95)) / 1e6,
    p99: Number(delay.percentile(99)) / 1e6,
    max: Number(delay.max) / 1e6,
    mean: Number(delay.mean) / 1e6,
  };
  const totalCpuMs = (cpuAfter.user + cpuAfter.system) / 1_000;
  const output = {
    schemaVersion: 1,
    startedAt,
    elapsedMs,
    host: {
      platform: process.platform, release: release(),
      distribution: (await (await import('node:fs/promises')).readFile('/etc/os-release', 'utf8'))
        .match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] ?? null,
      architecture: process.arch, node: process.version, cpuCount: cpus().length, memoryGiB: totalmem() / 1024 ** 3,
      filesystem, gatewayAddress: `${gateway.address.address}:${gateway.address.port}`,
    },
    method: { warmupMs, durationMs, sampleIntervalMs, eventLoopResolutionMs: 10, provider: 'mock', requestsDuringMeasure: 0 },
    idleRssMiB: summarize(rssMiB),
    cpu: { userMs: cpuAfter.user / 1_000, systemMs: cpuAfter.system / 1_000, totalMs: totalCpuMs,
      percentOfOneCore: totalCpuMs / elapsedMs * 100 },
    eventLoopDelayMs,
    targets: {
      idleRssUnderOrEqual150MiB: Math.max(...rssMiB) <= 150,
      idleCpuUnder1PercentOfOneCore: totalCpuMs / elapsedMs * 100 < 1,
      eventLoopDelayP95Under20Ms: eventLoopDelayMs.p95 < 20,
    },
  };
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, JSON.stringify(output, null, 2) + '\n');
  console.log(JSON.stringify({ outputPath, idleRssMiB: output.idleRssMiB, cpu: output.cpu,
    eventLoopDelayMs, targets: output.targets }, null, 2));
}

try {
  await main();
} finally {
  if (gateway) await gateway.stop().catch(() => undefined);
  await rm(dataDirectory, { recursive: true, force: true });
}

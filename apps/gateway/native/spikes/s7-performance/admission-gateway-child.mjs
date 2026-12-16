import { monitorEventLoopDelay } from 'node:perf_hooks';
import pino from 'pino';
import { startGateway } from '../../../src/kernel/gateway.ts';
import { StorageWriteCommandQueue } from '../../../src/modules/store/storage-write-command-queue.ts';
import { AgentLoop } from '../../../src/modules/runtime/agent-loop.ts';
import { scriptedAdapter } from '../../../tests/helpers/model-adapter.ts';

const port = Number(process.env.QORKBOT_S7_ADMISSION_PORT);
const dataDirectory = process.env.QORKBOT_S7_ADMISSION_DATA_DIR;
if (!Number.isSafeInteger(port) || !dataDirectory) throw new Error('Gateway child requires a port and isolated Data Directory.');

let gateway;
let measurement;
const admissionReturnTime = new Map();
let timingSamples;

function recordTiming(name, started) {
  if (!timingSamples) return;
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  (timingSamples[name] ??= []).push(elapsedMs);
}

function wrapSync(target, property, metric) {
  const original = target[property].bind(target);
  target[property] = (...args) => {
    const started = process.hrtime.bigint();
    try { return original(...args); }
    finally { recordTiming(metric, started); }
  };
}

function sendResponse(requestId, payload) {
  process.send?.({ type: 'response', requestId, payload });
}

function instrumentRuntime(runtime) {
  const queuePrototype = StorageWriteCommandQueue.prototype;
  const originalSubmitCommand = queuePrototype.submitCommand;
  queuePrototype.submitCommand = async function (operation, payload, options) {
    const started = process.hrtime.bigint();
    let response;
    try { response = await originalSubmitCommand.call(this, operation, payload, options); }
    catch (error) {
      process.send?.({ type: 'command_error', operation, errorName: error instanceof Error ? error.name : 'Error',
        error: error instanceof Error ? error.message : String(error), operationId: error?.operationId });
      throw error;
    }
    recordTiming(`writerCommandAck.${operation}Ms`, started);
    const finished = process.hrtime.bigint();
    const result = response.result;
    if (operation === 'runtime.admission.admit' && result && typeof result === 'object' && typeof result.runId === 'string') {
      admissionReturnTime.set(result.runId, finished);
    } else if (operation === 'runtime.run.claim' && result && typeof result === 'object' && typeof result.runId === 'string') {
      const admittedAt = admissionReturnTime.get(result.runId);
      if (!admittedAt) throw new Error(`Missing Admission ACK timestamp for ${result.runId}`);
      admissionReturnTime.delete(result.runId);
      process.send?.({ type: 'claim', runId: result.runId, queueWaitMs: Number(finished - admittedAt) / 1e6 });
    }
    return response;
  };
  const originalEnqueueBot = AgentLoop.prototype.enqueueBot;
  AgentLoop.prototype.enqueueBot = function (botId) {
    return originalEnqueueBot.call(this, botId).catch((error) => {
      process.send?.({ type: 'command_error', operation: 'agent_loop.enqueue_bot', botId,
        errorName: error instanceof Error ? error.name : 'Error', error: error instanceof Error ? error.message : String(error) });
      throw error;
    });
  };
  const store = runtime.store;
  wrapSync(store, 'read', 'sqliteReadSyncMs');
  const model = gateway.agentLoop.model;
  const originalInvoke = model.invoke.bind(model);
  model.invoke = (...args) => {
    const started = process.hrtime.bigint();
    const result = originalInvoke(...args);
    recordTiming('modelInvokeSyncMs', started);
    return result.finally(() => recordTiming('modelInvokeTotalMs', started));
  };
  const builder = model.contextBuilder;
  wrapSync(builder, 'build', 'contextBuildSyncMs');
}

async function main() {
  gateway = await startGateway({
    config: {
      server: { host: '127.0.0.1', port }, dataDir: dataDirectory, logLevel: 'silent', default_provider: 'mock',
      providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    },
    logger: pino({ level: 'silent' }),
    adapterOverride: scriptedAdapter('s7-admission', async function* () {
      await new Promise((resolve) => setImmediate(resolve));
      yield { type: 'text', text: 'ok' };
      await new Promise((resolve) => setImmediate(resolve));
      yield { type: 'complete' };
    }),
  });
  if (!gateway.address) throw new Error('Gateway did not bind an HTTP address.');
  instrumentRuntime(gateway.runtime);
  process.send?.({ type: 'ready', address: gateway.address });

  process.on('message', async (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'measure_start') {
      const delay = monitorEventLoopDelay({ resolution: 1 });
      delay.enable();
      timingSamples = {};
      measurement = { delay, cpu: process.cpuUsage(), wall: process.hrtime.bigint() };
      sendResponse(message.requestId, { started: true });
      return;
    }
    if (message.type === 'measure_stop') {
      if (!measurement) throw new Error('No active measurement.');
      const cpu = process.cpuUsage(measurement.cpu);
      const elapsedMs = Number(process.hrtime.bigint() - measurement.wall) / 1e6;
      measurement.delay.disable();
      const eventLoopDelayMs = {
        p95: Number(measurement.delay.percentile(95)) / 1e6,
        p99: Number(measurement.delay.percentile(99)) / 1e6,
        max: Number(measurement.delay.max) / 1e6,
      };
      const cpuMs = (cpu.user + cpu.system) / 1_000;
      measurement = undefined;
      const timings = timingSamples;
      timingSamples = undefined;
      sendResponse(message.requestId, {
        elapsedMs, cpu: { userMs: cpu.user / 1_000, systemMs: cpu.system / 1_000, percentOfOneCore: cpuMs / elapsedMs * 100 },
        eventLoopDelayMs, timingSamples: timings,
      });
      return;
    }
    if (message.type === 'stop') {
      if (measurement) measurement.delay.disable();
      await gateway.stop();
      sendResponse(message.requestId, { stopped: true });
      process.disconnect?.();
    }
  });
}

try {
  await main();
} catch (error) {
  process.send?.({ type: 'fatal', error: error instanceof Error ? error.stack : String(error) });
  process.exitCode = 1;
}

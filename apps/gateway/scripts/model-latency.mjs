import { mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { startGateway } from '../src/kernel/gateway.ts';
import { scriptedAdapter, fixtureUsage } from '../tests/helpers/model-adapter.ts';
import { availablePort, adminRequest, requireSuccess } from './smoke-admin.ts';

const count = Number(process.argv[2] ?? 100);
if (!Number.isSafeInteger(count) || count < 1) throw new Error('Expected a positive sample count.');
const warmup = 10;
const dataDir = await mkdtemp(join(homedir(), '.qorkbot-model-latency-'));
let gateway;
let dispatched;
const adapter = scriptedAdapter('latency', async function* () {
  dispatched = performance.now();
  yield { type: 'text', text: 'hello' };
  yield { type: 'text', text: ' world' };
  yield { type: 'usage', usage: fixtureUsage };
  yield { type: 'complete' };
});
try {
  const port = await availablePort();
  gateway = await startGateway({
    config: { dataDir, server: { host: '127.0.0.1', port }, default_provider: 'mock',
      providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'disabled' } },
    adapterOverride: adapter, logger: pino({ level: 'silent' }),
  });
  const post = async (path, body) => requireSuccess(await adminRequest(gateway.adminSocketPath, { method: 'POST', path, body }));
  const bot = await post('/api/bots', { id: 'latency', name: 'Latency', model: 'mock/default', workspacePath: join(dataDir, 'workspace') });
  const key = await post('/api/api-keys', { name: 'latency', roles: ['client'], botIds: [bot.id] });
  const rows = [];
  for (let i = -warmup; i < count; i++) {
    dispatched = undefined;
    const start = performance.now();
    const response = await fetch('http://127.0.0.1:' + port + '/api/bots/' + encodeURIComponent(bot.id) + '/chat', {
      method: 'POST', signal: AbortSignal.timeout(30000),
      headers: { authorization: 'Bearer ' + key.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hello', requestId: randomUUID(), stream: true }),
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    let pending = '', text = '', first, done = false, event = '';
    for await (const fragment of response.body.pipeThrough(new TextDecoderStream())) {
      const lines = (pending + fragment).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (line.startsWith('event: ')) { event = line.slice(7); continue; }
        if (!line.startsWith('data: ')) continue;
        const payload = JSON.parse(line.slice(6));
        if (event === 'reply.delta' && payload.text) { first ??= performance.now(); text += payload.text; }
        else if (event === 'reply.completed') done = payload.status === 'completed';
        else if (event === 'reply.failed') throw new Error(payload.error?.code ?? 'completion_failed');
        event = '';
      }
    }
    const end = performance.now();
    if (!done || !first || !dispatched || text !== 'hello world') throw new Error('Incomplete response');
    if (i >= 0) rows.push({ dispatch: dispatched-start, firstText: first-start, finish: end-start, tail: end-first });
  }
  const metricsMs = {};
  for (const key of Object.keys(rows[0])) {
    const sorted = rows.map(row => row[key]).sort((a,b) => a-b);
    metricsMs[key] = Object.fromEntries([50,95,99].map(p => ['p'+p, sorted[Math.ceil(count*p/100)-1]]));
  }
  console.log(JSON.stringify({ mock: true, count, warmup, concurrency: 1, metricsMs }));
} finally {
  await gateway?.stop();
  await rm(dataDir, { recursive: true, force: true });
}

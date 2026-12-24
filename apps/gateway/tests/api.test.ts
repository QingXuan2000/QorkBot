import { ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import pino from 'pino';
import { isPublicBot, isPublicEvent, isPublicMessage, isPublicRun, isRunReference } from '@qorkbot/gateway-contracts';
import type { GatewayConfig } from '../src/config.js';
import { startGateway, type GatewayHandle } from '../src/kernel/gateway.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { scriptedAdapter, fixtureUsage } from './helpers/model-adapter.js';
import { TestBotRuntime as BotRuntime } from './helpers/bot-runtime.js';
import { TestModelRoutingCatalog as ModelRoutingCatalog } from './helpers/model-routing.js';

let dataDir: string;
let gateway: GatewayHandle | undefined;
const engineBinary = fileURLToPath(new URL('../native/bin/qorkbot-engine', import.meta.url));
const workerEntry = fileURLToPath(new URL('../dist/worker/index.js', import.meta.url));

beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-api-')); });
afterEach(async () => {
  await gateway?.stop();
  gateway = undefined;
  await rm(dataDir, { recursive: true, force: true });
});

async function availablePort(): Promise<number> {
  const server = await import('node:net').then(({ createServer }) => createServer());
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No TCP address allocated.');
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

async function adminRequest(socketPath: string, request: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let output = '';
    socket.setTimeout(3000, () => socket.destroy(new Error('Admin Socket timed out.')));
    socket.once('connect', () => socket.end(JSON.stringify(request) + '\n'));
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { output += chunk; });
    socket.once('error', reject);
    socket.once('end', () => {
      try { resolve(JSON.parse(output.trim()) as Record<string, unknown>); }
      catch { reject(new Error('Invalid Admin Socket reply.')); }
    });
  });
}

async function readWithTimeout<T>(pending: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

const builtInPlugins = [
  'web.fetch', 'memory_read', 'memory_write', 'task', 'todo', 'ask_user', 'shell', 'web.search',
];

describe('A6 authenticated Client API', () => {
  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'serves the configured Read capability through Client API and completes a real Worker-backed Read Tool call', async () => {
      const clientKey = 'native-read-client-key-material-long-enough-123';
      const workspace = join(dataDir, 'workspaces', 'native-read-bot');
      const fileContent = 'Client API native Read\n';
      await mkdir(workspace, { recursive: true });
      await writeFile(join(workspace, 'hello.txt'), fileContent, { mode: 0o400 });
      const seed = await GatewayStore.open(dataDir);
      new ModelRoutingCatalog(seed).ensureBootstrap('mock', 'default');
      const now = Date.now();
      seed.transaction((db) => {
        db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('native-read-admin','user','Admin','{}','active',?)").run(now);
        db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('native-read-client','user','Client',?,'active',?)")
          .run(JSON.stringify({ roles: ['client'], botIds: ['native-read-bot'] }), now);
      });
      const runtime = new BotRuntime(seed, { authorizeAdministrator: (id) => { if (id !== 'native-read-admin') throw new Error('not admin'); } });
      runtime.createBot('native-read-admin', {
        id: 'native-read-bot', name: 'Native Read Bot', workspacePath: workspace, model: 'default',
        permissionProfile: { tools: { read: true } },
      });
      seed.transaction((db) => db.prepare("INSERT INTO api_keys(id,principal_id,key_hash,status) VALUES ('native-read-key','native-read-client',?,'active')")
        .run(createHash('sha256').update(clientKey).digest('hex')));
      seed.close();

      const port = await availablePort();
      const config: GatewayConfig = {
        server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent', default_provider: 'mock',
        providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
        tools: { mode: 'sandboxed_read' },
      };
      let turn = 0;
      const adapter = scriptedAdapter('native-read-client-api', async function* () {
        if (turn++ === 0) yield { type: 'tool', id: 'native-read-api-1', name: 'read', arguments: { path: 'hello.txt' } };
        else yield { type: 'text', text: 'I read the requested file.' };
        yield { type: 'usage', usage: fixtureUsage };
        yield { type: 'complete' };
      });
      gateway = await startGateway({
        config, logger: pino({ level: 'silent' }),
        authorizeAdministrator: (id) => { if (id !== 'native-read-admin' && id !== 'local-admin') throw new Error('not admin'); },
        adapterOverride: adapter,
      });
      const base = `http://127.0.0.1:${port}`;
      const headers = { authorization: `Bearer ${clientKey}` };
      expect(await fetch(`${base}/api/capabilities`, { headers }).then((response) => response.json())).toEqual({
        modelAdapter: 'mock', tools: expect.arrayContaining(['read','glob','grep', ...builtInPlugins]), executionProfile: 'sandboxed_read_only', realExecutionEnabled: true,
      });
      const admitted = await fetch(`${base}/api/bots/native-read-bot/messages`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': 'native-read-client-api-run' },
        body: JSON.stringify({ message: 'read hello.txt', expectedHistoryRevision: 1 }),
      });
      expect(admitted.status).toBe(202);
      const { runId } = await admitted.json() as { runId: string };
      const deadline = Date.now() + 15_000;
      let status = 'queued';
      while (Date.now() < deadline && status !== 'completed' && status !== 'manual_review' && status !== 'failed') {
        status = String((await fetch(`${base}/api/runs/${runId}`, { headers }).then((response) => response.json()) as { status: string }).status);
        if (status !== 'completed') await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(status).toBe('completed');
      expect(gateway.runtime.listMessages('native-read-bot').some((message) => message.content === 'I read the requested file.')).toBe(true);
      const verify = await GatewayStore.open(dataDir);
      expect(verify.read((db) => db.prepare("SELECT t.status,t.current_execution_id AS currentExecutionId,r.adopted_at AS adoptedAt,r.spool_deleted_at AS spoolDeletedAt FROM tool_calls t JOIN execution_instances e ON e.id=t.selected_execution_id JOIN execution_receipts r ON r.execution_id=e.id WHERE t.run_id=?").get(runId)))
        .toMatchObject({ status: 'succeeded', currentExecutionId: null, adoptedAt: expect.any(Number), spoolDeletedAt: expect.any(Number) });
      verify.close();
    }, 60_000,
  );

  it('persists, scopes, consumes, and replays tool approvals before resuming the Run', async () => {
    const clientKey = 'approval-client-key-which-is-long-enough-123';
    const approverKey = 'approval-approver-key-which-is-long-enough-123';
    const seed = await GatewayStore.open(dataDir);
    new ModelRoutingCatalog(seed).ensureBootstrap('mock', 'default');
    const now = Date.now();
    seed.transaction((db) => {
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('approval-admin','user','Admin','{}','active',?)").run(now);
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('approval-client','user','Client',?,'active',?)")
        .run(JSON.stringify({ roles: ['client'], botIds: ['approval-bot'] }), now);
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('approval-approver','user','Approver',?,'active',?)")
        .run(JSON.stringify({ roles: ['approver'], botIds: ['approval-bot'] }), now);
    });
    const runtime = new BotRuntime(seed, { authorizeAdministrator: (id) => { if (id !== 'approval-admin') throw new Error('not admin'); } });
    await mkdir(join(dataDir, 'workspaces', 'approval-bot'), { recursive: true });
    runtime.createBot('approval-admin', {
      id: 'approval-bot', name: 'Approval Bot', workspacePath: join(dataDir, 'workspaces', 'approval-bot'), model: 'default',
      permissionProfile: { askTools: ['todo'] },
    });
    seed.transaction((db) => {
      db.prepare("INSERT INTO api_keys(id,principal_id,key_hash,status) VALUES ('approval-client-key','approval-client',?,'active')")
        .run(createHash('sha256').update(clientKey).digest('hex'));
      db.prepare("INSERT INTO api_keys(id,principal_id,key_hash,status) VALUES ('approval-approver-key','approval-approver',?,'active')")
        .run(createHash('sha256').update(approverKey).digest('hex'));
    });
    seed.close();

    const port = await availablePort();
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent', default_provider: 'mock',
      providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    };
    const modelTurns = new Map<number, number>();
    const adapter = scriptedAdapter('approval-fixture', async function* (request) {
      const userCount = request.messages.filter((message) => message.role === 'user').length;
      const turn = modelTurns.get(userCount) ?? 0;
      modelTurns.set(userCount, turn + 1);
      const call = [...request.messages.flatMap((message) => message.content)].reverse()
        .find((part) => part.type === 'tool_result');
      if (turn === 0) {
        yield { type: 'tool', id: 'approval-echo-1', name: 'todo', arguments: { items: [{ text: 'approved input', status: 'pending' }] } };
      } else {
        const output = call?.type === 'tool_result'
          ? call.result.content.filter((part) => part.type === 'text').map((part) => part.text).join('')
          : 'missing tool result';
        yield { type: 'text', text: 'approval result: ' + output };
      }
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    gateway = await startGateway({
      config, logger: pino({ level: 'silent' }),
      authorizeAdministrator: (id) => { if (id !== 'approval-admin' && id !== 'local-admin') throw new Error('not admin'); },
      adapterOverride: adapter,
    });
    const base = `http://127.0.0.1:${port}`;
    const clientHeaders = { authorization: `Bearer ${clientKey}` };
    expect(await fetch(`${base}/api/capabilities`, { headers: clientHeaders }).then((response) => response.json())).toEqual({
      modelAdapter: 'mock', tools: expect.arrayContaining(builtInPlugins),
      executionProfile: 'control_plane_only', realExecutionEnabled: false,
    });
    const approverHeaders = { authorization: `Bearer ${approverKey}` };
    expect((await fetch(`${base}/api/bots/approval-bot/approvals`, { headers: clientHeaders })).status).toBe(403);
    expect((await fetch(`${base}/api/bots/other-bot/approvals`, { headers: approverHeaders })).status).toBe(404);

    const admitted = await fetch(`${base}/api/bots/approval-bot/chat`, {
      method: 'POST',
      headers: { ...clientHeaders, 'content-type': 'application/json', 'idempotency-key': 'approval-run-1' },
      body: JSON.stringify({ message: 'call the tool', stream: true }),
    });
    expect(admitted.status).toBe(200);
    let streamFinished = false;
    const streamed = admitted.text().then((text) => { streamFinished = true; return text; });
    const waitUntil = Date.now() + 5_000;
    let pending: Array<{ approvalId: string; runId: string; toolName: string }> = [];
    while (Date.now() < waitUntil && pending.length === 0) {
      pending = await fetch(`${base}/api/bots/approval-bot/approvals`, { headers: approverHeaders })
        .then((response) => response.json()) as typeof pending;
      if (pending.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(pending).toHaveLength(1);
    const { runId } = pending[0]!;
    expect(pending[0]).toMatchObject({ runId, toolName: 'todo' });
    expect(streamFinished).toBe(false);

    const decisionUrl = `${base}/api/bots/approval-bot/approvals/${pending[0]!.approvalId}`;
    const decision = await fetch(decisionUrl, {
      method: 'POST', headers: { ...approverHeaders, 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }),
    });
    expect(decision.status).toBe(202);
    expect(await decision.json()).toMatchObject({ status: 'consumed', replayed: false, resume: true });
    const replay = await fetch(decisionUrl, {
      method: 'POST', headers: { ...approverHeaders, 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ status: 'consumed', replayed: true, resume: false });

    let status = 'awaiting_approval';
    while (Date.now() < waitUntil && status !== 'completed') {
      status = String((await fetch(`${base}/api/runs/${runId}`, { headers: clientHeaders }).then((response) => response.json()) as { status: string }).status);
      if (status !== 'completed') await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(status).toBe('completed');
    const frames = await streamed;
    expect(frames).toContain('event: reply.segment');
    expect(frames).toContain('event: reply.completed');
    expect(frames).not.toContain('event: reply.failed');
    expect(gateway.runtime.listMessages('approval-bot').some((message) =>
      typeof message.content === 'string' && message.content.includes('approved input'))).toBe(true);
    expect(await fetch(`${base}/api/bots/approval-bot/approvals`, { headers: approverHeaders }).then((response) => response.json())).toEqual([]);

    const currentBot = await fetch(`${base}/api/bots/approval-bot`, { headers: clientHeaders }).then((response) => response.json()) as { historyRevision: number };
    const secondAdmission = await fetch(`${base}/api/bots/approval-bot/messages`, {
      method: 'POST',
      headers: { ...clientHeaders, 'content-type': 'application/json', 'idempotency-key': 'approval-run-policy-change' },
      body: JSON.stringify({ message: 'check current policy before executing', expectedHistoryRevision: currentBot.historyRevision }),
    });
    expect(secondAdmission.status).toBe(202);
    const secondRunId = (await secondAdmission.json() as { runId: string }).runId;
    let secondPending = [] as typeof pending;
    while (Date.now() < waitUntil && secondPending.length === 0) {
      secondPending = await fetch(`${base}/api/bots/approval-bot/approvals`, { headers: approverHeaders })
        .then((response) => response.json()) as typeof pending;
      if (secondPending.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(secondPending).toHaveLength(1);
    expect(secondPending[0]!.runId).toBe(secondRunId);

    const policyStore = await GatewayStore.open(dataDir);
    policyStore.transaction((db) => {
      const current = db.prepare(`SELECT b.current_permission_profile_id AS profileId,p.version FROM bots b
        JOIN permission_profiles p ON p.bot_id=b.id AND p.id=b.current_permission_profile_id WHERE b.id=?`).get('approval-bot') as { profileId: string; version: number };
      const newProfileId = 'approval-policy-revoked';
      db.prepare('INSERT INTO permission_profiles(id,bot_id,version,profile,created_at) VALUES (?,?,?,?,?)')
        .run(newProfileId, 'approval-bot', current.version + 1, JSON.stringify({ tools: [], askTools: [] }), Date.now());
      db.prepare('UPDATE bots SET current_permission_profile_id=?,config_revision=config_revision+1,context_version=context_version+1,history_revision=history_revision+1,updated_at=? WHERE id=?')
        .run(newProfileId, Date.now(), 'approval-bot');
    });
    const revokedUrl = `${base}/api/bots/approval-bot/approvals/${secondPending[0]!.approvalId}`;
    const revokedDecision = await fetch(revokedUrl, {
      method: 'POST', headers: { ...approverHeaders, 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }),
    });
    expect(revokedDecision.status).toBe(202);
    expect(await revokedDecision.json()).toMatchObject({ status: 'denied', resume: true });
    let secondStatus = 'awaiting_approval';
    while (Date.now() < waitUntil && secondStatus !== 'completed') {
      secondStatus = String((await fetch(`${base}/api/runs/${secondRunId}`, { headers: clientHeaders }).then((response) => response.json()) as { status: string }).status);
      if (secondStatus !== 'completed') await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(secondStatus).toBe('completed');
    expect(policyStore.read((db) => db.prepare('SELECT status,decision_reason AS decisionReason FROM approvals WHERE run_id=?').get(secondRunId)))
      .toMatchObject({ status: 'denied', decisionReason: 'policy_revoked' });
    policyStore.close();
  });

  it('scopes API keys, admits durable Runs, and reauthorizes live SSE streams', async () => {
    const key = 'api-test-key-which-is-long-enough-123456';
    const approverKey = 'api-approver-key-which-is-long-enough-12345';
    const replacementKey = 'api-replacement-key-which-is-long-enough-12345';
    const seed = await GatewayStore.open(dataDir);
    new ModelRoutingCatalog(seed).ensureBootstrap('mock', 'default');
    const now = Date.now();
    seed.transaction((db) => {
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('admin','user','Admin','{}','active',?)").run(now);
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('client','user','Client',?,'active',?)")
        .run(JSON.stringify({ roles: ['client'], botIds: ['allowed-bot'] }), now);
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('replacement-client','user','Replacement Client',?,'active',?)")
        .run(JSON.stringify({ roles: ['client'], botIds: ['allowed-bot'] }), now);
      db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('approver','user','Approver',?,'active',?)")
        .run(JSON.stringify({ roles: ['approver'], botIds: ['allowed-bot'] }), now);
      for (let index = 0; index < 32; index++) {
        db.prepare('INSERT INTO principals(id,type,name,scope,status,created_at) VALUES (?,?,?,?,?,?)')
          .run(`stream-client-${index}`, 'user', `Stream Client ${index}`,
            JSON.stringify({ roles: ['client'], botIds: ['allowed-bot'] }), 'active', now);
      }
    });
    const runtime = new BotRuntime(seed, { authorizeAdministrator: (id) => { if (id !== 'admin') throw new Error('not admin'); } });
    await mkdir(join(dataDir, 'workspaces', 'allowed-bot'), { recursive: true });
    await mkdir(join(dataDir, 'workspaces', 'other-bot'), { recursive: true });
    runtime.createBot('admin', {
      id: 'allowed-bot', name: 'Allowed', workspacePath: join(dataDir, 'workspaces', 'allowed-bot'), model: 'default',
      permissionProfile: { tools: ['todo'] },
      avatarType: 'star', avatarColor: '#5088ef',
    });
    runtime.createBot('admin', { id: 'other-bot', name: 'Other', workspacePath: join(dataDir, 'workspaces', 'other-bot'), model: 'default' });
    seed.transaction((db) => {
      db.prepare("INSERT INTO api_keys(id,principal_id,key_hash,status) VALUES (?,?,?,'active')")
        .run('client-key', 'client', createHash('sha256').update(key).digest('hex'));
      db.prepare("INSERT INTO api_keys(id,principal_id,key_hash,status) VALUES (?,?,?,'active')")
        .run('approver-key', 'approver', createHash('sha256').update(approverKey).digest('hex'));
      db.prepare("INSERT INTO api_keys(id,principal_id,key_hash,status) VALUES (?,?,?,'active')")
        .run('replacement-key', 'replacement-client', createHash('sha256').update(replacementKey).digest('hex'));
      for (let index = 0; index < 32; index++) {
        const clientKey = `global-stream-client-${index}-key-material-long-enough`;
        db.prepare("INSERT INTO api_keys(id,principal_id,key_hash,status) VALUES (?,?,?,'active')")
          .run(`stream-client-key-${index}`, `stream-client-${index}`, createHash('sha256').update(clientKey).digest('hex'));
      }
    });
    expect(seed.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM api_keys WHERE id LIKE 'stream-client-key-%'").get()?.count ?? 0))).toBe(32);
    const streamClientAuth = seed.read((db) => db.prepare('SELECT p.status AS principalStatus,k.status AS keyStatus,p.type,p.scope FROM api_keys k JOIN principals p ON p.id=k.principal_id WHERE k.key_hash=?')
      .get(createHash('sha256').update('global-stream-client-0-key-material-long-enough').digest('hex')));
    expect(streamClientAuth).toMatchObject({ principalStatus: 'active', keyStatus: 'active', type: 'user' });
    expect(JSON.parse(String((streamClientAuth as Record<string, unknown>).scope))).toEqual({ roles: ['client'], botIds: ['allowed-bot'] });
    seed.close();

    const port = await availablePort();
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent',
      default_provider: 'mock',
      providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    };
    const toolOutputs: string[] = [];
    const nativeStreamToolCounts: number[] = [];
    let nextModelOutput: 'default' | 'native-stream' | 'tool-stream' | 'tool-stream-final' = 'default';
    let turn = 0;
    const adapter = scriptedAdapter('api-tool-fixture', async function* (request) {
      const outputMode = nextModelOutput;
      nextModelOutput = 'default';
      if (outputMode === 'tool-stream') {
        nextModelOutput = 'tool-stream-final';
        yield { type: 'text', text: '我先查看工作区。' };
        yield { type: 'tool', id: 'api-echo-stream', name: 'todo', arguments: { items: [{ text: 'stream', status: 'pending' }] } };
      } else if (outputMode === 'tool-stream-final') {
        yield { type: 'text', text: '查看完成。' };
      } else if (outputMode === 'native-stream') {
        nativeStreamToolCounts.push(request.tools?.length ?? 0);
        yield { type: 'text', text: 'incremental ' };
        yield { type: 'text', text: 'reply' };
      } else if (turn++ === 0) {
        yield { type: 'tool', id: 'api-echo-1', name: 'todo', arguments: { items: [{ text: 'echoed by API', status: 'pending' }] } };
      } else {
        const result = request.messages.flatMap((message) => message.content)
          .find((part) => part.type === 'tool_result' && part.result.callId === 'api-echo-1');
        const output = result?.type === 'tool_result'
          ? result.result.content.filter((part) => part.type === 'text').map((part) => part.text).join('')
          : '';
        toolOutputs.push(output);
        yield { type: 'text', text: 'API final after tool: ' + output };
      }
      yield { type: 'usage', usage: fixtureUsage };
      yield { type: 'complete' };
    });
    gateway = await startGateway({
      config,
      logger: pino({ level: 'silent' }),
      authorizeAdministrator: (id) => { if (id !== 'admin' && id !== 'local-admin') throw new Error('not admin'); },
      adapterOverride: adapter,
    });
    const base = `http://127.0.0.1:${port}`;

    expect((await fetch(`${base}/api/bots`)).status).toBe(401);
    expect((await fetch(`${base}/api/bots`, { headers: { authorization: `Bearer ${approverKey}` } })).status).toBe(403);
    expect((await fetch(`${base}/v1/models`)).status).toBe(404);
    expect((await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: '{}' })).status).toBe(404);
    expect((await fetch(`${base}/api/bots`)).status).toBe(401);
    const headers = { authorization: `Bearer ${key}` };
    const botsResponse = await fetch(`${base}/api/bots`, { headers });
    expect(botsResponse.status).toBe(200);
    const bots = await botsResponse.json() as Array<Record<string, unknown>>;
    expect(bots.every(isPublicBot)).toBe(true);
    expect(bots.map((bot) => bot.id)).toEqual(['allowed-bot']);
    expect(bots[0]).toMatchObject({
      lastAssistantMessage: null,
      avatarType: 'star',
      avatarColor: '#5088ef',
    });
    expect(bots[0]).not.toHaveProperty('workspace_path');
    expect((await fetch(`${base}/api/bots/other-bot`, { headers })).status).toBe(404);
    expect((await fetch(`${base}/api/api-keys`, { headers })).status).toBe(404);
    expect((await fetch(`${base}/api/secrets`, { headers })).status).toBe(404);

    const admitted = await fetch(`${base}/api/bots/allowed-bot/messages`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': 'message-1' },
      body: JSON.stringify({ message: 'hello from the Client API', expectedHistoryRevision: 1 }),
    });
    expect(admitted.status).toBe(202);
    const admissionPayload: unknown = await admitted.json();
    expect(isRunReference(admissionPayload)).toBe(true);
    const ref = admissionPayload as { runId: string; status: string };
    expect(ref.status).toBe('queued');
    const replayAdmission = await fetch(`${base}/api/bots/allowed-bot/messages`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': 'message-1' },
      body: JSON.stringify({ message: 'hello from the Client API', expectedHistoryRevision: 1 }),
    });
    expect(replayAdmission.status).toBe(200);
    expect(await replayAdmission.json()).toMatchObject({ runId: ref.runId, replayed: true });

    const deadline = Date.now() + 5_000;
    let status = 'queued';
    while (Date.now() < deadline && status !== 'completed') {
      const response = await fetch(`${base}/api/runs/${ref.runId}`, { headers });
      status = String((await response.json() as { status: string }).status);
      if (status !== 'completed') await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(status).toBe('completed');
    expect(gateway.runtime.listMessages('allowed-bot').filter((message) =>
      message.role === 'user' && message.content === 'hello from the Client API')).toHaveLength(1);
    const runSummary: unknown = await fetch(`${base}/api/runs/${ref.runId}`, { headers }).then((response) => response.json());
    expect(isPublicRun(runSummary)).toBe(true);
    const publicMessages: unknown = await fetch(`${base}/api/bots/allowed-bot/messages`, { headers }).then((response) => response.json());
    expect(Array.isArray(publicMessages) && publicMessages.every(isPublicMessage)).toBe(true);
    expect(toolOutputs[0]).toContain('echoed by API');
    expect(gateway.runtime.listMessages('allowed-bot').some((message) => typeof message.content === 'string' && message.content.includes('API final after tool'))).toBe(true);
    const botAfterReply = await fetch(`${base}/api/bots/allowed-bot`, { headers }).then((response) => response.json()) as Record<string, unknown>;
    expect(botAfterReply.lastAssistantMessage).toMatch(/^API final after tool: .*echoed by API/);

    const nativeChat = await fetch(`${base}/api/bots/allowed-bot/chat`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'QorkBot native chat', requestId: 'native-chat-1' }),
    });
    expect(nativeChat.status).toBe(200);
    const nativeChatResult = await nativeChat.json() as { botId: string; runId: string; status: string; reply: string };
    expect(nativeChatResult).toMatchObject({ botId: 'allowed-bot', status: 'completed', reply: expect.stringContaining('API final after tool') });
    const nativeChatReplay = await fetch(`${base}/api/bots/allowed-bot/chat`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'QorkBot native chat', requestId: 'native-chat-1' }),
    });
    expect(nativeChatReplay.status).toBe(200);
    expect(await nativeChatReplay.json()).toMatchObject({ runId: nativeChatResult.runId, reply: nativeChatResult.reply });
    const nativeChatConflict = await fetch(`${base}/api/bots/allowed-bot/chat`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'different message', requestId: 'native-chat-1' }),
    });
    expect(nativeChatConflict.status).toBe(409);
    nextModelOutput = 'native-stream';
    const nativeStream = await fetch(`${base}/api/bots/allowed-bot/chat`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'QorkBot streamed chat', requestId: 'native-stream-1', stream: true }),
    });
    expect(nativeStream.headers.get('content-type')).toContain('text/event-stream');
    const nativeStreamText = await nativeStream.text();
    expect(nativeStreamText).toContain('event: reply.delta');
    expect(nativeStreamText).toContain('"text":"incremental "');
    expect(nativeStreamText).toContain('event: reply.completed');
    expect(nativeStreamText).toContain('"reply":"incremental reply"');

    expect(nativeStreamToolCounts).toEqual([1]);

    nextModelOutput = 'tool-stream';
    const segmentedResponse = await fetch(`${base}/api/bots/allowed-bot/chat`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ message: '分段回归', requestId: 'segmented-chat', stream: true }),
    });
    const frames = (await segmentedResponse.text()).split('\n\n').filter(Boolean).map((frame) => {
      const [event, data] = frame.split('\n');
      return { event: event?.slice(7), data: JSON.parse(data!.slice(6)) as Record<string, unknown> };
    });
    expect(frames.map((frame) => frame.event)).toEqual(['reply.delta', 'reply.segment', 'reply.tool', 'reply.delta', 'reply.completed']);
    expect(frames[1]?.data).toMatchObject({ text: '我先查看工作区。', toolNames: ['todo'] });
    expect(frames[2]?.data).toMatchObject({ name: 'todo', status: 'succeeded' });
    expect(frames[4]?.data).toMatchObject({ status: 'completed', reply: '查看完成。' });
    const runId = frames[4]!.data.runId;
    const reloaded = await fetch(`${base}/api/bots/allowed-bot/messages`, { headers }).then((r) => r.json()) as Array<Record<string, unknown>>;
    expect(reloaded.filter((m) => m.runId === runId && m.role === 'assistant').map((m) => [m.content, m.toolNames ?? []]))
      .toEqual([['我先查看工作区。', ['todo']], ['查看完成。', []]]);
    const recovered = await fetch(`${base}/api/bots/allowed-bot/chat-result/segmented-chat`, { headers });
    expect(await recovered.json()).toMatchObject({ runId, status: 'completed', reply: '查看完成。' });

    const beforeMixedAdmission = await fetch(`${base}/api/bots/allowed-bot`, { headers }).then((response) => response.json()) as { historyRevision: number };
    const [nativeAdmission, qorkbotChatAdmission] = await Promise.all([
      fetch(`${base}/api/bots/allowed-bot/messages`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': 'native-interleave-1' },
        body: JSON.stringify({ message: 'Native API simultaneous input', expectedHistoryRevision: beforeMixedAdmission.historyRevision }),
      }),
      fetch(`${base}/api/bots/allowed-bot/chat`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'QorkBot simultaneous input', requestId: 'native-chat-interleave-1' }),
      }),
    ]);
    expect(nativeAdmission.status).toBe(202);
    expect(qorkbotChatAdmission.status).toBe(200);
    const acceptedRunId = String((await qorkbotChatAdmission.json() as { runId: string }).runId);
    const mixedDeadline = Date.now() + 5_000;
    let mixedStatus = 'queued';
    while (Date.now() < mixedDeadline && mixedStatus !== 'completed') {
      mixedStatus = String((await fetch(`${base}/api/runs/${acceptedRunId}`, { headers }).then((response) => response.json()) as { status: string }).status);
      if (mixedStatus !== 'completed') await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(mixedStatus).toBe('completed');
    expect((await fetch(`${base}/api/bots/allowed-bot`, { headers }).then((response) => response.json()) as { historyRevision: number }).historyRevision)
      .toBe(beforeMixedAdmission.historyRevision + 4);
    const mixedMessages = await fetch(`${base}/api/bots/allowed-bot/messages`, { headers }).then((response) => response.json()) as Array<{ content: string }>;
    expect(mixedMessages.filter((message) => ['Native API simultaneous input', 'QorkBot simultaneous input'].includes(message.content))).toHaveLength(2);

    const expiredCursor = await fetch(`${base}/api/bots/allowed-bot/events`, { headers: { ...headers, 'last-event-id': '00000000-0000-4000-8000-000000000000:0' } });
    expect(expiredCursor.status).toBe(409);
    expect(await expiredCursor.json()).toMatchObject({ error: 'event_cursor_expired', dataEpoch: expect.any(String) });
    expect((await fetch(`${base}/api/bots/other-bot/events`, { headers })).status).toBe(404);

    const eventResponse = await fetch(`${base}/api/bots/allowed-bot/events`, { headers });
    expect(eventResponse.headers.get('content-type')).toContain('text/event-stream');
    const eventReader = eventResponse.body!.getReader(), decoder = new TextDecoder();
    let replayedEvents = '';
    while (!replayedEvents.includes('event: cursor')) {
      const chunk = await eventReader.read();
      if (chunk.done) break;
      replayedEvents += decoder.decode(chunk.value, { stream: true });
      if (replayedEvents.length > 100_000) throw new Error('SSE replay exceeded its test limit.');
    }
    expect(replayedEvents).toContain('event: run.admitted');
    expect(replayedEvents).toContain('event: model.response_committed');
    expect(replayedEvents).toContain('event: run.settled');
    const publicEventFrames = replayedEvents.split('\n\n')
      .filter((frame) => frame.includes('\ndata: ') && !frame.includes('event: cursor'));
    expect(publicEventFrames.length).toBeGreaterThan(0);
    for (const frame of publicEventFrames) {
      const eventName = /^event: (.+)$/m.exec(frame)?.[1];
      const eventId = /^id: ([0-9a-f-]{36}):(\d+)$/m.exec(frame);
      const eventData = /^data: (.+)$/m.exec(frame)?.[1];
      const payload: unknown = eventData ? JSON.parse(eventData) : undefined;
      expect(isPublicEvent(payload)).toBe(true);
      expect(eventName).toBe((payload as { type: string }).type);
      expect(eventId?.[1]).toBe((payload as { dataEpoch: string }).dataEpoch);
      expect(Number(eventId?.[2])).toBe((payload as { id: number }).id);
    }
    const resumeId = [...replayedEvents.matchAll(/^id: ([0-9a-f-]{36}:\d+)$/gm)].at(-1)?.[1];
    expect(resumeId).toBeTruthy();
    await eventReader.cancel();

    const resumed = await fetch(`${base}/api/bots/allowed-bot/events`, { headers: { ...headers, 'last-event-id': resumeId! } });
    const resumedReader = resumed.body!.getReader();
    const currentBot = await fetch(`${base}/api/bots/allowed-bot`, { headers }).then((response) => response.json()) as { historyRevision: number };
    const nextAdmission = await fetch(`${base}/api/bots/allowed-bot/messages`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': 'message-2' },
      body: JSON.stringify({ message: 'reconnected event', expectedHistoryRevision: currentBot.historyRevision }),
    });
    expect([200, 202]).toContain(nextAdmission.status);
    const nextRun = await nextAdmission.json() as { runId: string };
    let resumedEvents = '';
    const resumeDeadline = Date.now() + 2_000;
    while (Date.now() < resumeDeadline && !resumedEvents.includes('event: run.admitted')) {
      const item = await Promise.race([resumedReader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE did not wake after a committed event.')), 2_000))]);
      if (item.done) break;
      resumedEvents += decoder.decode(item.value, { stream: true });
    }
    expect(resumedEvents).toContain('event: run.admitted');
    expect(resumedEvents).toContain(nextRun.runId);
    expect(resumedEvents).not.toContain('API final after tool');
    await resumedReader.cancel();

    const resetStream = await fetch(`${base}/api/bots/allowed-bot/events`, { headers });
    const resetReader = resetStream.body!.getReader();
    let resetReplay = '';
    while (!resetReplay.includes('event: cursor')) {
      const item = await resetReader.read();
      if (item.done) break;
      resetReplay += decoder.decode(item.value, { stream: true });
    }
    const epochMutator = await GatewayStore.open(dataDir);
    const rotatedEpoch = epochMutator.rotateDataEpoch();
    epochMutator.close();
    const beforeEpochWake = await fetch(`${base}/api/bots/allowed-bot`, { headers }).then((response) => response.json()) as { historyRevision: number };
    const epochWake = await fetch(`${base}/api/bots/allowed-bot/messages`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': 'message-after-epoch-rotation' },
      body: JSON.stringify({ message: 'wake the reset stream', expectedHistoryRevision: beforeEpochWake.historyRevision }),
    });
    expect([200, 202]).toContain(epochWake.status);
    let resetNotice = '';
    const resetDeadline = Date.now() + 2_000;
    while (Date.now() < resetDeadline && !resetNotice.includes('event: reset')) {
      const item = await readWithTimeout(resetReader.read(), 2_000, 'SSE did not reset after data epoch rotation.');
      if (item.done) break;
      resetNotice += decoder.decode(item.value, { stream: true });
    }
    expect(resetNotice).toContain('event: reset');
    expect(resetNotice).toContain(rotatedEpoch);
    expect(resetNotice).not.toContain('event: run.admitted');
    await resetReader.cancel();
    const staleEpochCursor = await fetch(`${base}/api/bots/allowed-bot/events`, { headers: { ...headers, 'last-event-id': resumeId! } });
    expect(staleEpochCursor.status).toBe(409);
    expect(await staleEpochCursor.json()).toMatchObject({ error: 'event_cursor_expired', dataEpoch: rotatedEpoch });

    const retentionFloorStore = await GatewayStore.open(dataDir);
    retentionFloorStore.transaction((db) => db.prepare(`INSERT INTO system_state(state_key,value,updated_at) VALUES ('event_retention_floor','1',?)
      ON CONFLICT(state_key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`).run(Date.now()));
    retentionFloorStore.close();
    const expiredRetentionCursor = await fetch(`${base}/api/bots/allowed-bot/events`, {
      headers: { ...headers, 'last-event-id': `${rotatedEpoch}:0` },
    });
    expect(expiredRetentionCursor.status).toBe(409);
    expect(await expiredRetentionCursor.json()).toMatchObject({ error: 'event_cursor_expired', dataEpoch: rotatedEpoch, retentionFloor: 1 });

    const streamFloorStore = await GatewayStore.open(dataDir);
    const streamFloor = streamFloorStore.read((db) => Number(db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM events').get()?.id ?? 0));
    streamFloorStore.transaction((db) => db.prepare(`INSERT INTO system_state(state_key,value,updated_at) VALUES ('event_retention_floor',?,?)
      ON CONFLICT(state_key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`).run(JSON.stringify(streamFloor), Date.now()));
    streamFloorStore.close();
    const floorReplayResponse = await fetch(`${base}/api/bots/allowed-bot/events`, { headers });
    const floorReplayReader = floorReplayResponse.body!.getReader();
    let floorReplayFrames = '';
    const floorReplayDeadline = Date.now() + 2_000;
    while (Date.now() < floorReplayDeadline && !floorReplayFrames.includes(`eventId":${streamFloor}`)) {
      const item = await readWithTimeout(floorReplayReader.read(), 2_000, 'Cursorless SSE replay did not advance to the retention floor.');
      if (item.done) break;
      floorReplayFrames += decoder.decode(item.value, { stream: true });
    }
    expect(floorReplayFrames).toContain(`eventId":${streamFloor}`);
    await floorReplayReader.cancel();

    const backlogStore = await GatewayStore.open(dataDir);
    const backlogEpoch = backlogStore.getDataEpoch();
    const beforeBacklog = backlogStore.read((db) => Number(db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM events').get()?.id ?? 0));
    backlogStore.transaction((db) => {
      const event = db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES ('allowed-bot',NULL,'bot.created',?,?)");
      for (let marker = 0; marker < 256; marker++) {
        event.run(JSON.stringify({ marker, blob: 'x'.repeat(48_000) }), Date.now());
      }
    });
    backlogStore.close();
    const slowResponse = await fetch(`${base}/api/bots/allowed-bot/events`, {
      headers: { ...headers, 'last-event-id': `${backlogEpoch}:${beforeBacklog}` },
    });
    const slowReader = slowResponse.body!.getReader();
    let latestBacklogCursor: string | undefined;
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      let slowReplay = '';
      const slowDeadline = Date.now() + 10_000;
      const hasFullBacklog = () => [...slowReplay.matchAll(/"marker":\d+/g)].length >= 256
        && [...slowReplay.matchAll(/event: cursor/g)].length >= 2;
      while (Date.now() < slowDeadline && !hasFullBacklog()) {
        const item = await readWithTimeout(slowReader.read(), 10_000, 'Backpressured SSE replay did not drain.');
        if (item.done) break;
        slowReplay += decoder.decode(item.value, { stream: true });
      }
      const replayedMarkers = [...slowReplay.matchAll(/"marker":(\d+)/g)].map((match) => Number(match[1]));
      expect(replayedMarkers).toEqual(Array.from({ length: 256 }, (_, marker) => marker));
      expect(slowReplay).toContain('event: cursor');
      latestBacklogCursor = [...slowReplay.matchAll(/^id: ([0-9a-f-]{36}:\d+)$/gm)].at(-1)?.[1];
      expect(latestBacklogCursor).toBeTruthy();
    } finally {
      await slowReader.cancel().catch(() => undefined);
    }

    const limitedStreams = await Promise.all(Array.from({ length: 4 }, () => fetch(`${base}/api/bots/allowed-bot/events`, { headers })));
    try {
      expect(limitedStreams.map((response) => response.status)).toEqual([200, 200, 200, 200]);
      const overLimit = await fetch(`${base}/api/bots/allowed-bot/events`, { headers });
      expect(overLimit.status).toBe(429);
      expect(await overLimit.json()).toEqual({ error: 'event_stream_limit_reached' });
    } finally {
      await Promise.all(limitedStreams.map((response) => response.body?.cancel().catch(() => undefined)));
    }

    const globalStreams = await Promise.all(Array.from({ length: 128 }, (_, index) => {
      const clientKey = `global-stream-client-${Math.floor(index / 4)}-key-material-long-enough`;
      return fetch(`${base}/api/bots/allowed-bot/events`, {
        headers: { authorization: `Bearer ${clientKey}`, 'last-event-id': latestBacklogCursor! },
      });
    }));
    try {
      expect(globalStreams.map((response) => response.status).filter((status) => status !== 200)).toEqual([]);
      const overGlobalLimit = await fetch(`${base}/api/bots/allowed-bot/events`, {
        headers: { ...headers, 'last-event-id': latestBacklogCursor! },
      });
      expect(overGlobalLimit.status).toBe(429);
      expect(await overGlobalLimit.json()).toEqual({ error: 'event_stream_limit_reached' });
    } finally {
      await Promise.all(globalStreams.map((response) => response.body?.cancel().catch(() => undefined)));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    const afterGlobalRelease = await fetch(`${base}/api/bots/allowed-bot/events`, {
      headers: { ...headers, 'last-event-id': latestBacklogCursor! },
    });
    expect(afterGlobalRelease.status).toBe(200);
    await afterGlobalRelease.body?.cancel().catch(() => undefined);

    const replay = await fetch(`${base}/api/bots/allowed-bot/messages`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': 'message-1' },
      body: JSON.stringify({ message: 'hello from the Client API', expectedHistoryRevision: 1 }),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ runId: ref.runId, replayed: true });

    const revokedStream = await fetch(`${base}/api/bots/allowed-bot/events`, { headers });
    const revokedReader = revokedStream.body!.getReader();
    let initialReplay = '';
    while (!initialReplay.includes('event: cursor')) {
      const item = await revokedReader.read();
      if (item.done) break;
      initialReplay += decoder.decode(item.value, { stream: true });
    }
    const revoked = await adminRequest(gateway.adminSocketPath, { method: 'DELETE', path: '/api/api-keys/client-key' });
    expect(revoked).toMatchObject({ ok: true, result: { apiKeyId: 'client-key', status: 'revoked' } });
    expect((await fetch(`${base}/api/bots/allowed-bot`, { headers })).status).toBe(401);

    const replacementHeaders = { authorization: `Bearer ${replacementKey}` };
    const latestBot = await fetch(`${base}/api/bots/allowed-bot`, { headers: replacementHeaders }).then((response) => response.json()) as { historyRevision: number };
    const wake = await fetch(`${base}/api/bots/allowed-bot/messages`, {
      method: 'POST',
      headers: { ...replacementHeaders, 'content-type': 'application/json', 'idempotency-key': 'message-after-revoke' },
      body: JSON.stringify({ message: 'event wake after revoke', expectedHistoryRevision: latestBot.historyRevision }),
    });
    expect([200, 202]).toContain(wake.status);
    const wakeRun = await wake.json() as { runId: string };
    let revokedNotice = '';
    const revokeDeadline = Date.now() + 2_000;
    while (Date.now() < revokeDeadline && !revokedNotice.includes('event: authorization_revoked')) {
      const item = await Promise.race([revokedReader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE did not close after access revocation.')), 2_000))]);
      if (item.done) break;
      revokedNotice += decoder.decode(item.value, { stream: true });
    }
    expect(revokedNotice).toContain('event: authorization_revoked');
    expect(revokedNotice).not.toContain(wakeRun.runId);
    await revokedReader.cancel();

    // Rotate after a real backpressured write, before the next row or batch cursor.
    const raceStore = await GatewayStore.open(dataDir);
    const originalWrite = ServerResponse.prototype.write;
    try {
      for (const count of [2, 1]) {
        const epoch = raceStore.getDataEpoch();
        const start = raceStore.transaction((db) => {
          const insert = db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES ('allowed-bot',NULL,'bot.created',?,?)");
          const first = insert.run(JSON.stringify({ raceMarker: 'first', blob: 'z'.repeat(262144) }), Date.now());
          if (count === 2) insert.run(JSON.stringify({ raceMarker: 'stale' }), Date.now());
          return Number(first.lastInsertRowid) - 1;
        });
        let changedEpoch: string | undefined;
        ServerResponse.prototype.write = function (this: ServerResponse, ...args: Parameters<typeof originalWrite>) {
          const ready = originalWrite.apply(this, args);
          if (!ready && !changedEpoch && String(args[0]).includes('"raceMarker":"first"')) {
            changedEpoch = raceStore.rotateDataEpoch();
          }
          return ready;
        } as typeof originalWrite;
        const race = await fetch(`${base}/api/bots/allowed-bot/events`, {
          headers: { ...replacementHeaders, 'last-event-id': `${epoch}:${start}` },
          signal: AbortSignal.timeout(5000),
        });
        expect(race.status).toBe(200);
        const frames = await race.text();
        expect(changedEpoch).toBeTruthy();
        expect(frames).toContain('"raceMarker":"first"');
        expect(frames).not.toContain('"raceMarker":"stale"');
        expect(frames).not.toContain('event: cursor');
        expect(frames).toContain('event: reset');
        expect(frames).toContain(changedEpoch!);
      }
    } finally {
      ServerResponse.prototype.write = originalWrite;
      raceStore.close();
    }

    const shutdownStream = await fetch(`${base}/api/bots/allowed-bot/events`, { headers: replacementHeaders });
    const shutdownReader = shutdownStream.body!.getReader();
    let shutdownReplay = '';
    while (!shutdownReplay.includes('event: cursor')) {
      const item = await shutdownReader.read();
      if (item.done) break;
      shutdownReplay += decoder.decode(item.value, { stream: true });
    }
    expect(shutdownReplay).toContain('event: cursor');
    await gateway.stop();
    gateway = undefined;
    let shutdownClosed = false;
    while (!shutdownClosed) {
      shutdownClosed = await readWithTimeout(
        shutdownReader.read().then((item) => item.done, () => true),
        2_000,
        'Gateway shutdown left the SSE connection open.',
      );
    }
  }, 60_000);
});

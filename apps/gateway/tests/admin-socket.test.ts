import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readBackupMaintenanceIntent } from '../src/modules/ops/backup.js';
import { readFile, link, mkdtemp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, generateKeyPairSync, randomUUID, sign as signBytes } from 'node:crypto';
import { createConnection } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import pino from 'pino';
import { DatabaseSync } from 'node:sqlite';
import type { GatewayConfig } from '../src/config.js';
import { startGateway, type GatewayHandle } from '../src/kernel/gateway.js';
import { verifyBackupManifest } from '../src/modules/ops/backup-manifest.js';
import { persistRestoreState } from '../src/modules/ops/restore-state.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { ExecutionReceiptSpool } from '../src/modules/execution/receipt-spool.js';
import type { DurableExecutionRecoveryHandoff } from '../src/modules/execution/receipt-spool.js';
import { createReadOnlySandboxProfile } from '../src/modules/execution/sandbox-profile.js';
import { beginExecutionPreparation, consumeLaunchAuthorization, issueLaunchAuthorization, markExecutionPrepared, recordSupervisorEvidence, registerExecutionAnchor } from '../src/modules/execution/registry.js';
import { BOT_PROFILE_FILE_NAMES } from '../src/modules/workspace/bot-workspace.js';

let dataDir: string;
let gateway: GatewayHandle | undefined;
let backupPath: string | undefined;

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-admin-')); });
afterEach(async () => {
  await gateway?.stop();
  gateway = undefined;
  if (backupPath) await rm(backupPath, { recursive: true, force: true });
  backupPath = undefined;
  await rm(dataDir, { recursive: true, force: true });
});

async function availablePort(): Promise<number> {
  const { createServer } = await import('node:net');
  const server = createServer();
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
    socket.once('connect', () => socket.end(`${JSON.stringify(request)}\n`));
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { output += chunk; });
    socket.once('error', reject);
    socket.once('end', () => {
      try { resolve(JSON.parse(output.trim()) as Record<string, unknown>); }
      catch { reject(new Error('Invalid Admin Socket reply: ' + output)); }
    });
  });
}

describe('A6 local Admin Unix Socket', () => {
  it('creates, chats, deletes and reuses a retained workspace without sharing Bot history', async () => {
    const port = await availablePort();
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent', default_provider: 'mock',
      providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const socket = gateway.adminSocketPath;
    const workspace = join(dataDir, 'workspaces', 'new', 'workspace');
    const create = (id: string, path = workspace) => adminRequest(socket, { method: 'POST', path: '/api/bots',
      body: { id, name: id, workspacePath: path, model: 'default' } });
    expect(await create('first')).toMatchObject({ ok: true, result: { id: 'first', workspacePath: workspace } });
    expect((await stat(workspace)).isDirectory()).toBe(true);
    expect((await readdir(workspace)).sort()).toEqual(['workspace', ...BOT_PROFILE_FILE_NAMES].sort());
    expect((await stat(join(workspace, 'workspace'))).isDirectory()).toBe(true);
    expect((await readdir(join(workspace, 'workspace')))).toEqual([]);
    for (const name of BOT_PROFILE_FILE_NAMES) {
      expect((await readFile(join(workspace, name), 'utf8')).trim()).not.toBe('');
    }
    await writeFile(join(workspace, 'keep.txt'), 'retained');
    await writeFile(join(workspace, 'AGENTS.md'), 'Retained Bot collaboration rules.');
    expect(await create('duplicate')).toMatchObject({ ok: false, error: 'workspace_in_use' });
    const issue = await adminRequest(socket, { method: 'POST', path: '/api/api-keys',
      body: { name: 'lifecycle', roles: ['client'], botIds: [], allBots: true } });
    const headers = { authorization: `Bearer ${(issue.result as { apiKey: string }).apiKey}`, 'content-type': 'application/json' };
    const base = `http://127.0.0.1:${port}`;
    const chat = await fetch(`${base}/api/bots/first/chat`, { method: 'POST', headers,
      body: JSON.stringify({ message: 'first conversation', requestId: 'first-chat', stream: true }) });
    expect(await chat.text()).toContain('event: reply.completed');
    const firstHistory = await (await fetch(`${base}/api/bots/first/messages`, { headers })).json() as unknown[];
    expect(firstHistory.length).toBeGreaterThan(0);
    expect(await adminRequest(socket, { method: 'DELETE', path: '/api/bots/first' })).toMatchObject({ ok: true, result: { deleted: true } });
    expect(await adminRequest(socket, { method: 'DELETE', path: '/api/bots/first' })).toMatchObject({ ok: true });
    expect((await fetch(`${base}/api/bots/first`, { headers })).status).toBe(404);
    expect(await create('second')).toMatchObject({ ok: true, result: { id: 'second', workspacePath: workspace } });
    expect(await readFile(join(workspace, 'keep.txt'), 'utf8')).toBe('retained');
    expect(await readFile(join(workspace, 'AGENTS.md'), 'utf8')).toBe('Retained Bot collaboration rules.');
    expect(await (await fetch(`${base}/api/bots/second/messages`, { headers })).json()).toEqual([]);
    const secondChat = await fetch(`${base}/api/bots/second/chat`, { method: 'POST', headers,
      body: JSON.stringify({ message: 'second conversation', requestId: 'second-chat' }) });
    expect(await secondChat.json()).toMatchObject({ status: 'completed', reply: expect.stringContaining('second conversation') });
    const other = join(dataDir, 'workspaces', 'other');
    expect(await create('third', other)).toMatchObject({ ok: true });
    expect((await readdir(other)).sort()).toEqual(['workspace', ...BOT_PROFILE_FILE_NAMES].sort());
    expect(await adminRequest(socket, { method: 'PATCH', path: '/api/bots/third',
      body: { expectedConfigRevision: 1, update: { workspacePath: workspace } } })).toMatchObject({ ok: false, error: 'workspace_in_use' });
  }, 30_000);

  it('publishes permission tools and applies versioned default permissions only to new Bots', async () => {
    const port = await availablePort();
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent',
      default_provider: 'mock',
      providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const socketPath = gateway.adminSocketPath;

    const catalog = await adminRequest(socketPath, { method: 'GET', path: '/api/permission-tools' });
    expect(catalog).toMatchObject({ ok: true, result: { executionProfile: 'control_plane_only' } });
    const tools = (catalog.result as { tools: Array<{ name: string; kind: string }> }).tools;
    expect(tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'shell', kind: 'plugin' }),
      expect.objectContaining({ name: 'memory_read', kind: 'plugin' }),
      expect.objectContaining({ name: 'web.fetch', kind: 'plugin' }),
      expect.objectContaining({ name: 'plugins', kind: 'capability' }),
    ]));

    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/permission-defaults' }))
      .toMatchObject({ ok: true, result: { revision: 0, profile: {} } });
    const firstProfile = { tools: { todo: true }, askTools: { 'web.fetch': true } };
    expect(await adminRequest(socketPath, {
      method: 'PATCH',
      path: '/api/permission-defaults',
      body: { expectedRevision: 0, profile: firstProfile },
    })).toMatchObject({ ok: true, result: { revision: 1, profile: firstProfile } });
    expect(await adminRequest(socketPath, {
      method: 'PATCH',
      path: '/api/permission-defaults',
      body: { expectedRevision: 0, profile: {} },
    })).toMatchObject({ ok: false, error: 'conflict' });

    const inherited = await adminRequest(socketPath, {
      method: 'POST',
      path: '/api/bots',
      body: { id: 'inherited-permissions', name: 'Inherited', workspacePath: join(dataDir, 'workspaces', 'inherited'), model: 'default' },
    });
    expect(inherited.ok).toBe(true);
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/bots/inherited-permissions/permissions' }))
      .toMatchObject({ ok: true, result: { version: 1, profile: firstProfile } });

    const secondProfile = { tools: {}, askTools: { memory_read: true } };
    expect(await adminRequest(socketPath, {
      method: 'PATCH',
      path: '/api/permission-defaults',
      body: { expectedRevision: 1, profile: secondProfile },
    })).toMatchObject({ ok: true, result: { revision: 2, profile: secondProfile } });
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/bots/inherited-permissions/permissions' }))
      .toMatchObject({ ok: true, result: { version: 1, profile: firstProfile } });

    const explicitProfile = { tools: { 'mock.echo': true}, askTools: {} };
    const explicit = await adminRequest(socketPath, {
      method: 'POST',
      path: '/api/bots',
      body: {
        id: 'explicit-permissions',
        name: 'Explicit',
        workspacePath: join(dataDir, 'workspaces', 'explicit'),
        model: 'default',
        permissionProfile: explicitProfile,
      },
    });
    expect(explicit.ok).toBe(true);
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/bots/explicit-permissions/permissions' }))
      .toMatchObject({ ok: true, result: { version: 1, profile: explicitProfile } });
  }, 20_000);

  it('exposes web-search plugin settings through its plugin API', async () => {
    const port = await availablePort();
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent',
      default_provider: 'mock',
      providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const socketPath = gateway.adminSocketPath;
    const allEnabled = {
      baidu: true,
      bing: true,
      '360': true,
      google: true,
      yahoo: true,
      duckduckgo: true,
    };

    expect(await adminRequest(socketPath, {
      method: 'GET',
      path: '/api/plugins/web-search/settings',
    })).toMatchObject({ ok: true, result: { revision: 0, engines: allEnabled } });

    const nextEngines = { ...allEnabled, baidu: false, google: false };
    expect(await adminRequest(socketPath, {
      method: 'PATCH',
      path: '/api/plugins/web-search/settings',
      body: { expectedRevision: 0, engines: nextEngines },
    })).toMatchObject({ ok: true, result: { revision: 1, engines: nextEngines } });

    expect(await adminRequest(socketPath, {
      method: 'PATCH',
      path: '/api/plugins/web-search/settings',
      body: { expectedRevision: 0, engines: allEnabled },
    })).toMatchObject({ ok: false, error: 'conflict' });

    await gateway.stop();
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    expect(await adminRequest(gateway.adminSocketPath, {
      method: 'GET',
      path: '/api/plugins/web-search/settings',
    })).toMatchObject({ ok: true, result: { revision: 1, engines: nextEngines } });
  }, 20_000);

  it('clears only a confirmed paused Bot workspace', async () => {
    const workspace = await mkdtemp(join(homedir(), '.qorkbot-clear-test-'));
    try {
      const config: GatewayConfig = {
        server: { host: '127.0.0.1', port: await availablePort() }, dataDir, logLevel: 'silent',
        default_provider:'mock', providers:{mock:{api_mode:'mock',models:{default:{}},default_model:'default',models_discovered:false,priority:100}}, tools: { mode: 'mock' },
      };
      gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
      const socketPath = gateway.adminSocketPath;
      const created = await adminRequest(socketPath, { method: 'POST', path: '/api/bots', body: { id: 'clear-test', name: 'Clear', workspacePath: workspace, model: 'default' } });
      expect(created.ok).toBe(true);
      const revision = (created.result as { configRevision: number }).configRevision;
      const clear = { method: 'POST', path: '/api/bots/clear-test/workspace/clear', body: { confirmPath: workspace, expectedConfigRevision: revision } };
      await writeFile(join(workspace, 'workspace', 'file.txt'), 'test');
      expect(await adminRequest(socketPath, clear)).toMatchObject({ ok: false, error: 'workspace_requires_paused_bot' });
      expect((await adminRequest(socketPath, { method: 'POST', path: '/api/bots/clear-test/pause', body: {} })).ok).toBe(true);
      expect(await adminRequest(socketPath, { ...clear, body: { ...clear.body, confirmPath: '/' } })).toMatchObject({ ok: false, error: 'workspace_confirmation_conflict' });
      expect(await adminRequest(socketPath, clear)).toMatchObject({ ok: true, result: { cleared: true, entries: 1 } });
      expect((await readdir(join(workspace, 'workspace')))).toEqual([]);
      expect((await readdir(workspace)).sort()).toEqual(['workspace', ...BOT_PROFILE_FILE_NAMES].sort());
    } finally { await rm(workspace, { recursive: true, force: true }); }
  });
  it('lists unresolved Receipt temps and quarantines one by digest with an audit trail', async () => {
    const receiptDirectory = join(dataDir, 'execution', 'receipts');
    await mkdir(receiptDirectory, { recursive: true, mode: 0o700 });
    const executionId = 'admin-quarantine-receipt-temp';
    const fileHash = createHash('sha256').update(executionId).digest('hex');
    const tempName = `.${fileHash}.receipt.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.tmp`;
    const content = '{"truncated":';
    await writeFile(join(receiptDirectory, tempName), content, { mode: 0o600 });
    const port = await availablePort();
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent',
      default_provider: 'mock', providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const socketPath = gateway.adminSocketPath;
    const digest = createHash('sha256').update(content).digest('hex');
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/ops/receipt-spool/unresolved-temporaries' }))
      .toMatchObject({ ok: true, result: [{ sha256: digest, bytes: Buffer.byteLength(content), reason: 'invalid_receipt' }] });
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/ops/receipt-spool/unresolved-temporaries/quarantine', body: { sha256: digest, reason: 'Preserve the damaged receipt for administrator review.' },
    })).toMatchObject({ ok: true, result: { sha256: digest, bytes: Buffer.byteLength(content) } });
    expect(await readdir(receiptDirectory)).toEqual(['quarantine']);
    expect(await readFile(join(receiptDirectory, 'quarantine', `${digest}.receipt-temp`), 'utf8')).toBe(content);
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/ops/receipt-spool/quarantined-temporaries' }))
      .toMatchObject({ ok: true, result: [{ sha256: digest, bytes: Buffer.byteLength(content) }] });
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/ops/receipt-spool/quarantined-temporaries/discard',
      body: { sha256: digest, reason: 'Reviewed and archived the damaged receipt evidence.' },
    })).toMatchObject({ ok: true, result: { sha256: digest, bytes: Buffer.byteLength(content) } });
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/ops/receipt-spool/quarantined-temporaries' }))
      .toMatchObject({ ok: true, result: [] });
    expect(await readdir(join(receiptDirectory, 'quarantine'))).toEqual([]);

    await gateway.stop();
    gateway = undefined;
    const store = await GatewayStore.open(dataDir);
    try {
      const audit = store.read((database) => database.prepare(`SELECT decision,payload FROM audit_log
        WHERE action='receipt_spool.temporary.quarantine' ORDER BY id`).all()) as Array<{ decision: string; payload: string }>;
      expect(audit.map((entry) => entry.decision)).toEqual(['requested', 'allow']);
      expect(JSON.parse(audit[1]!.payload)).toMatchObject({ sha256: digest, bytes: Buffer.byteLength(content), reason: 'Preserve the damaged receipt for administrator review.' });
      const discardAudit = store.read((database) => database.prepare(`SELECT decision,payload FROM audit_log
        WHERE action='receipt_spool.temporary.discard' ORDER BY id`).all()) as Array<{ decision: string; payload: string }>;
      expect(discardAudit.map((entry) => entry.decision)).toEqual(['requested', 'allow']);
      expect(JSON.parse(discardAudit[1]!.payload)).toMatchObject({ sha256: digest, bytes: Buffer.byteLength(content), reason: 'Reviewed and archived the damaged receipt evidence.' });
    } finally { store.close(); }
  });

  it('lists, quarantines, and audits disposal of malformed final Receipts by digest', async () => {
    const receiptDirectory = join(dataDir, 'execution', 'receipts');
    await mkdir(receiptDirectory, { recursive: true, mode: 0o700 });
    const content = '{malformed-final-receipt';
    const digest = createHash('sha256').update(content).digest('hex');
    const source = join(receiptDirectory, 'damaged.receipt');
    await writeFile(source, content, { mode: 0o600 });
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port: await availablePort() }, dataDir, logLevel: 'silent',
      default_provider: 'mock', providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const socketPath = gateway.adminSocketPath;
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/ops/receipt-spool/unresolved-final' }))
      .toMatchObject({ ok: true, result: [{ sha256: digest, bytes: Buffer.byteLength(content), reason: 'invalid_receipt' }] });
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/ops/receipt-spool/unresolved-final/quarantine',
      body: { sha256: digest, reason: 'Preserve the malformed final Receipt for administrator review.' },
    })).toMatchObject({ ok: true, result: { sha256: digest, bytes: Buffer.byteLength(content) } });
    await expect(stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(receiptDirectory, 'quarantine', `${digest}.receipt-final`), 'utf8')).toBe(content);
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/ops/receipt-spool/quarantined-final' }))
      .toMatchObject({ ok: true, result: [{ sha256: digest, bytes: Buffer.byteLength(content) }] });
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/ops/receipt-spool/quarantined-final/discard',
      body: { sha256: digest, reason: 'Reviewed and archived the malformed final Receipt evidence.' },
    })).toMatchObject({ ok: true, result: { sha256: digest, bytes: Buffer.byteLength(content) } });
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/ops/receipt-spool/quarantined-final' }))
      .toMatchObject({ ok: true, result: [] });
    await gateway.stop();
    gateway = undefined;
    const store = await GatewayStore.open(dataDir);
    try {
      for (const [action, reason] of [
        ['receipt_spool.final.quarantine', 'Preserve the malformed final Receipt for administrator review.'],
        ['receipt_spool.final.discard', 'Reviewed and archived the malformed final Receipt evidence.'],
      ]) {
        const audit = store.read((database) => database.prepare('SELECT decision,payload FROM audit_log WHERE action=? ORDER BY id')
          .all(action) as Array<{ decision: string; payload: string }>);
        expect(audit.map((entry) => entry.decision)).toEqual(['requested', 'allow']);
        expect(JSON.parse(audit[1]!.payload)).toMatchObject({ sha256: digest, bytes: Buffer.byteLength(content), reason });
      }
    } finally { store.close(); }
  });

  it('requires verified launch and resource closure for audited Recovery Review abandonment', async () => {
    const port = await availablePort();
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent',
      default_provider: 'mock', providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    };
    const now = Date.now();
    const store = await GatewayStore.open(dataDir);
    store.transaction((database) => {
      for (const [botId, profileId, runId] of [['review-bot','review-profile','review-run'], ['clear-review-bot','clear-review-profile','clear-review-run'], ['open-execution-bot','open-execution-profile','open-execution-run']]) {
        database.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,current_permission_profile_id,created_at,updated_at)
          VALUES (?,'Review Bot','enabled',?,'default',?,?,?)`).run(botId, join(dataDir, botId), profileId, now, now);
        database.prepare('INSERT INTO permission_profiles(id,bot_id,version,profile,created_at) VALUES (?,?,1,\'{}\',?)').run(profileId, botId, now);
        database.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,created_at,updated_at)
          VALUES (?,?,?,1,1,'manual_review','interactive','{}',?,?)`).run(runId, botId, profileId, now, now);
      }
      database.prepare(`INSERT INTO recovery_reviews(id,bot_id,run_id,status,reason_code,execution_id,details_json,opened_at,updated_at)
        VALUES ('review-1','review-bot','review-run','open','execution_outcome_unresolved','missing-execution','{}',?,?)`).run(now, now);
      database.prepare(`INSERT INTO recovery_reviews(id,bot_id,run_id,status,reason_code,details_json,opened_at,updated_at)
        VALUES ('review-2','clear-review-bot','clear-review-run','open','execution_outcome_unresolved','{}',?,?)`).run(now, now);
      database.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,created_at)
        VALUES ('open-execution-invocation','open-execution-run',1,'mock','default','completed','succeeded','reported',?,'{}',?)`).run('a'.repeat(64), now);
      database.prepare(`INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,ordinal,tool_name,arguments,request_digest,status,idempotency_class,created_at,updated_at)
        VALUES ('open-execution-tool','open-execution-bot','open-execution-run','open-execution-invocation',1,'mock.echo','{}',?,'manual_review','read_only',?,?)`).run('b'.repeat(64), now, now);
      const launchAuthorization = {
        version: 1, executionId: 'open-execution', requestId: 'open-execution-request', status: 'pending',
        requestDigest: 'b'.repeat(64), permissionDigest: 'c'.repeat(64), sandboxProfileDigest: 'd'.repeat(64),
        latestStartAt: now + 1_000, executionDeadlineAt: now + 2_000, workerIdentity: 'worker-fixture',
      };
      database.prepare(`INSERT INTO execution_instances(id,bot_id,tool_call_id,request_id,purpose,attempt_ordinal,permission_profile_id,
        effective_profile,effective_profile_digest,anchor_identity,anchor_key,launch_status,launch_authorization,lifecycle_status,
        start_status,process_status,outcome,effect_status,content_trust,provenance,registered_at,preparation_started_at)
        VALUES ('open-execution','open-execution-bot','open-execution-tool','open-execution-request','tool_attempt',1,'open-execution-profile',
          '{}',?,'{"workerIdentity":"worker-fixture"}','open-execution-resource','pending',?,'registered','not_started','not_applicable',
          'pending','none','trusted','[]',?,?)`).run('e'.repeat(64), JSON.stringify(launchAuthorization), now, now);
      database.prepare(`INSERT INTO recovery_reviews(id,bot_id,run_id,status,reason_code,execution_id,details_json,opened_at,updated_at)
        VALUES ('review-3','open-execution-bot','open-execution-run','open','execution_outcome_unresolved','open-execution','{}',?,?)`).run(now, now);
    });
    store.close();
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });

    const socketPath = gateway.adminSocketPath;
    expect(await adminRequest(socketPath, { method: 'POST', path: '/api/ops/recovery/reviews/review-1/abandon', body: { reason: 'accept unknown effect' } }))
      .toMatchObject({ ok: false, error: 'execution_closure_unverified' });
    expect(await adminRequest(socketPath, { method: 'POST', path: '/api/ops/recovery/reviews/review-1/abandon', body: { reason: 'short' } }))
      .toMatchObject({ ok: false, error: 'invalid_recovery_abandonment' });
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/ops/recovery/reviews/review-1/reconcile',
      body: { reason: 'Reconcile against the durable recovery evidence.' },
    })).toMatchObject({ ok: true, result: { status: 'manual_review', reviewId: 'review-1', evidenceCount: 0 } });
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/ops/recovery/reviews/review-3/abandon', body: { reason: 'try to abandon while launch is still open' },
    })).toMatchObject({ ok: false, error: 'execution_closure_unverified' });

    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/ops/recovery/reviews/review-2/abandon', body: { reason: 'accept unknown effect after checking no execution was registered' },
    })).toMatchObject({ ok: true, result: {
      reviewId: 'review-2', runId: 'clear-review-run', status: 'abandoned', executionIds: [],
      acceptedUnknownBusinessImpact: true, unresolvedExternalEffectsRequireOperatorReview: true,
    } });

    await gateway.stop();
    gateway = undefined;
    const verificationStore = await GatewayStore.open(dataDir);
    try {
      expect(verificationStore.read((database) => database.prepare('SELECT status FROM runs WHERE id=?').get('clear-review-run')?.status)).toBe('abandoned');
      expect(verificationStore.read((database) => database.prepare('SELECT status,resolved_at FROM recovery_reviews WHERE id=?').get('review-2')))
        .toMatchObject({ status: 'abandoned' });
      expect(verificationStore.read((database) => database.prepare('SELECT active_run_id FROM bots WHERE id=?').get('clear-review-bot')?.active_run_id)).toBeNull();
      expect(verificationStore.read((database) => database.prepare("SELECT action,decision,payload FROM audit_log WHERE action='recovery.review_abandon'").get()))
        .toMatchObject({ action: 'recovery.review_abandon', decision: 'allow' });
    } finally { verificationStore.close(); }
  });

  it('imports and adopts a signed Worker handoff through the Admin Socket before resuming its Run', async () => {
    const port = await availablePort();
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent',
      default_provider: 'mock', providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    };
    const botId = 'handoff-review-bot';
    const profileId = 'handoff-review-profile';
    const runId = 'handoff-review-run';
    const toolCallId = 'handoff-review-tool';
    const executionId = 'handoff-review-execution';
    const resourceGroupKey = 'handoff-review-resource';
    const now = Date.now();
    const permissionDigest = 'a'.repeat(64);
    const requestDigest = 'd'.repeat(64);
    const profile = createReadOnlySandboxProfile();
    const signer = generateKeyPairSync('ed25519');
    const supervisorPublicKey = signer.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const workspacePath = join(dataDir, 'handoff-workspace');
    await mkdir(workspacePath, { recursive: true });
    const store = await GatewayStore.open(dataDir);
    store.transaction((database) => {
      database.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,current_permission_profile_id,created_at,updated_at)
        VALUES (?,'Handoff Review Bot','enabled',?,'default',?,?,?)`).run(botId, workspacePath, profileId, now, now);
      database.prepare('INSERT INTO permission_profiles(id,bot_id,version,profile,created_at) VALUES (?,?,1,\'{}\',?)')
        .run(profileId, botId, now);
      database.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,
        input_snapshot,checkpoint,deadline_at,created_at,updated_at) VALUES (?,?,?,1,1,'running','interactive','{}',?,?,?,?,?)`)
        .run(runId, botId, profileId, JSON.stringify({ runId, botId, model: 'default', soul: '',
          permissionProfile: { tools: ['read'] }, messages: [{ id: 'handoff-user', runId, admissionSequence: 1,
            messageOrdinal: 1, role: 'user', source: 'client_input', content: 'Read README.md', contentTrust: 'trusted',
            instructionAuthority: 'authorized_user', provenance: '[]' }], memory: [], globalMemory: [] }),
        JSON.stringify({ version: 1, runId, phase: 'execute_tool', step: 0,
          invocationId: 'handoff-review-invocation', pendingToolCallId: toolCallId, updatedAt: now }), now + 60_000, now, now);
      database.prepare(`INSERT INTO messages(id,bot_id,run_id,message_ordinal,role,source,content,visibility,content_trust,
        instruction_authority,provenance,created_at) VALUES ('handoff-user',?,?,1,'user','client_input','Read README.md','public','trusted','authorized_user','[]',?)`)
        .run(botId, runId, now);
      database.prepare('UPDATE runs SET model_call_count=1,tool_call_count=1 WHERE id=?').run(runId);
      database.prepare('UPDATE bots SET active_run_id=? WHERE id=?').run(runId, botId);
      database.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,
        request_digest,request_snapshot,response,created_at) VALUES ('handoff-review-invocation',?,1,'mock','default','completed','succeeded','reported',?,'{}',?,?)`)
        .run(runId, 'c'.repeat(64), JSON.stringify({ text: '', toolCalls: [
          { providerToolCallId: 'handoff-provider-call', name: 'read', arguments: { path: 'README.md' } },
        ] }), now);
      database.prepare(`INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,ordinal,provider_tool_call_id,tool_name,arguments,request_digest,status,
        idempotency_class,created_at,updated_at) VALUES (?,?,?,'handoff-review-invocation',1,'handoff-provider-call','read','{"path":"README.md"}',?,'intent_committed','read_only',?,?)`)
        .run(toolCallId, botId, runId, requestDigest, now, now);
      database.prepare(`INSERT INTO messages(id,bot_id,run_id,tool_call_id,model_invocation_id,message_ordinal,role,source,content,
        visibility,content_trust,instruction_authority,provenance,created_at)
        VALUES ('handoff-review-reference',?,?,?,'handoff-review-invocation',2,'tool','tool_reference',NULL,'staged','unknown','data','[]',?)`)
        .run(botId, runId, toolCallId, now);
    });
    registerExecutionAnchor(store, {
      executionId, requestId: `request-${executionId}`, botId, toolCallId, workerIdentity: 'worker-handoff-fixture',
      purpose: 'tool_attempt', attemptOrdinal: 1, permissionProfileId: profileId, effectiveProfile: { ...profile.profile },
      effectiveProfileDigest: profile.effectiveProfileDigest, permissionDigest, sandboxProfileDigest: profile.sandboxProfileDigest,
      anchor: { deploymentId: 'deployment-fixture', executionId, backend: 'fixture', hostBootId: 'boot-fixture',
        resourceGroupKey, workerIdentity: 'worker-handoff-fixture', supervisorPublicKey },
      latestStartAt: now + 30_000, executionDeadlineAt: now + 45_000, now,
    });
    beginExecutionPreparation(store, executionId, now + 1);
    const preparedPayload = { executionId, resourceGroupKey, workerIdentity: 'worker-handoff-fixture',
      boundaryVerified: true, processIdentityVerified: true };
    const preparedUnsigned = { version: 1, executionId, evidenceType: 'resource_prepared', createdAt: now + 2, payload: preparedPayload } as const;
    const preparedSignature = signBytes(null, Buffer.from(canonical(preparedUnsigned)), signer.privateKey).toString('base64');
    const preparedEvidenceId = recordSupervisorEvidence(store, executionId, {
      evidenceType: 'resource_prepared', now: now + 2, payload: preparedPayload, signature: preparedSignature,
    });
    markExecutionPrepared(store, executionId, now + 3);
    issueLaunchAuthorization(store, executionId, { permissionDigest, sandboxProfileDigest: profile.sandboxProfileDigest, now: now + 4 });
    consumeLaunchAuthorization(store, executionId, { requestId: `request-${executionId}`, workerIdentity: 'worker-handoff-fixture',
      requestDigest, permissionDigest, sandboxProfileDigest: profile.sandboxProfileDigest, now: now + 5 });
    store.transaction((database) => {
      database.prepare("UPDATE runs SET status='manual_review' WHERE id=?").run(runId);
      database.prepare('UPDATE bots SET active_run_id=NULL WHERE id=?').run(botId);
      database.prepare(`INSERT INTO recovery_reviews(id,bot_id,run_id,status,reason_code,execution_id,details_json,opened_at,updated_at)
        VALUES ('handoff-review',?,?,'open','execution_outcome_unresolved',?,'{}',?,?)`)
        .run(botId, runId, executionId, now + 9, now + 9);
    });

    const signedRecord = <T extends 'process_started' | 'launch_gate_closed' | 'resource_group_closed' | 'process_stopped'>(
      id: string, evidenceType: T, createdAt: number, payload: Record<string, unknown>,
    ) => {
      const unsigned = { version: 1 as const, executionId, evidenceType, createdAt, payload };
      return { id, evidence: { ...unsigned, signature: signBytes(null, Buffer.from(canonical(unsigned)), signer.privateKey).toString('base64') } };
    };
    const closure = { executionId, resourceGroupKey, workerIdentity: 'worker-handoff-fixture', authorizationInvalidated: true,
      noPendingLaunchActions: true, resourcesClosed: true, systemdUnitInactive: true, processStopped: true };
    const evidence = [
        { id: preparedEvidenceId, evidence: { ...preparedUnsigned, signature: preparedSignature } },
        signedRecord('handoff-process-started', 'process_started', now + 6,
          { executionId, resourceGroupKey, workerIdentity: 'worker-handoff-fixture', processIdentityVerified: true, startedAt: now + 6 }),
        signedRecord('handoff-launch-closed', 'launch_gate_closed', now + 7, closure),
        signedRecord('handoff-resources-closed', 'resource_group_closed', now + 8, closure),
        signedRecord('handoff-process-stopped', 'process_stopped', now + 9,
          { executionId, resourceGroupKey, workerIdentity: 'worker-handoff-fixture', processStopped: true, stoppedAt: now + 9, toolLaunchAttempted: true }),
      ];
    const anchorIdentity = store.read((database) => database.prepare('SELECT anchor_identity FROM execution_instances WHERE id=?')
      .get(executionId)?.anchor_identity);
    const result = { path: 'README.md', content: 'Recovered from a signed receipt.' };
    const receiptUnsigned = {
      version: 1 as const, executionId, requestId: `request-${executionId}`,
      anchorDigest: createHash('sha256').update(canonical(JSON.parse(String(anchorIdentity)))).digest('hex'),
      profileDigest: profile.effectiveProfileDigest, outcome: 'succeeded' as const, effectStatus: 'none' as const,
      result, resultDigest: createHash('sha256').update(canonical(result)).digest('hex'),
      evidenceReferences: evidence.map((record) => record.id), createdAt: now + 10,
    };
    const receipt = { ...receiptUnsigned, signature: signBytes(null, Buffer.from(canonical(receiptUnsigned)), signer.privateKey).toString('base64') };
    const handoff: DurableExecutionRecoveryHandoff = { version: 1, workerIdentity: 'worker-handoff-fixture', createdAt: now + 10,
      handoff: { executionId, evidence, receipt } };
    const spool = new ExecutionReceiptSpool(join(dataDir, 'execution', 'receipts'));
    store.close();
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    await spool.persistRecoveryHandoff(handoff);

    const response = await adminRequest(gateway.adminSocketPath, {
      method: 'POST', path: '/api/ops/recovery/reviews/handoff-review/reconcile',
      body: { reason: 'Inspect signed closure; tool result remains unknown.' },
    });
    expect(response).toMatchObject({ ok: true, result: {
      runId, status: 'completed', reviewId: 'handoff-review', evidenceCount: 5,
      receiptImported: true, cleanupPending: false,
    } });

    await gateway.stop();
    gateway = undefined;
    const verificationStore = await GatewayStore.open(dataDir);
    try {
      expect(verificationStore.read((database) => database.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status)).toBe('completed');
      expect(verificationStore.read((database) => database.prepare('SELECT status FROM recovery_reviews WHERE id=?').get('handoff-review')?.status)).toBe('resolved');
      expect(verificationStore.read((database) => database.prepare('SELECT outcome,launch_status FROM execution_instances WHERE id=?').get(executionId)))
        .toEqual({ outcome: 'succeeded', launch_status: 'closed' });
      expect(await spool.listRecoveryHandoffs()).toHaveLength(0);
      expect(await spool.list()).toHaveLength(0);
    } finally { verificationStore.close(); }
  });

  it('creates a quiescent verified backup through the Admin Socket', async () => {
    const port = await availablePort();
    const configPath = join(dataDir, 'gateway.yaml');
    await writeFile(configPath, 'default_provider: mock\n');
    const workspacePath = join(dataDir, 'workspaces', 'backup-workspace');
    await mkdir(workspacePath, { recursive: true });
    await writeFile(join(workspacePath, 'README.md'), 'backup fixture\n');
    backupPath = join(dataDir, '..', `${dataDir.split(/[\\/]/).at(-1)}-backup`);
    await rm(backupPath, { recursive: true, force: true });
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, configPath, logLevel: 'silent',
      default_provider:'mock', providers:{mock:{api_mode:'mock',models:{default:{}},default_model:'default',models_discovered:false,priority:100}}, tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const socketPath = gateway.adminSocketPath;
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/bots',
      body: { id: 'backup-bot', name: 'Backup Bot', workspacePath, model: 'default' },
    })).toMatchObject({ ok: true });

    const response = await adminRequest(socketPath, {
      method: 'POST', path: '/api/ops/backup', body: { destination: backupPath },
    });
    expect(response).toMatchObject({ ok: true, result: { destination: backupPath, verifiedFiles: 11, previousSystemMode: 'ready' } });
    await expect(verifyBackupManifest(backupPath)).resolves.toMatchObject({ verifiedFiles: 11 });
    expect((await adminRequest(socketPath, { method: 'GET', path: '/api/ops/status' })))
      .toMatchObject({ ok: true, result: { readiness: { ready: true }, storage: { runStorageCapacity: { status: 'available', reservationBytes: 536_870_912, capacityBlockedRuns: 0 } }, maintenanceMode: { mode: 'ready', backupIntent: null } } });

    const snapshot = new DatabaseSync(join(backupPath, 'gateway.db'), { readOnly: true });
    try {
      expect(snapshot.prepare("SELECT value FROM system_state WHERE state_key='system_mode'").get()?.value)
        .toBe(JSON.stringify({ mode: 'paused' }));
      expect(snapshot.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='backup.create'").get()?.count).toBe(1);
    } finally { snapshot.close(); }
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/ops/backup', body: { destination: join(dataDir, '..nested-backup') },
    })).toMatchObject({ ok: false });
  });

  it('plans seven-backup retention and prunes one explicit, audited candidate while paused', async () => {
    const port = await availablePort();
    const configPath = join(dataDir, 'gateway.yaml');
    await writeFile(configPath, 'default_provider: mock\n');
    backupPath = join(dataDir, '..', `${dataDir.split(/[\\/]/).at(-1)}-retention-backups`);
    await rm(backupPath, { recursive: true, force: true });
    await mkdir(backupPath, { mode: 0o700 });
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, configPath, logLevel: 'silent',
      default_provider: 'mock', providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const socketPath = gateway.adminSocketPath;
    const created: Array<{ backupId: string; destination: string }> = [];
    for (let index = 0; index < 8; index += 1) {
      const destination = join(backupPath, `backup-${index}`);
      const response = await adminRequest(socketPath, { method: 'POST', path: '/api/ops/backup', body: { destination } });
      expect(response).toMatchObject({ ok: true, result: { destination } });
      created.push((response.result as { backupId: string; destination: string }));
      if (index < 7) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const planResponse = await adminRequest(socketPath, {
      method: 'GET', path: `/api/ops/backups/retention?root=${encodeURIComponent(backupPath)}`,
    });
    expect(planResponse).toMatchObject({ ok: true, result: { keepLast: 7, validManifestCount: 8 } });
    const planItems = (planResponse.result as { items: Array<{ backupId: string; disposition: string }> }).items;
    const oldest = created[0]!;
    expect(planItems.find((item) => item.backupId === oldest.backupId)?.disposition).toBe('eligible');
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/ops/backups/retention/prune', body: { root: backupPath, backupId: oldest.backupId, reason: 'Reviewed retention plan; keep the seven newest verified backups.' },
    })).toMatchObject({ ok: false, error: 'system_must_be_paused' });
    await expect(stat(oldest.destination)).resolves.toBeDefined();
    await adminRequest(socketPath, { method: 'POST', path: '/api/ops/pause', body: {} });
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/ops/backups/retention/prune', body: { root: backupPath, backupId: oldest.backupId, reason: 'Reviewed retention plan; keep the seven newest verified backups.' },
    })).toMatchObject({ ok: true, result: { backupId: oldest.backupId, keepLast: 7 } });
    await expect(stat(oldest.destination)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(backupPath)).toHaveLength(7);
    const auditResponse = await adminRequest(socketPath, { method: 'GET', path: '/api/audit' });
    expect((auditResponse.result as Array<{ action: string; decision: string; payload: string }>).filter((entry) => entry.action === 'backup.retention'))
      .toMatchObject([{ action: 'backup.retention', decision: 'allow' }, { action: 'backup.retention', decision: 'requested' }]);
  });

  it.each(['requested', 'quiescing', 'copying', 'workspaces', 'snapshot', 'manifest', 'complete', 'mode_restored', 'paused_workspace_file', 'paused_complete'])(
    'recovers backup after SIGKILL at %s', async scenario => {
      const mode = scenario.startsWith('paused_') ? 'paused' : 'ready';
      const point = scenario.replace(/^paused_/, '');
      const source = join(dataDir, 'workspace', 'nested');
      if (mode === 'paused') {
        await mkdir(source, { recursive: true });
        await writeFile(join(source, 'first'), 'one');
        await writeFile(join(source, 'second'), 'two');
        const seed = await GatewayStore.open(dataDir);
        try {
          seed.transaction(db => db.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,created_at,updated_at)
            VALUES ('demo','Demo','enabled',?,'mock/default',?,?)`).run(join(dataDir, 'workspace'), Date.now(), Date.now()));
          seed.transitionSystemMode('paused');
        } finally { seed.close(); }
      }
      const configPath = join(dataDir, 'gateway.yaml');
      await writeFile(configPath, 'default_provider: mock\n');
      backupPath = dataDir + '-archive';
      const config: GatewayConfig = {
        server: { host: '127.0.0.1', port: await availablePort() }, dataDir, configPath, logLevel: 'silent',
        default_provider:'mock', providers:{mock:{api_mode:'mock',models:{default:{}},default_model:'default',models_discovered:false,priority:100}}, tools: { mode: 'mock' },
      };
      const fixture = fileURLToPath(new URL('./fixtures/backup-crash.mjs', import.meta.url));
      const child = spawn(process.execPath, ['--import', 'tsx', fixture, JSON.stringify(config), backupPath, point],
        { timeout: 45000 });
      let stdout = '', stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const [, signal] = await once(child, 'close');
      expect(signal, stderr).toBe('SIGKILL');
      expect(stdout).toBe(point);
      const intent = await readBackupMaintenanceIntent(dataDir);
      expect(intent?.destination).toBe(backupPath);
      expect(intent?.previousSystemMode).toBe(mode);
      const copied = join(backupPath, 'workspaces', Buffer.from('demo').toString('base64url'), 'nested');
      if (point === 'workspace_file') expect(await readdir(copied)).toEqual(['first']);
      gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
      const socket = gateway.adminSocketPath;
      expect(await adminRequest(socket, { method: 'GET', path: '/api/ops/status' }))
        .toMatchObject({ ok: true, result: { readiness: { ready: false, systemMode: 'paused' } } });
      const recover = (action: string) => adminRequest(socket, {
        method: 'POST', path: '/api/ops/backup/recover', body: { backupId: intent!.backupId, action },
      });
      if (['manifest', 'complete', 'mode_restored'].includes(point)) {
        expect(await recover('keep')).toMatchObject({ ok: true, result: { resumedSystemMode: mode } });
        expect((await verifyBackupManifest(backupPath)).manifest.backupId).toBe(intent!.backupId);
      } else {
        expect(await recover('keep')).toMatchObject({ ok: false });
        expect(await recover('discard')).toMatchObject({ ok: true, result: { resumedSystemMode: mode } });
        await expect(stat(backupPath)).rejects.toMatchObject({ code: 'ENOENT' });
      }
      if (mode === 'paused') {
        for (const [file, content] of [['first', 'one'], ['second', 'two']] as const) {
          expect(await readFile(join(source, file), 'utf8')).toBe(content);
          if (point === 'complete') expect(await readFile(join(copied, file), 'utf8')).toBe(content);
        }
      }
      expect(await readBackupMaintenanceIntent(dataDir)).toBeUndefined();
      expect(await adminRequest(socket, { method: 'GET', path: '/api/ops/status' }))
        .toMatchObject({ ok: true, result: { readiness: { ready: mode === 'ready', systemMode: mode } } });
    }, 75000);

  it('starts paused after an interrupted backup and requires explicit Admin recovery', async () => {
    const port = await availablePort();
    const configPath = join(dataDir, 'gateway.yaml');
    await writeFile(configPath, 'default_provider: mock\n');
    backupPath = join(dataDir, '..', `${dataDir.split(/[\\/]/).at(-1)}-interrupted-backup`);
    await mkdir(backupPath);
    const destinationInfo = await stat(backupPath);
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, configPath, logLevel: 'silent',
      default_provider:'mock', providers:{mock:{api_mode:'mock',models:{default:{}},default_model:'default',models_discovered:false,priority:100}}, tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    await gateway.stop();
    gateway = undefined;

    const backupId = randomUUID();
    await writeFile(join(dataDir, 'admin', 'backup-intent.json'), `${JSON.stringify({
      format: 'qorkbot-backup-intent', version: 1, backupId, stage: 'copying', destination: backupPath,
      destinationDevice: destinationInfo.dev, destinationInode: destinationInfo.ino,
      previousSystemMode: 'ready', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    })}\n`, { mode: 0o600 });

    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    expect(await adminRequest(gateway.adminSocketPath, { method: 'GET', path: '/api/ops/status' }))
      .toMatchObject({ ok: true, result: { readiness: { ready: false, systemMode: 'paused' }, maintenanceMode: { mode: 'paused', backupIntent: { backupId, stage: 'copying' } } } });
    expect(await adminRequest(gateway.adminSocketPath, { method: 'POST', path: '/api/ops/resume' }))
      .toMatchObject({ ok: false, error: 'backup_maintenance_active' });
    const chatDuringBackup = await fetch(`http://127.0.0.1:${port}/api/bots/backup-bot/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'hello' }),
    });
    expect(chatDuringBackup.status).toBe(503);
    expect(await chatDuringBackup.json()).toEqual({ error: 'backup_maintenance_active' });
    expect(await adminRequest(gateway.adminSocketPath, {
      method: 'POST', path: '/api/ops/backup/recover', body: { backupId, action: 'discard' },
    })).toMatchObject({ ok: true, result: { backupId, action: 'discard', resumedSystemMode: 'ready' } });
    await expect(stat(backupPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await fetch(`http://127.0.0.1:${port}/health/ready`)).status).toBe(200);
  }, 20_000);

  it('starts in Restore Quarantine, blocks Client HTTP, and requires explicit Admin resume', async () => {
    const port = await availablePort();
    const configPath = join(dataDir, 'gateway.yaml');
    await writeFile(configPath, 'default_provider: mock\n');
    const initialStore = await GatewayStore.open(dataDir);
    const dataEpoch = initialStore.getDataEpoch();
    const databaseInfo = await stat(join(dataDir, 'gateway.db'));
    const now = Date.now();
    initialStore.transaction((database) => {
      database.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,current_permission_profile_id,created_at,updated_at)
        VALUES ('restore-bot','Restore Bot','enabled',?,'default','restore-profile',?,?)`).run(join(dataDir, 'restore-bot'), now, now);
      database.prepare("INSERT INTO permission_profiles(id,bot_id,version,profile,created_at) VALUES ('restore-profile','restore-bot',1,'{}',?)").run(now);
      database.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,created_at,updated_at)
        VALUES ('historical-run','restore-bot','restore-profile',1,1,'manual_review','interactive','{}',?,?)`).run(now, now);
      database.prepare(`INSERT INTO recovery_reviews(id,bot_id,run_id,status,reason_code,execution_id,details_json,opened_at,updated_at)
        VALUES ('historical-review','restore-bot','historical-run','open','execution_outcome_unresolved','legacy-execution','{"toolCalls":[]}',?,?)`).run(now, now);
    });
    initialStore.close();
    const backupId = randomUUID();
    await link(join(dataDir, 'gateway.db'), join(dataDir, `.database.qorkbot-restore-${backupId}.previous`));
    const timestamp = new Date().toISOString();
    await persistRestoreState(dataDir, {
      format: 'qorkbot-restore-state', version: 1, backupId, stage: 'quarantined',
      createdAt: timestamp, updatedAt: timestamp, dataEpochBefore: 'old-epoch', dataEpochAfter: dataEpoch,
      historicalRunsInManualReview: 1, queuedRunsAborted: 0,
      completedComponents: ['database'], operations: [{
        component: 'database', targetPath: join(dataDir, 'gateway.db'),
        stagedPath: join(dataDir, `.database.qorkbot-restore-${backupId}.stage`),
        previousPath: join(dataDir, `.database.qorkbot-restore-${backupId}.previous`),
        hadOriginal: true, originalDevice: databaseInfo.dev, originalInode: databaseInfo.ino,
        directory: false, removeTarget: false, phase: 'installed',
      }],
    }, true);
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, configPath, logLevel: 'silent',
      default_provider: 'mock', providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } }, tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const status = await adminRequest(gateway.adminSocketPath, { method: 'GET', path: '/api/ops/status' });
    expect(status).toMatchObject({ ok: true, result: {
      readiness: { ready: false, systemMode: 'paused' },
      maintenanceMode: { mode: 'paused', restoreQuarantine: { backupId, stage: 'quarantined', dataEpochAfter: dataEpoch } },
    } });
    expect(await adminRequest(gateway.adminSocketPath, { method: 'GET', path: '/api/ops/restore/runs' }))
      .toMatchObject({ ok: true, result: [{ runId: 'historical-run', botId: 'restore-bot', unresolvedModelInvocations: 0, unresolvedToolCalls: 0 }] });
    expect(await adminRequest(gateway.adminSocketPath, { method: 'GET', path: '/api/ops/recovery/reviews' }))
      .toMatchObject({ ok: true, result: [{ id: 'historical-review', runId: 'historical-run', status: 'open', reasonCode: 'execution_outcome_unresolved', executionId: 'legacy-execution', details: { toolCalls: [] } }] });
    const clientRead = await fetch(`http://127.0.0.1:${port}/api/bots`);
    expect(clientRead.status).toBe(503);
    expect(await clientRead.json()).toMatchObject({ error: 'restore_quarantine_active' });
    const chatDuringRestore = await fetch(`http://127.0.0.1:${port}/api/bots/restore-bot/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'hello' }),
    });
    expect(chatDuringRestore.status).toBe(503);
    expect(await chatDuringRestore.json()).toEqual({ error: 'restore_quarantine_active' });
    const otherApiPathDuringRestore = await fetch(`http://127.0.0.1:${port}/api/not-found`);
    expect(otherApiPathDuringRestore.status).toBe(503);
    expect(await otherApiPathDuringRestore.json()).toEqual({ error: 'restore_quarantine_active' });
    expect(await adminRequest(gateway.adminSocketPath, { method: 'POST', path: '/api/ops/restore/resolve-run', body: { runId: 'historical-run', action: 'abandon' } }))
      .toMatchObject({ ok: true, result: { runId: 'historical-run', status: 'abandoned', unresolvedExternalEffectsRequireOperatorReview: true } });
    expect(await adminRequest(gateway.adminSocketPath, { method: 'POST', path: '/api/ops/restore/resume', body: {} }))
      .toMatchObject({ ok: true, result: { backupId, mode: 'ready', dataEpoch } });
    await expect(stat(join(dataDir, 'admin', `restore-completed-${backupId}.json`))).resolves.toBeDefined();
    expect((await adminRequest(gateway.adminSocketPath, { method: 'GET', path: '/api/ops/status' })))
      .toMatchObject({ ok: true, result: { readiness: { ready: true }, maintenanceMode: { restoreQuarantine: null } } });
    const unauthenticatedApiPath = await fetch(`http://127.0.0.1:${port}/api/not-found`);
    expect(unauthenticatedApiPath.status).toBe(401);
    expect(await unauthenticatedApiPath.json()).toEqual({ error: 'unauthorized' });
    expect(await adminRequest(gateway.adminSocketPath, {
      method: 'POST', path: '/api/ops/restore/cleanup-previous', body: { backupId, reason: 'Reviewed the restored database and accepted this state.' },
    })).toMatchObject({ ok: false, error: 'system_must_be_paused' });
    await expect(stat(join(dataDir, `.database.qorkbot-restore-${backupId}.previous`))).resolves.toBeDefined();
    expect(await adminRequest(gateway.adminSocketPath, { method: 'POST', path: '/api/ops/pause', body: {} }))
      .toMatchObject({ ok: true, result: { mode: 'paused' } });
    expect(await adminRequest(gateway.adminSocketPath, {
      method: 'POST', path: '/api/ops/restore/cleanup-previous', body: { backupId, reason: 'Reviewed the restored database and accepted this state.' },
    })).toMatchObject({ ok: true, result: { backupId, removed: [join(dataDir, `.database.qorkbot-restore-${backupId}.previous`)], completedRestoreEvidenceRetained: true } });
    await expect(stat(join(dataDir, `.database.qorkbot-restore-${backupId}.previous`))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(dataDir, 'admin', `restore-completed-${backupId}.json`))).resolves.toBeDefined();
    const cleanupAudit = await adminRequest(gateway.adminSocketPath, { method: 'GET', path: '/api/audit' });
    expect((cleanupAudit.result as Array<{ action: string; decision: string }>).filter((entry) => entry.action === 'restore.previous_cleanup'))
      .toMatchObject([{ action: 'restore.previous_cleanup', decision: 'allow' }, { action: 'restore.previous_cleanup', decision: 'requested' }]);
  });

  it('manages fixed Channel routing through the Admin Socket', async () => {
    const port = await availablePort();
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent',
      default_provider: 'mock', providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const socketPath = gateway.adminSocketPath;

    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/model-gateway/channels',
      body: { id: 'fixed-standby', name: 'Fixed Standby', protocol: 'mock' },
    })).toMatchObject({ ok: true, result: { id: 'fixed-standby', revision: 1 } });
    expect(await adminRequest(socketPath, {
      method: 'PATCH', path: '/api/model-gateway/channels/fixed-standby',
      body: { expectedRevision: 1, name: 'Fixed Standby Rev 2', protocol: 'mock', enabled: true },
    })).toMatchObject({ ok: true, result: { id: 'fixed-standby', revision: 2 } });
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/model-gateway/channel-models',
      body: { channelId: 'fixed-standby', logicalModelId: 'default', upstreamModelId: 'standby-model', capabilities: { supported: ['text','streaming'] } },
    })).toMatchObject({ ok: true, result: { id: expect.any(String) } });

    expect(await adminRequest(socketPath, {
      method: 'PUT', path: '/api/model-gateway/logical-models/default/routing',
      body: { strategy: 'fixed', fixedChannelId: 'fixed-standby', maxAttempts: 1, preserveAffinity: true },
    })).toMatchObject({ ok: true, result: { logicalModelId: 'default', strategy: 'fixed', fixedChannelId: 'fixed-standby', allowFailover: false, allowCrossProviderFailover: false } });
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/model-gateway/logical-models/default/routing' }))
      .toMatchObject({ ok: true, result: { strategy: 'fixed', fixedChannelId: 'fixed-standby', preserveAffinity: true, allowFailover: false, allowCrossProviderFailover: false } });
    expect(await adminRequest(socketPath, {
      method:'PUT',path:'/api/model-gateway/logical-models/default/routing',
      body:{strategy:'priority',maxAttempts:3,allowFailover:true},
    })).toMatchObject({ok:true,result:{strategy:'priority',maxAttempts:3,allowFailover:true,allowCrossProviderFailover:false}});
    expect(await adminRequest(socketPath,{method:'GET',path:'/api/model-gateway/logical-models/default/routing'}))
      .toMatchObject({ok:true,result:{strategy:'priority',maxAttempts:3,allowFailover:true,allowCrossProviderFailover:false}});
    expect(await adminRequest(socketPath, {
      method: 'PUT', path: '/api/model-gateway/logical-models/default/routing',
      body: { strategy: 'fixed', fixedChannelId: 'missing-channel' },
    })).toMatchObject({ ok: false, error: 'fixed_channel_not_mapped' });
    expect(await adminRequest(socketPath, {
      method: 'PUT', path: '/api/model-gateway/logical-models/default/routing',
      body: { strategy: 'priority', fixedChannelId: 'fixed-standby' },
    })).toMatchObject({ ok: false, error: 'invalid_routing_policy' });
    expect(await adminRequest(socketPath, {
      method: 'PUT', path: '/api/model-gateway/logical-models/default/routing',
      body: { strategy: 'priority', allowCrossProviderFailover: true },
    })).toMatchObject({ ok: false, error: 'invalid_routing_policy' });
    await gateway.stop();
    gateway = undefined;
    const routingStore = await GatewayStore.open(dataDir);
    try {
      expect(routingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM channel_revisions WHERE channel_id='fixed-standby'").get()?.count))).toBe(2);
      expect(routingStore.read((db) => String(db.prepare("SELECT name FROM channels WHERE id='fixed-standby'").get()?.name))).toBe('Fixed Standby Rev 2');
      expect(routingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM channel_models WHERE channel_id='fixed-standby'").get()?.count))).toBe(1);
      expect(routingStore.read((db) => String(db.prepare("SELECT strategy FROM routing_policies WHERE logical_model_id='default'").get()?.strategy))).toBe('priority');
      expect(routingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='model.channel_model.create'").get()?.count))).toBe(1);
      expect(routingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='model.channel.revise'").get()?.count))).toBe(1);
      expect(routingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='model.routing_policy.update'").get()?.count))).toBe(2);
      expect(routingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM storage_commit_ledger WHERE operation='model.channel_model.create'").get()?.count))).toBe(1);
      expect(routingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM storage_commit_ledger WHERE operation='model.channel.revise'").get()?.count))).toBe(1);
      expect(routingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM storage_commit_ledger WHERE operation='model.routing_policy.update'").get()?.count))).toBe(2);
    } finally { routingStore.close(); }
  });

  it('removes logical models that only belong to a deleted Channel', async () => {
    const port = await availablePort();
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent',
      default_provider: 'mock', providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const socketPath = gateway.adminSocketPath;
    for (const [id, enabled] of [['primary', true], ['secondary', true], ['disabled-in-use', false]] as const) {
      expect(await adminRequest(socketPath, {
        method: 'POST', path: '/api/model-gateway/channels',
        body: { id, name: id, protocol: 'mock', enabled },
      })).toMatchObject({ ok: true, result: { id, revision: 1 } });
    }
    for (const id of ['primary-only', 'shared-model', 'in-use-model']) {
      expect(await adminRequest(socketPath, {
        method: 'POST', path: '/api/model-gateway/logical-models',
        body: { id, displayName: id, requiredCapabilities: ['text'] },
      })).toMatchObject({ ok: true, result: { id, enabled: true } });
    }
    for (const [channelId, logicalModelId] of [
      ['primary', 'primary-only'], ['primary', 'shared-model'], ['secondary', 'shared-model'], ['disabled-in-use', 'in-use-model'],
    ] as const) {
      expect(await adminRequest(socketPath, {
        method: 'POST', path: '/api/model-gateway/channel-models',
        body: { channelId, logicalModelId, upstreamModelId: logicalModelId, capabilities: { supported: ['text'] } },
      })).toMatchObject({ ok: true, result: { id: expect.any(String) } });
    }
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/bots',
      body: { id: 'model-owner', name: 'Model Owner', workspacePath: join(dataDir, 'workspaces', 'model-owner'), model: 'in-use-model' },
    })).toMatchObject({ ok: true });

    expect(await adminRequest(socketPath, {
      method: 'DELETE', path: '/api/model-gateway/channels/primary', body: { expectedRevision: 1 },
    })).toMatchObject({ ok: true, result: { id: 'primary', kind: 'channels', deleted: true, deletedLogicalModelIds: ['primary-only'] } });
    const models = await adminRequest(socketPath, { method: 'GET', path: '/api/model-gateway/logical-models' });
    const modelIds = (models.result as Array<{ id: string }>).map((model) => model.id);
    expect(modelIds).toContain('shared-model');
    expect(modelIds).not.toContain('primary-only');
    const channels = await adminRequest(socketPath, { method: 'GET', path: '/api/model-gateway/channels' });
    expect((channels.result as Array<{ id: string }>).map((channel) => channel.id)).not.toContain('primary');
    const mappings = await adminRequest(socketPath, { method: 'GET', path: '/api/model-gateway/channel-models' });
    expect(mappings.result).not.toEqual(expect.arrayContaining([expect.objectContaining({ channelId: 'primary' })]));
    expect(mappings.result).toEqual(expect.arrayContaining([
      expect.objectContaining({ channelId: 'secondary', logicalModelId: 'shared-model' }),
    ]));
    expect(await adminRequest(socketPath, {
      method: 'DELETE', path: '/api/model-gateway/channels/disabled-in-use', body: { expectedRevision: 1 },
    })).toMatchObject({ ok: false, error: 'model_in_use' });
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/model-gateway/channels' }))
      .toMatchObject({ ok: true, result: expect.arrayContaining([expect.objectContaining({ id: 'disabled-in-use' })]) });
  });

  it('manages Interval Jobs with revision checks and idempotent manual dispatch', async () => {
    const port = await availablePort();
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent',
      default_provider:'mock', providers:{mock:{api_mode:'mock',models:{default:{}},default_model:'default',models_discovered:false,priority:100}}, tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const socketPath = gateway.adminSocketPath;
    const operationalStatus = await adminRequest(socketPath, { method: 'GET', path: '/api/ops/status' });
    const alertResponse = await adminRequest(socketPath, { method: 'GET', path: '/api/alerts' });
    const alertItems = (alertResponse.result as { items: Array<{ status: string }> }).items;
    expect(operationalStatus).toMatchObject({ ok: true, result: {
      liveness: 'alive', readiness: { status: 'ready', ready: true },
      capability: { executionProfile: 'control_plane_only', realExecutionEnabled: false },
      resourceSafety: { scope: 'systemd_user_execution_units', observedAt: expect.any(Number) }, alerts: { status: 'available' },
      workspaceUsage: { status: 'current', botCount: 0, scannedBotCount: 0, staleBotCount: 0, totals: { bytes: 0, files: 0 }, statusCounts: {} },
      storage: { admissionGate: { status: 'open', minFreeBytes: 5_368_709_120, criticalThresholdBytes: 536_870_912 } },
      maintenanceMode: { status: 'supported', mode: 'ready' },
    } });
    expect(['observed', 'unavailable']).toContain((operationalStatus.result as { resourceSafety: { status: string } }).resourceSafety.status);
    expect(['available', 'warning']).toContain((operationalStatus.result as { readiness: { storage: { status: string } } }).readiness.storage.status);
    expect(operationalStatus.result && (operationalStatus.result as { alerts: { openCount: number } }).alerts.openCount)
      .toBe(alertItems.filter((alert) => alert.status === 'open').length);
    expect(alertResponse).toMatchObject({ ok: true, result: { summary: { openCount: expect.any(Number) } } });
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/alerts?limit=501' }))
      .toMatchObject({ ok: false, error: 'invalid_alert_query' });
    expect(await adminRequest(socketPath, { method: 'POST', path: '/api/alerts/missing-alert/acknowledge', body: {} }))
      .toMatchObject({ ok: false, error: 'not_found' });
    expect(JSON.stringify(operationalStatus.result)).not.toContain('API_KEY');
    await mkdir(join(dataDir, 'workspaces', 'jobs-bot'), { recursive: true });
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/bots',
      body: { id: 'jobs-bot', name: 'Jobs Bot', workspacePath: join(dataDir, 'workspaces', 'jobs-bot'), model: 'default' },
    })).toMatchObject({ ok: true });
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/bots/jobs-bot/jobs',
      body: { id: 'interval-job', name: 'Interval Job', intervalMs: 60_000, content: 'Run the scheduled check.' },
    })).toMatchObject({ ok: true, result: { id: 'interval-job', status: 'enabled', revision: 1 } });

    expect(await adminRequest(socketPath, { method: 'POST', path: '/api/ops/pause' }))
      .toMatchObject({ ok: true, result: { mode: 'paused', changed: true } });
    expect((await fetch(`http://127.0.0.1:${port}/health/live`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/health/ready`)).status).toBe(503);
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/jobs/interval-job/run', body: { expectedRevision: 1, idempotencyKey: 'paused-manual-check' },
    })).toMatchObject({ ok: false, error: 'conflict' });
    await gateway.stop();
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const restartedSocket = gateway.adminSocketPath;
    expect(await adminRequest(restartedSocket, { method: 'GET', path: '/api/ops/status' }))
      .toMatchObject({ ok: true, result: { readiness: { ready: false, systemMode: 'paused' }, maintenanceMode: { mode: 'paused' } } });
    expect(await adminRequest(restartedSocket, { method: 'POST', path: '/api/ops/resume' }))
      .toMatchObject({ ok: true, result: { mode: 'ready', changed: true } });
    expect((await fetch(`http://127.0.0.1:${port}/health/ready`)).status).toBe(200);
    const activeSocket = restartedSocket;

    const first = await adminRequest(activeSocket, {
      method: 'POST', path: '/api/jobs/interval-job/run', body: { expectedRevision: 1, idempotencyKey: 'manual-check-001' },
    });
    expect(first).toMatchObject({ ok: true, result: { botId: 'jobs-bot', replayed: false } });
    const replay = await adminRequest(activeSocket, {
      method: 'POST', path: '/api/jobs/interval-job/run', body: { expectedRevision: 1, idempotencyKey: 'manual-check-001' },
    });
    expect(replay).toMatchObject({ ok: true, result: { runId: (first.result as { runId: string }).runId, replayed: true } });
    expect(await adminRequest(activeSocket, {
      method: 'POST', path: '/api/jobs/interval-job/run', body: { expectedRevision: 2, idempotencyKey: 'manual-check-001' },
    })).toMatchObject({ ok: false, error: 'conflict' });

    expect(await adminRequest(activeSocket, {
      method: 'PATCH', path: '/api/jobs/interval-job', body: { expectedRevision: 1, update: { name: 'Revised Job' } },
    })).toMatchObject({ ok: true, result: { revision: 2, name: 'Revised Job' } });
    expect(await adminRequest(activeSocket, {
      method: 'POST', path: '/api/jobs/interval-job/pause', body: { expectedRevision: 2 },
    })).toMatchObject({ ok: true, result: { revision: 3, status: 'paused' } });
    expect(await adminRequest(socketPath, {
      method: 'POST', path: '/api/jobs/interval-job/resume', body: { expectedRevision: 3 },
    })).toMatchObject({ ok: true, result: { revision: 4, status: 'enabled' } });
    expect(await adminRequest(activeSocket, { method: 'GET', path: '/api/jobs' }))
      .toMatchObject({ ok: true, result: [{ id: 'interval-job', revision: 4, status: 'enabled' }] });
    expect(await adminRequest(activeSocket, {
      method: 'POST', path: '/api/jobs/interval-job/delete', body: { expectedRevision: 4 },
    })).toMatchObject({ ok: true, result: { revision: 5, status: 'deleted' } });
    expect(await adminRequest(activeSocket, { method: 'GET', path: '/api/jobs' }))
      .toMatchObject({ ok: true, result: [] });
    expect(await adminRequest(activeSocket, { method: 'GET', path: '/api/jobs/interval-job' }))
      .toMatchObject({ ok: true, result: { revision: 5, status: 'deleted' } });
  }, 20_000);

  it('returns detailed usage timing, routing, tokens, attempts, and pagination totals', async () => {
    const now = Date.UTC(2026, 0, 2, 3, 4, 5);
    const requestDigest = 'a'.repeat(64);
    const store = await GatewayStore.open(dataDir);
    store.transaction((database) => {
      database.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,created_at,updated_at)
        VALUES ('usage-bot','Usage Bot','enabled',?,'usage-logical',?,?)`)
        .run(join(dataDir, 'usage-bot'), now, now);
      database.prepare(`INSERT INTO runs(id,bot_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,created_at,updated_at)
        VALUES ('usage-run','usage-bot',1,1,'completed','interactive','{}',?,?)`).run(now, now);
      database.prepare(`INSERT INTO logical_models(id,display_name,enabled,required_capabilities,created_at,updated_at)
        VALUES ('usage-logical','Usage Logical',1,'[]',?,?)`).run(now, now);
      database.prepare(`INSERT INTO channels(id,name,protocol,enabled,retry_policy,current_revision,created_at,updated_at)
        VALUES ('usage-channel','Usage Channel','openai-chat',1,'{}',1,?,?)`).run(now, now);
      database.prepare(`INSERT INTO channel_revisions(channel_id,revision,protocol,base_url,adapter_config,created_at)
        VALUES ('usage-channel',1,'openai-chat','http://127.0.0.1:1','{}',?)`).run(now);
      database.prepare(`INSERT INTO channel_models(id,channel_id,channel_revision,logical_model_id,upstream_model_id,enabled,
        capabilities,created_at,updated_at) VALUES ('usage-channel-model','usage-channel',1,'usage-logical','upstream-usage',1,
        '{"supported":["text","streaming"]}',?,?)`).run(now, now);
      database.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,
        request_digest,request_snapshot,response,created_at,dispatched_at,settled_at)
        VALUES ('usage-invocation','usage-run',1,'openai-chat','upstream-usage','completed','succeeded','reported',?,'{}','{}',?,?,?)`)
        .run(requestDigest, now, now + 100, now + 1_345);
      database.prepare(`INSERT INTO model_attempts(id,invocation_id,attempt_number,channel_id,channel_revision,channel_model_id,
        upstream_model_id,status,transport_status,request_digest,request_snapshot,response_snapshot,started_at,settled_at,
        created_at,reserved_micros) VALUES ('usage-attempt','usage-invocation',1,'usage-channel',1,'usage-channel-model',
        'upstream-usage','succeeded','succeeded',?,'{}','{}',?,?,?,5000)`)
        .run('b'.repeat(64), now + 120, now + 1_250, now + 110);
      database.prepare(`INSERT INTO usage(id,invocation_id,input_tokens,output_tokens,total_tokens,cached_input_tokens,
        cache_write_tokens,reasoning_tokens,cost_micros,currency,usage_status,cost_status,usage_source,usage_completeness)
        VALUES ('usage-row','usage-invocation',100,25,125,50,5,7,1234,'USD','known','estimated','provider','complete')`).run();
      database.prepare(`INSERT INTO model_attempt_usage(attempt_id,logical_model_id,channel_id,channel_revision,channel_model_id,
        upstream_model_id,input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_write_tokens,reasoning_tokens,
        cost_micros,currency,usage_status,cost_status,usage_source,usage_completeness,recorded_at)
        VALUES ('usage-attempt','usage-logical','usage-channel',1,'usage-channel-model','upstream-usage',
        100,25,125,50,5,7,1234,'USD','known','estimated','provider','complete',?)`).run(now + 1_300);
    });
    store.close();

    const port = await availablePort();
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent',
      default_provider: 'mock', providers: { mock: { api_mode: 'mock', models: { default: {} }, default_model: 'default', models_discovered: false, priority: 100 } },
      tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const response = await adminRequest(gateway.adminSocketPath, {
      method: 'GET',
      path: `/api/model-gateway/usage?limit=25&botId=usage-bot&logicalModelId=usage-logical&channelId=usage-channel&from=${now}&to=${now}`,
    });
    expect(response).toMatchObject({
      ok: true,
      result: {
        total: 1,
        limit: 25,
        offset: 0,
        summary: [{ usageStatus: 'known', costStatus: 'estimated', currency: 'USD', invocationCount: 1, totalTokens: 125,
          cachedInputTokens: 50, cacheWriteTokens: 5, reasoningTokens: 7, costMicros: 1234 }],
        series: [{ day: '2026-01-02', costStatus: 'estimated', currency: 'USD', invocationCount: 1,
          totalTokens: 125, cachedInputTokens: 50, cacheWriteTokens: 5, reasoningTokens: 7 }],
        items: [{
          invocationId: 'usage-invocation',
          botName: 'Usage Bot',
          transportStatus: 'succeeded',
          requestDigest,
          createdAt: now,
          dispatchedAt: now + 100,
          settledAt: now + 1_345,
          logicalModelName: 'Usage Logical',
          channelName: 'Usage Channel',
          channelProtocol: 'openai-chat',
          totalTokens: 125,
          attempts: [{
            attemptId: 'usage-attempt',
            createdAt: now + 110,
            startedAt: now + 120,
            settledAt: now + 1_250,
            requestDigest: 'b'.repeat(64),
            logicalModelName: 'Usage Logical',
            channelName: 'Usage Channel',
            channelProtocol: 'openai-chat',
            totalTokens: 125,
          }],
        }],
      },
    });
  }, 20_000);

  it('manages heartbeat defaults, revisions and interval limits', async () => {
    const port = await availablePort();
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent',
      default_provider:'mock', providers:{mock:{api_mode:'mock',models:{default:{}},default_model:'default',models_discovered:false,priority:100}}, tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const socketPath = gateway.adminSocketPath;
    const bot = { id: 'heartbeat-admin', name: 'Heartbeat', workspacePath: join(dataDir, 'workspaces', 'heartbeat'), model: 'default' };
    expect(await adminRequest(socketPath, { method: 'POST', path: '/api/bots', body: bot })).toMatchObject({ ok: true });
    expect(await adminRequest(socketPath, { method: 'GET', path: `/api/bots/${bot.id}/heartbeat` }))
      .toMatchObject({ ok: true, result: { enabled: false, revision: 0, intervalMs: 1_800_000, defaultToolset: ['read', 'glob', 'grep', 'memory_read'], persistNoopToHistory: false } });
    expect(await adminRequest(socketPath, { method: 'PATCH', path: `/api/bots/${bot.id}/heartbeat`, body: { expectedRevision: 0, enabled: true, intervalMs: 60_000 } }))
      .toMatchObject({ ok: true, result: { enabled: true, revision: 1, intervalMs: 60_000, approvalPolicy: 'deny', maxRunDurationMs: 180_000 } });
    expect(await adminRequest(socketPath, { method: 'PATCH', path: `/api/bots/${bot.id}/heartbeat`, body: { expectedRevision: 0, enabled: false } }))
      .toMatchObject({ ok: false, error: 'conflict' });
    expect(await adminRequest(socketPath, { method: 'PATCH', path: `/api/bots/${bot.id}/heartbeat`, body: { expectedRevision: 1, intervalMs: 5 } }))
      .toMatchObject({ ok: false, error: 'invalid_heartbeat' });
  });

  it('creates scoped API keys, audits the change, and revokes credentials', async () => {
    const port = await availablePort();
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent',
      default_provider:'mock', providers:{mock:{api_mode:'mock',models:{default:{}},default_model:'default',models_discovered:false,priority:100}}, tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const socketPath = gateway.adminSocketPath;
    expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
    expect(await adminRequest(socketPath, { method:'GET',path:'/api/model-gateway/usage?limit=25' })).toMatchObject({ok:true,result:{items:[],summary:[],series:[],total:0,limit:25,offset:0}});
    expect(await adminRequest(socketPath, { method:'GET',path:'/api/model-gateway/usage?limit=201' })).toMatchObject({ok:false,error:'invalid_usage_query'});

    const logicalModel = await adminRequest(socketPath, { method:'POST',path:'/api/model-gateway/logical-models',body:{id:'admin-logical',displayName:'Admin Logical',requiredCapabilities:['text','streaming']} });
    expect(logicalModel).toMatchObject({ok:true,result:{id:'admin-logical',enabled:true}});
    const channel = await adminRequest(socketPath, { method:'POST',path:'/api/model-gateway/channels',body:{id:'admin-channel',name:'Admin Channel',protocol:'mock',credentialRef:null} });
    expect(channel).toMatchObject({ok:true,result:{id:'admin-channel',revision:1}});
    const mapping = await adminRequest(socketPath, { method:'POST',path:'/api/model-gateway/channel-models',body:{channelId:'admin-channel',logicalModelId:'admin-logical',upstreamModelId:'mock-upstream',capabilities:{supported:['text','streaming']}} });
    expect(mapping.ok).toBe(true);
    const channelModelId=String((mapping.result as {id:string}).id);
    const price=await adminRequest(socketPath,{method:'POST',path:`/api/model-gateway/channel-models/${channelModelId}/pricing`,body:{currency:'USD',inputMicrosPerMillion:100000,outputMicrosPerMillion:200000}});
    expect(price).toMatchObject({ok:true,result:{channelModelId,revision:1,currency:'USD'}});
    expect(await adminRequest(socketPath,{method:'GET',path:`/api/model-gateway/channel-models/${channelModelId}/pricing`})).toMatchObject({ok:true,result:[{revision:1}]});
    const routes = await adminRequest(socketPath, { method:'GET',path:'/api/model-gateway/channel-models' });
    expect(JSON.stringify(routes.result)).toContain('mock-upstream');
    expect(await adminRequest(socketPath,{method:'POST',path:'/api/model-gateway/channels',body:{id:'unsafe',name:'Unsafe',protocol:'mock',baseUrl:'https://example.invalid'}})).toMatchObject({ok:false,error:'invalid_channel'});

    const created = await adminRequest(socketPath, {
      method: 'POST', path: '/api/bots',
      body: {
        id: 'admin-bot',
        name: 'Admin Bot',
        workspacePath: join(dataDir, 'workspaces', 'workspace'),
        model: 'default',
        avatarType: 'clover',
        avatarColor: '#45BFAC',
      },
    });
    expect(created.ok).toBe(true);
    const bot = created.result as { id: string; avatarType: string; avatarColor: string };
    expect(bot.id).toBe('admin-bot');
    expect(bot).toMatchObject({ avatarType: 'clover', avatarColor: '#45bfac' });
    expect(await adminRequest(socketPath, {
      method: 'POST',
      path: '/api/bots',
      body: {
        id: 'invalid-avatar-bot',
        name: 'Invalid Avatar',
        workspacePath: join(dataDir, 'invalid-avatar'),
        model: 'default',
        avatarType: 'not-a-shape',
        avatarColor: '#45bfac',
      },
    })).toMatchObject({ ok: false, error: 'invalid_request' });
    const adaptiveAvatar = await adminRequest(socketPath, {
      method: 'POST',
      path: '/api/bots',
      body: {
        id: 'adaptive-avatar-bot',
        name: 'Adaptive Avatar',
        workspacePath: join(dataDir, 'workspaces', 'adaptive-avatar'),
        model: 'default',
        avatarType: 'star',
      },
    });
    expect(adaptiveAvatar).toMatchObject({ ok: true, result: { avatarType: 'star' } });
    expect(adaptiveAvatar.result).not.toHaveProperty('avatarColor');

    const updated = await adminRequest(socketPath, {
      method: 'PATCH', path: `/api/bots/${bot.id}`,
      body: {
        expectedConfigRevision: 1,
        update: { name: 'Updated Bot', avatarType: 'star', avatarColor: '#5088EF' },
      },
    });
    expect(updated).toMatchObject({
      ok: true,
      result: {
        name: 'Updated Bot',
        avatarType: 'star',
        avatarColor: '#5088ef',
        configRevision: 2,
      },
    });
    const permissions = await adminRequest(socketPath, {
      method: 'PATCH', path: `/api/bots/${bot.id}/permissions`,
      body: { expectedConfigRevision: 2, profile: { tools: ['mock.echo'] } },
    });
    expect(permissions).toMatchObject({ ok: true, result: { configRevision: 3 } });

    const issued = await adminRequest(socketPath, {
      method: 'POST', path: '/api/api-keys',
      body: { name: 'Test client', roles: ['client'], botIds: [bot.id] },
    });
    expect(issued.ok).toBe(true);
    const credential = issued.result as { apiKeyId: string; apiKey: string };
    expect(credential.apiKey).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    const base = `http://127.0.0.1:${port}`;
    expect((await fetch(`${base}/api/bots`, { headers: { authorization: `Bearer ${credential.apiKey}` } })).status).toBe(200);
    const all = await adminRequest(socketPath, { method: 'POST', path: '/api/api-keys', body: { name: 'All Bots', roles: ['client', 'approver'], botIds: [], allBots: true } });
    expect(all.ok).toBe(true);
    const allKey = (all.result as { apiKey: string }).apiKey;
    const later = await adminRequest(socketPath, { method: 'POST', path: '/api/bots', body: { id: 'later-bot', name: 'Later', workspacePath: join(dataDir, 'workspaces', 'later'), model: 'default' } });
    expect(later.ok).toBe(true);
    const visible = await (await fetch(`${base}/api/bots`, { headers: { authorization: `Bearer ${allKey}` } })).json() as Array<{ id: string }>;
    expect(visible.map((item) => item.id)).toContain('later-bot');
    expect((await fetch(`${base}/api/bots/later-bot`, { headers: { authorization: `Bearer ${allKey}` } })).status).toBe(200);
    expect((await fetch(`${base}/api/bots/later-bot`, { headers: { authorization: `Bearer ${credential.apiKey}` } })).status).toBe(404);

    const keys = await adminRequest(socketPath, { method: 'GET', path: '/api/api-keys' });
    expect(keys.ok, JSON.stringify(keys)).toBe(true);
    expect(JSON.stringify(keys.result)).not.toContain(credential.apiKey);
    const revoked = await adminRequest(socketPath, { method: 'DELETE', path: `/api/api-keys/${credential.apiKeyId}` });
    expect(revoked).toMatchObject({ ok: true, result: { status: 'revoked' } });
    expect((await fetch(`${base}/api/bots`, { headers: { authorization: `Bearer ${credential.apiKey}` } })).status).toBe(401);

    const audit = await adminRequest(socketPath, { method: 'GET', path: '/api/audit' });
    expect(audit.ok).toBe(true);
    expect(JSON.stringify(audit.result)).toContain('api_key.issue');
    expect(JSON.stringify(audit.result)).toContain('api_key.revoke');
    expect(JSON.stringify(audit.result)).toContain('model.logical_model.create');
    expect(JSON.stringify(audit.result)).toContain('model.channel.create');
    expect(JSON.stringify(audit.result)).toContain('model.channel_model.create');
    expect(JSON.stringify(audit.result)).toContain('model.pricing.create');
    const secretRef = await adminRequest(socketPath, {
      method: 'PUT', path: '/api/secrets/openai.api_key', body: { provider: 'env', externalRef: 'env:OPENAI_API_KEY' },
    });
    expect(secretRef).toMatchObject({ ok: true, result: { name: 'openai.api_key', provider: 'env', externalRef: 'env:OPENAI_API_KEY', status: 'active' } });
    expect(await adminRequest(socketPath, {
      method: 'PUT', path: '/api/secrets/openai.api_key', body: { provider: 'env', externalRef: 'sk-live-secret-value' },
    })).toMatchObject({ ok: false, error: 'invalid_secret_reference' });
    const secretRefs = await adminRequest(socketPath, { method: 'GET', path: '/api/secrets' });
    expect(JSON.stringify(secretRefs.result)).not.toContain(credential.apiKey);
    expect((await adminRequest(socketPath, { method: 'DELETE', path: '/api/secrets/openai.api_key' })))
      .toMatchObject({ ok: true, result: { status: 'revoked' } });
    await gateway.stop();
    gateway = undefined;
    const pricingStore = await GatewayStore.open(dataDir);
    try {
      expect(pricingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM channels WHERE id='admin-channel'").get()?.count))).toBe(1);
      expect(pricingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM channel_revisions WHERE channel_id='admin-channel'").get()?.count))).toBe(1);
      expect(pricingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM channel_health WHERE channel_id='admin-channel'").get()?.count))).toBe(1);
      expect(pricingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='model.channel.create'").get()?.count))).toBe(1);
      expect(pricingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM storage_commit_ledger WHERE operation='model.channel.create'").get()?.count))).toBe(1);
      expect(pricingStore.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM channel_models WHERE channel_id=?').get('admin-channel')?.count))).toBe(1);
      expect(pricingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='model.channel_model.create'").get()?.count))).toBe(1);
      expect(pricingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM storage_commit_ledger WHERE operation='model.channel_model.create'").get()?.count))).toBe(1);
      expect(pricingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM logical_models WHERE id='admin-logical'").get()?.count))).toBe(1);
      expect(pricingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM routing_policies WHERE logical_model_id='admin-logical'").get()?.count))).toBe(1);
      expect(pricingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='model.logical_model.create'").get()?.count))).toBe(1);
      expect(pricingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM storage_commit_ledger WHERE operation='model.logical_model.create'").get()?.count))).toBe(1);
      expect(pricingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM model_pricings WHERE channel_model_id=?").get(channelModelId)?.count))).toBe(1);
      expect(pricingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='model.pricing.create'").get()?.count))).toBe(1);
      expect(pricingStore.read((db) => Number(db.prepare("SELECT COUNT(*) AS count FROM storage_commit_ledger WHERE operation='model.pricing.create'").get()?.count))).toBe(1);
    } finally { pricingStore.close(); }
    await expect(stat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('manages Bot and global Memory with optimistic immutable revisions and audited soft deletion', async () => {
    const port = await availablePort();
    const config: GatewayConfig = {
      server: { host: '127.0.0.1', port }, dataDir, logLevel: 'silent',
      default_provider:'mock', providers:{mock:{api_mode:'mock',models:{default:{}},default_model:'default',models_discovered:false,priority:100}}, tools: { mode: 'mock' },
    };
    gateway = await startGateway({ config, logger: pino({ level: 'silent' }) });
    const socketPath = gateway.adminSocketPath;
    const botCreated = await adminRequest(socketPath, {
      method: 'POST', path: '/api/bots',
      body: { id: 'memory-bot', name: 'Memory Bot', workspacePath: join(dataDir, 'workspaces', 'workspace'), model: 'default' },
    });
    expect(botCreated.ok).toBe(true);

    const created = await adminRequest(socketPath, {
      method: 'POST', path: '/api/bots/memory-bot/memory',
      body: { key: 'preferences', value: { tone: 'brief' }, provenance: [{ source: 'admin' }] },
    });
    expect(created).toMatchObject({ ok: true, result: { key: 'preferences', revision: 1, value: { tone: 'brief' }, status: 'active' } });
    const first = created.result as { entryId: string; revision: number };
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/bots/memory-bot/memory' }))
      .toMatchObject({ ok: true, result: [{ entryId: first.entryId, revision: 1, provenance: [{ source: 'admin' }] }] });

    const updated = await adminRequest(socketPath, {
      method: 'PATCH', path: '/api/bots/memory-bot/memory/' + first.entryId,
      body: { expectedRevision: first.revision, value: { tone: 'detailed' } },
    });
    expect(updated).toMatchObject({ ok: true, result: { revision: 2, value: { tone: 'detailed' }, status: 'active' } });
    const second = updated.result as { entryId: string; revision: number };
    expect(await adminRequest(socketPath, {
      method: 'PATCH', path: '/api/bots/memory-bot/memory/' + first.entryId,
      body: { expectedRevision: first.revision, value: { tone: 'stale' } },
    })).toMatchObject({ ok: false, error: 'conflict' });

    const deleted = await adminRequest(socketPath, {
      method: 'DELETE', path: '/api/bots/memory-bot/memory/' + second.entryId,
      body: { expectedRevision: second.revision },
    });
    expect(deleted).toMatchObject({ ok: true, result: { revision: 3, status: 'deleted' } });
    expect(await adminRequest(socketPath, {
      method: 'DELETE', path: '/api/bots/memory-bot/memory/' + second.entryId,
      body: { expectedRevision: second.revision },
    })).toMatchObject({ ok: true, result: { revision: 3, status: 'deleted' } });
    expect(await adminRequest(socketPath, {
      method: 'DELETE', path: '/api/bots/memory-bot/memory/' + first.entryId,
      body: { expectedRevision: first.revision },
    })).toMatchObject({ ok: false, error: 'conflict' });
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/bots/memory-bot/memory' }))
      .toMatchObject({ ok: true, result: [] });

    const globalCreated = await adminRequest(socketPath, {
      method: 'POST', path: '/api/global/memory', body: { key: 'policy', value: { noSecrets: true } },
    });
    expect(globalCreated).toMatchObject({ ok: true, result: { key: 'policy', revision: 1, status: 'active' } });
    const globalEntry = globalCreated.result as { entryId: string; revision: number };
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/global/memory' }))
      .toMatchObject({ ok: true, result: [{ entryId: globalEntry.entryId, value: { noSecrets: true } }] });
    const revisedGlobal = await adminRequest(socketPath, {
      method: 'PATCH', path: '/api/global/memory/' + globalEntry.entryId,
      body: { expectedRevision: 1, value: { noSecrets: false } },
    });
    expect(revisedGlobal).toMatchObject({ ok: true, result: { revision: 2, value: { noSecrets: false } } });
    const revisedGlobalEntry = revisedGlobal.result as { entryId: string; revision: number };
    expect(await adminRequest(socketPath, {
      method: 'DELETE', path: '/api/global/memory/' + revisedGlobalEntry.entryId,
      body: { expectedRevision: 2 },
    })).toMatchObject({ ok: true, result: { revision: 3, status: 'deleted' } });
    expect(await adminRequest(socketPath, { method: 'GET', path: '/api/global/memory' }))
      .toMatchObject({ ok: true, result: [] });
    expect(await adminRequest(socketPath, {
      method: 'DELETE', path: '/api/global/memory/' + globalEntry.entryId,
      body: { expectedRevision: 1 },
    })).toMatchObject({ ok: false, error: 'conflict' });

    const audit = await adminRequest(socketPath, { method: 'GET', path: '/api/audit' });
    expect(JSON.stringify(audit.result)).toContain('bot.memory_write');
    expect(JSON.stringify(audit.result)).toContain('memory.update');
    expect(JSON.stringify(audit.result)).toContain('memory.delete');
    expect(JSON.stringify(audit.result)).toContain('global_memory.write');
  });

});

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const [mode, release, data, workspace] = process.argv.slice(2);
if (mode === 'check') {
  const db = new DatabaseSync(resolve(data, 'gateway.db'), { readOnly: true });
  const run = db.prepare('SELECT id,status,model_call_count,tool_call_count FROM runs WHERE bot_id=? ORDER BY created_at DESC LIMIT 1').get('deploy-smoke-bot');
  const tools = run && db.prepare('SELECT tool_name,status FROM tool_calls WHERE run_id=?').all(run.id);
  const invocations = run && db.prepare('SELECT status,transport_status,substr(response,1,600) AS response FROM model_invocations WHERE run_id=? ORDER BY ordinal').all(run.id);
  const receipt = db.prepare(`SELECT t.status AS toolStatus, e.outcome, e.effect_status AS effectStatus,
      r.adopted_at AS adopted, r.spool_deleted_at AS spoolDeleted
    FROM tool_calls t
    LEFT JOIN execution_instances e ON e.id=COALESCE(t.current_execution_id,t.selected_execution_id)
    LEFT JOIN execution_receipts r ON r.execution_id=e.id
    WHERE t.bot_id=? AND t.tool_name='write' ORDER BY t.rowid DESC LIMIT 1`).get('deploy-smoke-bot');
  db.close();
  console.log(JSON.stringify({ run, receipt, tools, invocations }));
  const coreOk = run?.status === 'completed' && receipt?.toolStatus === 'succeeded'
    && receipt?.outcome === 'succeeded' && receipt?.adopted != null;
  const spoolOk = receipt?.spoolDeleted != null;
  if (!coreOk) process.exitCode = run && ['completed', 'failed', 'aborted', 'manual_review'].includes(run.status) ? 3 : 2;
  else if (!spoolOk) process.exitCode = 2;
} else if (mode === 'serve') {
  const load = path => import(pathToFileURL(resolve(release, 'dist', path)).href);
  const { GatewayStore } = await load('modules/store/sqlite-store.js');
  const { ModelRoutingCatalog } = await load('modules/model/routing-catalog.js');
  const { BotRuntime } = await load('modules/runtime/bot-runtime.js');
  const store = await GatewayStore.open(data);
  const catalog = new ModelRoutingCatalog(store);
  const runtime = new BotRuntime(store, { authorizeAdministrator() {} });
  store.transaction(db => {
    catalog.syncConfiguredProviderInTransaction(db, {
      id: 'fixture', name: 'Fixture', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:14318/v1',
      credentialRef: 'QORKBOT_SMOKE_PROVIDER_KEY', priority: 100,
      models: [{ upstreamModelId: 'default', capabilities: ['text', 'streaming', 'tools'] }],
      defaultModelId: 'default', isDefault: true, modelsDiscovered: false,
    });
    const now = Date.now();
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('smoke-admin','user','Admin','{}','active',?)").run(now);
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('smoke-client','user','Client',?,'active',?)")
      .run(JSON.stringify({ roles: ['client'], botIds: ['deploy-smoke-bot'] }), now);
    db.prepare("INSERT INTO api_keys(id,principal_id,key_hash,status) VALUES ('smoke-key','smoke-client',?,'active')")
      .run(createHash('sha256').update('local-deployment-smoke-key-material-123456').digest('hex'));
    runtime.createBotInTransaction(db, 'smoke-admin', {
      id: 'deploy-smoke-bot', name: 'Smoke', workspacePath: workspace, model: 'fixture/default',
      permissionProfile: { tools: { write: true } },
    });
  });
  store.close();
  createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const messages = JSON.parse(body).messages;
    const finished = messages.some(message => message.role === 'tool');
    const frame = value => `data: ${JSON.stringify(value)}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(frame({ choices: [{ index: 0, delta: finished ? { content: 'Done.' } : { tool_calls: [{
      index: 0, id: 'smoke-write', type: 'function',
      function: { name: 'write', arguments: JSON.stringify({ path: 'target.txt', content: 'after\n' }) },
    }] } }] }));
    response.write(frame({ choices: [{ index: 0, delta: {}, finish_reason: finished ? 'stop' : 'tool_calls' }],
      usage: { prompt_tokens: 4, completion_tokens: 2 } }));
    response.end('data: [DONE]\n\n');
  }).listen(14318, '127.0.0.1', () => console.log('Fixture provider ready.'));
} else {
  throw new Error('Expected serve or check.');
}

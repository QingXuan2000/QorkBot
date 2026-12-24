#!/usr/bin/env node
import { createConnection } from 'node:net';

const [socketPath, command, ...args] = process.argv.slice(2);
const usage = `Usage: node scripts/admin-cli.mjs <socket-path> <command> [arguments]

Commands:
  bots
  bot <id>
  create-bot <id> <name> <workspace-path> <model>
  update-bot <id> <revision> <json-update>
  jobs [bot-id]
  job <id>
  create-job <bot-id> <json-job>
  update-job <id> <revision> <json-update>
  pause-job <id> <revision>
  resume-job <id> <revision>
  delete-job <id> <revision>
  run-job <id> <revision> <idempotency-key>
  ops-status
  backup <destination> [quiesce-timeout-ms]
  plan-backup-retention <backup-root>
  prune-backup <backup-root> <backup-id> <reason>
  recover-backup <backup-id> <keep|discard>
  restore-runs
  resolve-restore-run <run-id>
  resume-restore
  cleanup-restore-previous <backup-id> <reason>
  recovery-reviews
  abandon-recovery-review <review-id> <reason>
  alerts [json-filters]
  ack-alert <id>
  pause-system
  drain-system [timeout-ms]
  resume-system
  permissions <id>
  set-permissions <id> <revision> <json-profile>
  heartbeat <bot-id>
  set-heartbeat <bot-id> <revision> <json-update>
  reset-bot <id>
  pause-bot <id>
  resume-bot <id>
  issue-key <name> <client|approver> <bot-id[,bot-id...]>
  keys
  revoke-key <api-key-id>
  secrets
  usage [json-filters]
  budget-status
  reconcile-usage <invocation-id> <json-reconciliation>
  set-secret <name> env:<VARIABLE>
  revoke-secret <name>
  memory <bot-id>
  set-memory <bot-id> <key> <json-value>
  update-memory <bot-id> <entry-id> <revision> <json-value>
  delete-memory <bot-id> <entry-id> <revision>
  global-memory
  set-global-memory <key> <json-value>
  update-global-memory <entry-id> <revision> <json-value>
  delete-global-memory <entry-id> <revision>`;

if (!socketPath || !command) {
  process.stderr.write(`${usage}\n`);
  process.exit(2);
}

let request;
switch (command) {
  case 'bots':
    request = { method: 'GET', path: '/api/bots' };
    break;
  case 'bot':
    if (args.length !== 1) throw new Error(usage);
    request = { method: 'GET', path: `/api/bots/${encodeURIComponent(args[0])}` };
    break;
  case 'create-bot':
    if (args.length !== 4) throw new Error(usage);
    request = {
      method: 'POST', path: '/api/bots',
      body: { id: args[0], name: args[1], workspacePath: args[2], model: args[3] },
    };
    break;
  case 'update-bot':
    if (args.length !== 3) throw new Error(usage);
    request = { method: 'PATCH', path: `/api/bots/${encodeURIComponent(args[0])}`, body: { expectedConfigRevision: Number(args[1]), update: JSON.parse(args[2]) } };
    break;
  case 'jobs':
    if (args.length > 1) throw new Error(usage);
    request = { method: 'GET', path: args[0] ? `/api/bots/${encodeURIComponent(args[0])}/jobs` : '/api/jobs' };
    break;
  case 'ops-status':
    if (args.length !== 0) throw new Error(usage);
    request = { method: 'GET', path: '/api/ops/status' };
    break;
  case 'backup':
    if (args.length < 1 || args.length > 2) throw new Error(usage);
    request = {
      method: 'POST', path: '/api/ops/backup',
      body: { destination: args[0], ...(args[1] !== undefined ? { quiesceTimeoutMs: Number(args[1]) } : {}) },
    };
    break;
  case 'plan-backup-retention':
    if (args.length !== 1 || !args[0].startsWith('/')) throw new Error(usage);
    request = { method: 'GET', path: `/api/ops/backups/retention?root=${encodeURIComponent(args[0])}` };
    break;
  case 'prune-backup':
    if (args.length !== 3 || !args[0].startsWith('/') || args[2].trim().length < 10) throw new Error(usage);
    request = { method: 'POST', path: '/api/ops/backups/retention/prune', body: { root: args[0], backupId: args[1], reason: args[2] } };
    break;
  case 'recover-backup':
    if (args.length !== 2 || !['keep', 'discard'].includes(args[1])) throw new Error(usage);
    request = { method: 'POST', path: '/api/ops/backup/recover', body: { backupId: args[0], action: args[1] } };
    break;
  case 'restore-runs':
    if (args.length !== 0) throw new Error(usage);
    request = { method: 'GET', path: '/api/ops/restore/runs' };
    break;
  case 'resolve-restore-run':
    if (args.length !== 1) throw new Error(usage);
    request = { method: 'POST', path: '/api/ops/restore/resolve-run', body: { runId: args[0], action: 'abandon' } };
    break;
  case 'resume-restore':
    if (args.length !== 0) throw new Error(usage);
    request = { method: 'POST', path: '/api/ops/restore/resume', body: {} };
    break;
  case 'cleanup-restore-previous':
    if (args.length !== 2 || args[1].trim().length < 10) throw new Error(usage);
    request = { method: 'POST', path: '/api/ops/restore/cleanup-previous', body: { backupId: args[0], reason: args[1] } };
    break;
  case 'recovery-reviews':
    if (args.length !== 0) throw new Error(usage);
    request = { method: 'GET', path: '/api/ops/recovery/reviews' };
    break;
  case 'abandon-recovery-review':
    if (args.length !== 2 || args[1].trim().length < 10) throw new Error(usage);
    request = {
      method: 'POST', path: `/api/ops/recovery/reviews/${encodeURIComponent(args[0])}/abandon`,
      body: { reason: args[1] },
    };
    break;
  case 'alerts': {
    if (args.length > 1) throw new Error(usage);
    const filters = args.length ? JSON.parse(args[0]) : {};
    if (!filters || typeof filters !== 'object' || Array.isArray(filters)) throw new Error('Alert filters must be a JSON object.');
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) {
      if (!['limit', 'status'].includes(key) || !['string', 'number'].includes(typeof value)) throw new Error('Invalid alert filter: ' + key);
      query.set(key, String(value));
    }
    request = { method: 'GET', path: '/api/alerts' + (query.size ? '?' + query.toString() : '') };
    break;
  }
  case 'ack-alert':
    if (args.length !== 1) throw new Error(usage);
    request = { method: 'POST', path: `/api/alerts/${encodeURIComponent(args[0])}/acknowledge`, body: {} };
    break;
  case 'drain-system':
    if (args.length > 1 || (args.length === 1 && (!/^\d+$/.test(args[0]) || Number(args[0]) < 100 || Number(args[0]) > 120000))) throw new Error(usage);
    request = { method: 'POST', path: '/api/ops/drain', body: args.length ? { timeoutMs: Number(args[0]) } : {} };
    break;
  case 'pause-system':
  case 'resume-system':
    if (args.length !== 0) throw new Error(usage);
    request = { method: 'POST', path: `/api/ops/${command === 'pause-system' ? 'pause' : 'resume'}` };
    break;
  case 'job':
    if (args.length !== 1) throw new Error(usage);
    request = { method: 'GET', path: `/api/jobs/${encodeURIComponent(args[0])}` };
    break;
  case 'create-job':
    if (args.length !== 2) throw new Error(usage);
    request = { method: 'POST', path: `/api/bots/${encodeURIComponent(args[0])}/jobs`, body: JSON.parse(args[1]) };
    break;
  case 'update-job':
    if (args.length !== 3) throw new Error(usage);
    request = { method: 'PATCH', path: `/api/jobs/${encodeURIComponent(args[0])}`, body: { expectedRevision: Number(args[1]), update: JSON.parse(args[2]) } };
    break;
  case 'pause-job':
  case 'resume-job':
  case 'delete-job':
    if (args.length !== 2) throw new Error(usage);
    request = { method: 'POST', path: `/api/jobs/${encodeURIComponent(args[0])}/${command.replace('-job','')}`, body: { expectedRevision: Number(args[1]) } };
    break;
  case 'run-job':
    if (args.length !== 3) throw new Error(usage);
    request = { method: 'POST', path: `/api/jobs/${encodeURIComponent(args[0])}/run`, body: { expectedRevision: Number(args[1]), idempotencyKey: args[2] } };
    break;
  case 'permissions':
    if (args.length !== 1) throw new Error(usage);
    request = { method: 'GET', path: `/api/bots/${encodeURIComponent(args[0])}/permissions` };
    break;
  case 'heartbeat':
    if (args.length !== 1) throw new Error(usage);
    request = { method: 'GET', path: `/api/bots/${encodeURIComponent(args[0])}/heartbeat` };
    break;
  case 'set-heartbeat': {
    if (args.length !== 3) throw new Error(usage);
    const update = JSON.parse(args[2]);
    if (!update || typeof update !== 'object' || Array.isArray(update)
      || Object.keys(update).some((key) => !['enabled','intervalMs'].includes(key))
      || Object.keys(update).length === 0 || !Number.isSafeInteger(Number(args[1])) || Number(args[1]) < 0) {
      throw new Error('Heartbeat update must be a supported JSON object and revision.');
    }
    request = { method: 'PATCH', path: `/api/bots/${encodeURIComponent(args[0])}/heartbeat`, body: { expectedRevision: Number(args[1]), ...update } };
    break;
  }
  case 'set-permissions':
    if (args.length !== 3) throw new Error(usage);
    request = { method: 'PATCH', path: `/api/bots/${encodeURIComponent(args[0])}/permissions`, body: { expectedConfigRevision: Number(args[1]), profile: JSON.parse(args[2]) } };
    break;
  case 'reset-bot':
    if (args.length !== 1) throw new Error(usage);
    request = { method: 'POST', path: `/api/bots/${encodeURIComponent(args[0])}/reset` };
    break;
  case 'pause-bot':
  case 'resume-bot':
    if (args.length !== 1) throw new Error(usage);
    request = { method: 'POST', path: `/api/bots/${encodeURIComponent(args[0])}/${command === 'pause-bot' ? 'pause' : 'resume'}` };
    break;
  case 'memory':
    if (args.length !== 1) throw new Error(usage);
    request = { method: 'GET', path: '/api/bots/' + encodeURIComponent(args[0]) + '/memory' };
    break;
  case 'set-memory':
    if (args.length !== 3) throw new Error(usage);
    request = { method: 'POST', path: '/api/bots/' + encodeURIComponent(args[0]) + '/memory', body: { key: args[1], value: JSON.parse(args[2]) } };
    break;
  case 'update-memory':
    if (args.length !== 4) throw new Error(usage);
    request = { method: 'PATCH', path: '/api/bots/' + encodeURIComponent(args[0]) + '/memory/' + encodeURIComponent(args[1]), body: { expectedRevision: Number(args[2]), value: JSON.parse(args[3]) } };
    break;
  case 'delete-memory':
    if (args.length !== 3) throw new Error(usage);
    request = { method: 'DELETE', path: '/api/bots/' + encodeURIComponent(args[0]) + '/memory/' + encodeURIComponent(args[1]), body: { expectedRevision: Number(args[2]) } };
    break;
  case 'global-memory':
    if (args.length !== 0) throw new Error(usage);
    request = { method: 'GET', path: '/api/global/memory' };
    break;
  case 'set-global-memory':
    if (args.length !== 2) throw new Error(usage);
    request = { method: 'POST', path: '/api/global/memory', body: { key: args[0], value: JSON.parse(args[1]) } };
    break;
  case 'update-global-memory':
    if (args.length !== 3) throw new Error(usage);
    request = { method: 'PATCH', path: '/api/global/memory/' + encodeURIComponent(args[0]), body: { expectedRevision: Number(args[1]), value: JSON.parse(args[2]) } };
    break;
  case 'delete-global-memory':
    if (args.length !== 2) throw new Error(usage);
    request = { method: 'DELETE', path: '/api/global/memory/' + encodeURIComponent(args[0]), body: { expectedRevision: Number(args[1]) } };
    break;
  case 'issue-key': {
    if (args.length !== 3 || !['client', 'approver'].includes(args[1])) throw new Error(usage);
    const botIds = args[2].split(',').filter(Boolean);
    request = { method: 'POST', path: '/api/api-keys', body: { name: args[0], roles: [args[1]], botIds } };
    break;
  }
  case 'keys':
    request = { method: 'GET', path: '/api/api-keys' };
    break;
  case 'audit':
    request = { method: 'GET', path: '/api/audit' };
    break;
  case 'secrets':
    request = { method: 'GET', path: '/api/secrets' };
    break;
  case 'usage': {
    if (args.length > 1) throw new Error(usage);
    const filters = args.length ? JSON.parse(args[0]) : {};
    if (!filters || typeof filters !== 'object' || Array.isArray(filters)) throw new Error('Usage filters must be a JSON object.');
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) {
      if (!['limit','offset','botId','logicalModelId','channelId','usageStatus','costStatus','from','to'].includes(key)
        || !['string','number'].includes(typeof value)) throw new Error('Invalid usage filter: ' + key);
      query.set(key, String(value));
    }
    request = { method: 'GET', path: '/api/model-gateway/usage' + (query.size ? '?' + query.toString() : '') };
    break;
  }
  case 'budget-status':
    if (args.length !== 0) throw new Error(usage);
    request = { method: 'GET', path: '/api/model-gateway/budget' };
    break;
  case 'reconcile-usage': {
    if (args.length !== 2) throw new Error(usage);
    const input = JSON.parse(args[1]);
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['expectedRevision','inputTokens','outputTokens','costMicros','currency','evidenceRef','reason'].includes(key))
      || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
      throw new Error('Reconciliation input must be a supported JSON object.');
    }
    request = { method: 'POST', path: `/api/model-gateway/usage/${encodeURIComponent(args[0])}/reconcile`, body: input };
    break;
  }
  case 'set-secret':
    if (args.length !== 2) throw new Error(usage);
    request = { method: 'PUT', path: `/api/secrets/${encodeURIComponent(args[0])}`, body: { provider: 'env', externalRef: args[1] } };
    break;
  case 'revoke-secret':
    if (args.length !== 1) throw new Error(usage);
    request = { method: 'DELETE', path: `/api/secrets/${encodeURIComponent(args[0])}` };
    break;
  case 'revoke-key':
    if (args.length !== 1) throw new Error(usage);
    request = { method: 'DELETE', path: `/api/api-keys/${encodeURIComponent(args[0])}` };
    break;
  default:
    process.stderr.write(`${usage}\n`);
    process.exit(2);
}

const response = await new Promise((resolve, reject) => {
  const socket = createConnection(socketPath);
  let output = '';
  socket.setTimeout(300_000, () => socket.destroy(new Error('Admin Socket timed out.')));
  socket.once('connect', () => socket.end(`${JSON.stringify(request)}\n`));
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => { output += chunk; });
  socket.once('error', reject);
  socket.once('end', () => {
    try { resolve(JSON.parse(output.trim())); }
    catch { reject(new Error('Admin Socket returned an invalid response.')); }
  });
});

process.stdout.write(`${JSON.stringify(response, null, 2)}\n`);
if (!response?.ok) process.exitCode = 1;

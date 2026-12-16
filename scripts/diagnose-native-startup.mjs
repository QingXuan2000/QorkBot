import { fork } from 'node:child_process';
import { resolve } from 'node:path';

const release = process.argv[2];
if (!release) throw new Error('Pass the standalone Gateway release directory.');

async function probe(role) {
  const identity = `deployment-diagnostic-${role}`;
  const env = {
    ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
    ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
    ...(process.env.SYSTEMD_BUS_ADDRESS ? { SYSTEMD_BUS_ADDRESS: process.env.SYSTEMD_BUS_ADDRESS } : {}),
    [role === 'worker' ? 'QORKBOT_WORKER_IDENTITY' : 'QORKBOT_SUPERVISOR_ID']: identity,
  };
  const child = fork(resolve(release, 'dist', role, 'index.js'), [], {
    env, execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  let messageType;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  child.on('message', message => {
    messageType = message?.type;
    child.kill('SIGTERM');
  });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000);
  const result = await new Promise(resolveResult => {
    child.once('error', error => resolveResult({ error: error.message }));
    child.once('close', (code, signal) => resolveResult({ code, signal }));
  });
  clearTimeout(timeout);
  const ready = messageType === `${role}.ready`;
  console.log(JSON.stringify({ role, ready, messageType, ...result, ...(stderr ? { stderr } : {}) }));
  return ready;
}

for (const role of ['supervisor', 'worker']) {
  if (!await probe(role)) process.exitCode = 1;
}

import { spawn } from 'node:child_process';
import { statSync, watch } from 'node:fs';
import { resolve } from 'node:path';

const args = [];
const watchPaths = [];
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--watch-path=')) watchPaths.push(resolve(arg.slice('--watch-path='.length)));
  else args.push(arg);
}
if (!args.length) throw new Error('Pass the Gateway Node.js entry arguments.');
let child;
let stopping = false;
let restartRequested = false;
let restartTimer;
const watchers = [];

function closeWatchers() {
  for (const watcher of watchers.splice(0)) watcher.close();
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = undefined;
}

function launch() {
  restartRequested = false;
  child = spawn(process.execPath, args, {
    stdio: 'inherit',
    env: { ...process.env, QORKBOT_SUPERVISED_RESTART: '1' },
  });
  child.on('error', (error) => { console.error(error); process.exitCode = 1; });
  child.on('exit', (code, signal) => {
    child = undefined;
    if (stopping) return;
    if (restartRequested || code === 75) {
      if (restartTimer) clearTimeout(restartTimer);
      restartTimer = undefined;
      launch();
      return;
    }
    closeWatchers();
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}

function requestRestart() {
  if (stopping) return;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = undefined;
    restartRequested = true;
    if (child) child.kill('SIGTERM');
    else launch();
  }, 150);
}

for (const path of watchPaths) {
  const stats = statSync(path);
  const watcher = watch(path, stats.isDirectory() ? { recursive: true } : {}, () => requestRestart());
  watcher.on('error', (error) => console.error(error));
  watchers.push(watcher);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopping = true;
    closeWatchers();
    child?.kill(signal);
  });
}
launch();

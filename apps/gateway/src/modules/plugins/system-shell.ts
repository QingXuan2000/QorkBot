import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sensitivePath } from '../execution/tool-permission-engine.js';
import type { PluginTool } from './tool-registry.js';

const exec = promisify(execFile);
const LIMIT = 65_536;
const HOST_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export interface ShellSandboxOptions {
  root: string;
  writable: boolean;
  hostFilesystem: boolean;
  network: boolean;
  masks: string[];
  command: string;
  home?: string;
}

/** Build the bubblewrap arguments for the shell sandbox. */
export function shellBubblewrapArgs(options: ShellSandboxOptions): string[] {
  const { root, writable, hostFilesystem, network, masks, command } = options;
  const isolation = [
    '--unshare-all',
    ...(network ? ['--share-net'] : []),
    '--uid', '0', '--gid', '0', '--cap-drop', 'ALL',
  ];
  if (hostFilesystem) {
    return [
      ...isolation,
      writable ? '--bind' : '--ro-bind', '/', '/',
      '--proc', '/proc', '--dev', '/dev',
      '--clearenv',
      '--setenv', 'PATH', HOST_PATH,
      '--setenv', 'HOME', options.home ?? homedir(),
      '--chdir', root,
      '--', '/bin/sh', '-c', command,
    ];
  }
  return [
    ...isolation,
    '--ro-bind', '/usr', '/usr',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    writable ? '--bind' : '--ro-bind', root, '/workspace/bot',
    '--proc', '/proc', '--dev', '/dev', '--size', '8388608', '--tmpfs', '/tmp',
    ...masks,
    '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', '/workspace/bot',
    '--chdir', '/workspace/bot',
    '--', '/bin/sh', '-c', command,
  ];
}

/** Mount only the workspace and runtime in a Linux sandbox. Never fall back to host execution. */
async function protectedMounts(root: string): Promise<string[]> {
  const mounts: string[] = [];
  let count = 0;
  async function visit(dir: string, relative: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (++count > 50_000) throw new Error('shell_workspace_scan_limit');
      const rel = relative ? relative + '/' + entry.name : entry.name;
      const path = join(dir, entry.name);
      if (sensitivePath(rel) || entry.name === '.git') {
        mounts.push('--tmpfs', '/workspace/bot/' + rel);
        // Files need a read-only empty file mount; directories use tmpfs.
        if (!entry.isDirectory()) mounts.splice(mounts.length - 2, 2, '--ro-bind', '/dev/null', '/workspace/bot/' + rel);
      } else if (entry.isDirectory()) await visit(path, rel);
    }
  }
  await visit(root, '');
  return mounts;
}

export function createSystemShellTool(
  workspaceWritable: () => boolean = () => false,
  hostFilesystem = false,
): PluginTool {
  return {
    risk: 'policy',
    descriptor: {
      name: 'shell',
      description: hostFilesystem
        ? 'Run Linux /bin/sh with full access to the local filesystem; the Bot workspace is the default working directory. Network is disabled unless explicitly requested and approved. Requires systemd user units and bubblewrap.'
        : 'Run Linux /bin/sh in the Bot workspace sandbox. Network is disabled unless explicitly requested and approved. Requires systemd user units and bubblewrap.',
      parameters: {
        type: 'object', properties: {
          command: { type: 'string', maxLength: 8192 },
          timeout: { type: 'integer', minimum: 1, maximum: 60000 },
          network: { type: 'boolean' },
        }, required: ['command'], additionalProperties: false,
      },
    },
    validate(args) {
      return typeof args.command === 'string' && args.command.trim().length > 0 && !args.command.includes('\0')
        && Buffer.byteLength(args.command) <= 8192
        && (args.timeout === undefined || Number.isSafeInteger(args.timeout) && Number(args.timeout) >= 1 && Number(args.timeout) <= 60000)
        && (args.network === undefined || typeof args.network === 'boolean')
        && Object.keys(args).every(key => ['command','timeout','network'].includes(key));
    },
    async execute(args, context) {
      if (process.platform !== 'linux') return { ok: false, error: 'shell_sandbox_unavailable' };
      context.signal.throwIfAborted();
      const root = await realpath(context.workspacePath);
      if (!(await stat(root)).isDirectory() || root === '/') throw new Error('shell_workspace_invalid');
      const masks = hostFilesystem ? [] : await protectedMounts(root);
      const unit = 'qorkbot-shell-' + randomUUID();
      const timeout = Number(args.timeout ?? 15000);
      const argv = [
        '--user','--quiet','--wait','--pipe','--collect','--unit=' + unit,
        '--property=NoNewPrivileges=yes','--property=KillMode=control-group',
        '--property=RuntimeMaxSec=' + Math.ceil(timeout / 1000) + 's',
        '--property=MemoryMax=134217728','--property=TasksMax=32','--property=CPUQuota=50%',
        '--', '/usr/bin/bwrap',
        ...shellBubblewrapArgs({
          root,
          writable: workspaceWritable(),
          hostFilesystem,
          network: args.network === true,
          masks,
          command: String(args.command),
        }),
      ];
      return await new Promise((resolve, reject) => {
        const child = spawn('/usr/bin/systemd-run', argv, { stdio: ['ignore','pipe','pipe'], env: process.env });
        const stdout: Buffer[] = [], stderr: Buffer[] = [];
        let out = 0, err = 0, stopped = false;
        const stop = () => {
          if (stopped) return;
          stopped = true;
          void exec('/usr/bin/systemctl', ['--user','stop',unit], { timeout: 5000 }).catch(() => {});
          child.kill('SIGKILL');
        };
        const timer = setTimeout(stop, timeout + 2000);
        context.signal.addEventListener('abort', stop, { once: true });
        if (context.signal.aborted) stop();
        child.stdout.on('data', (chunk: Buffer) => { out += chunk.length; if (out > LIMIT) stop(); else stdout.push(chunk); });
        child.stderr.on('data', (chunk: Buffer) => { err += chunk.length; if (err > LIMIT) stop(); else stderr.push(chunk); });
        const cleanup = () => { clearTimeout(timer); context.signal.removeEventListener('abort', stop); };
        child.once('error', error => { cleanup(); reject(error); });
        child.once('close', code => {
          cleanup();
          if (stopped || code === null) { reject(new Error('shell_outcome_requires_review')); return; }
          resolve({ ok: code === 0, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), exitCode: code });
        });
      });
    },
  };
}

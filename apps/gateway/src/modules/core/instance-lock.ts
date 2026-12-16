import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, open, readFile, realpath } from 'node:fs/promises';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { hostname } from 'node:os';
import { join, relative, sep } from 'node:path';

const localFilesystems = new Set(['btrfs', 'ext2', 'ext3', 'ext4', 'overlay', 'tmpfs', 'xfs', 'zfs']);
const lockReadyMarker = 'QORKBOT_INSTANCE_LOCKED\n';

export class GatewayInstanceAlreadyActiveError extends Error {
  constructor() {
    super('Another Gateway process already owns this Data Directory.');
    this.name = 'GatewayInstanceAlreadyActiveError';
  }
}

function unescapeMountField(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

async function assertLocalFilesystem(canonicalPath: string): Promise<void> {
  if (process.platform !== 'linux') throw new Error('Gateway Instance Lock requires a Linux local filesystem.');
  const mounts = await readFile('/proc/self/mountinfo', 'utf8');
  let selected: { mountPoint: string; type: string } | undefined;
  for (const line of mounts.split('\n')) {
    const fields = line.split(' ');
    const separator = fields.indexOf('-');
    if (separator < 0 || !fields[4] || !fields[separator + 1]) continue;
    const mountPoint = unescapeMountField(fields[4]);
    const rel = relative(mountPoint, canonicalPath);
    if (rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !rel.startsWith(sep))) {
      if (!selected || mountPoint.length > selected.mountPoint.length) selected = { mountPoint, type: fields[separator + 1]! };
    }
  }
  if (!selected || !localFilesystems.has(selected.type)) {
    throw new Error(`Gateway Data Directory is not on a verified local filesystem (type=${selected?.type ?? 'unknown'}).`);
  }
}

export class GatewayInstanceLock {
  readonly instanceId = randomUUID();
  readonly canonicalDataDir: string;
  #released = false;
  #lost = false;
  #lossHandler: (error: Error) => void;

  private constructor(
    canonicalDataDir: string,
    private readonly lockPath: string,
    private readonly child: ChildProcessWithoutNullStreams,
    onLost: (error: Error) => void,
  ) {
    this.canonicalDataDir = canonicalDataDir;
    this.#lossHandler = onLost;
    this.child.once('exit', (code, signal) => {
      if (this.#released) return;
      this.#lost = true;
      this.#lossHandler(new Error(`Gateway OS Instance Lock exited unexpectedly (code=${String(code)}, signal=${String(signal)}).`));
    });
    this.child.once('error', (error) => {
      if (this.#released) return;
      this.#lost = true;
      this.#lossHandler(error);
    });
  }

  static async acquire(dataDir: string, onLost: (error: Error) => void = () => undefined): Promise<GatewayInstanceLock> {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const canonicalDataDir = await realpath(dataDir);
    await assertLocalFilesystem(canonicalDataDir);
    await chmod(canonicalDataDir, 0o700);
    const lockPath = join(canonicalDataDir, '.qorkbot-gateway.lock');
    const lockFile = await open(lockPath, constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      if (!(await lockFile.stat()).isFile()) throw new Error('Gateway Instance Lock path is not a regular file.');
      await chmod(lockPath, 0o600);
      const child = spawn('flock', ['--conflict-exit-code', '73', '--nonblock', '--exclusive', lockPath, 'sh', '-c', 'printf "QORKBOT_INSTANCE_LOCKED\\n"; exec cat'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let output = '';
      let diagnostics = '';
      let acquired = false;
      let lock: GatewayInstanceLock | undefined;
      await new Promise<void>((resolveReady, rejectReady) => {
        let settled = false;
        const timer = setTimeout(() => finish(new Error('Timed out acquiring Gateway OS Instance Lock.')), 5_000);
        const cleanup = () => {
          clearTimeout(timer);
          child.stdout.off('data', onStdout);
          child.stderr.off('data', onStderr);
          child.off('error', onError);
          child.off('exit', onExit);
        };
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (error) rejectReady(error);
          else resolveReady();
        };
        const onStdout = (chunk: Buffer | string) => {
          output += chunk.toString();
          if (output.includes(lockReadyMarker)) {
            acquired = true;
            lock = new GatewayInstanceLock(canonicalDataDir, lockPath, child, onLost);
            finish();
          } else if (output.length > 128) {
            finish(new Error('Gateway OS Instance Lock returned an invalid handshake.'));
          }
        };
        const onStderr = (chunk: Buffer | string) => { diagnostics = (diagnostics + chunk.toString()).slice(-1024); };
        const onError = (error: Error) => finish(error);
        const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
          if (acquired) return;
          if (code === 73) finish(new GatewayInstanceAlreadyActiveError());
          else finish(new Error(`Gateway OS Instance Lock exited before acquisition (code=${String(code)}, signal=${String(signal)}, detail=${diagnostics.trim()}).`));
        };
        child.stdout.on('data', onStdout);
        child.stderr.on('data', onStderr);
        child.once('error', onError);
        child.once('exit', onExit);
      }).catch(async (error: unknown) => {
        child.stdin.end();
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        throw error;
      });

      if (!lock) throw new Error('Gateway OS Instance Lock handshake completed without an owner handle.');
      try {
        const metadata = JSON.stringify({ instanceId: lock.instanceId, pid: process.pid, hostname: hostname(), acquiredAt: Date.now() }) + '\n';
        await lockFile.truncate(0);
        await lockFile.writeFile(metadata, 'utf8');
        await lockFile.sync();
        lock.assertHeld();
        return lock;
      } catch (error) {
        await lock.release();
        throw error;
      }
    } finally {
      await lockFile.close();
    }
  }

  get isHeld(): boolean { return !this.#released && !this.#lost && this.child.exitCode === null && this.child.signalCode === null; }

  assertHeld(): void {
    if (!this.isHeld) throw new Error('Gateway OS Instance Lock is no longer held.');
  }

  async release(): Promise<void> {
    if (this.#released) return;
    this.#released = true;
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill('SIGTERM');
        resolve();
      }, 3_000);
      this.child.once('exit', () => { clearTimeout(timer); resolve(); });
      this.child.stdin.end();
    });
  }
}

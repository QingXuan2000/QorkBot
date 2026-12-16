import { execFileSync } from 'node:child_process';
import { mkdir, open, lstat, realpath, readdir, rmdir, stat, statfs, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const supportedFilesystemTypes = new Set([0xEF53, 0x58465342, 0x9123683E]);
const inodeName = /^reserve-[0-9]{6}$/;

export interface ControlPlaneCapacityPolicy {
  reserveBytes: number;
  reserveInodes: number;
  minimumFreeBytes: number;
  minimumFreeInodes: number;
}

export interface ControlPlaneCapacitySnapshot {
  status: 'protected' | 'released' | 'unavailable';
  filesystemType: number | null;
  freeBytes: number | null;
  freeInodes: number | null;
  reserveBytes: number;
  reserveInodes: number;
  checkedAt: number;
}

const defaultPolicy: ControlPlaneCapacityPolicy = {
  reserveBytes: 536_870_912,
  reserveInodes: 2_048,
  minimumFreeBytes: 5_368_709_120,
  minimumFreeInodes: 8_192,
};

/**
 * Holds physically allocated headroom on the control-plane filesystem.
 * It only reports protected after fallocate allocation and inode reservation are verified.
 */
export class ControlPlaneCapacityProtection {
  #operation: Promise<ControlPlaneCapacitySnapshot> | undefined;
  #released = false;

  constructor(
    private readonly dataDirectory: string,
    private readonly policy: ControlPlaneCapacityPolicy = defaultPolicy,
    private readonly now: () => number = Date.now,
    private readonly allocate: (path: string, bytes: number) => void = (path, bytes) => {
      execFileSync('/usr/bin/fallocate', ['--length', String(bytes), path], {
        timeout: 15_000, stdio: 'ignore',
      });
    },
  ) {
    if (![policy.reserveBytes, policy.reserveInodes, policy.minimumFreeBytes, policy.minimumFreeInodes]
      .every(Number.isSafeInteger) || policy.reserveBytes < 1 || policy.reserveInodes < 1
      || policy.minimumFreeBytes < 1 || policy.minimumFreeInodes < 1) {
      throw new RangeError('Control-plane capacity protection policy must use positive safe integers.');
    }
  }

  async ensureProtection(): Promise<ControlPlaneCapacitySnapshot> {
    if (this.#operation) return this.#operation;
    this.#operation = this.#ensure().finally(() => { this.#operation = undefined; });
    return this.#operation;
  }

  async snapshot(): Promise<ControlPlaneCapacitySnapshot> {
    try {
      const root = await realpath(this.dataDirectory);
      const filesystem = await statfs(root);
      const rootMetadata = await stat(root);
      const paths = this.#paths(root);
      const [reserve, inodeDirectory] = await Promise.all([
        this.#regularFile(paths.bytesFile),
        this.#ownedDirectory(paths.inodeDirectory),
      ]);
      if (!supportedFilesystemTypes.has(Number(filesystem.type)) || !reserve || !inodeDirectory) {
        return this.#released ? this.#releasedSnapshot(Number(filesystem.type)) : this.#unavailable(Number(filesystem.type));
      }
      const blocks = Number(reserve.blocks) * 512;
      const inodeEntries = await readdir(paths.inodeDirectory);
      const inodeDirectoryMetadata = await stat(paths.inodeDirectory);
      if (reserve.dev !== rootMetadata.dev || inodeDirectoryMetadata.dev !== rootMetadata.dev
        || blocks < this.policy.reserveBytes || inodeEntries.length < this.policy.reserveInodes
        || inodeEntries.some((name) => !inodeName.test(name))) return this.#unavailable(Number(filesystem.type));
      for (let i = 0; i < this.policy.reserveInodes; i += 1) {
        if (!await this.#regularFile(join(paths.inodeDirectory, 'reserve-' + String(i).padStart(6, '0')))) {
          return this.#unavailable(Number(filesystem.type));
        }
      }
      const freeBytes = Number(filesystem.bavail) * Number(filesystem.bsize);
      const freeInodes = Number(filesystem.ffree);
      if (![freeBytes, freeInodes].every(Number.isSafeInteger) || freeBytes < 0 || freeInodes < 0
        || freeBytes < this.policy.minimumFreeBytes || freeInodes < this.policy.minimumFreeInodes) {
        return { status: 'unavailable', filesystemType: Number(filesystem.type), freeBytes, freeInodes,
          reserveBytes: blocks, reserveInodes: inodeEntries.length, checkedAt: this.now() };
      }
      this.#released = false;
      return { status: 'protected', filesystemType: Number(filesystem.type), freeBytes, freeInodes,
        reserveBytes: blocks, reserveInodes: inodeEntries.length, checkedAt: this.now() };
    } catch { return this.#unavailable(); }
  }

  /** Releases only the preallocated reserve, leaving the Gateway paused until protection is restored. */
  async releaseForEmergency(): Promise<ControlPlaneCapacitySnapshot> {
    if (this.#operation) await this.#operation;
    // Keep concurrent ensure calls from recreating the reserve while it is being released.
    if (this.#operation) return this.releaseForEmergency();
    this.#operation = this.#release().finally(() => { this.#operation = undefined; });
    return this.#operation;
  }

  async #release(): Promise<ControlPlaneCapacitySnapshot> {
    try {
      const root = await realpath(this.dataDirectory);
      const { bytesFile, inodeDirectory } = this.#paths(root);
      const reserveExists = await this.#exists(bytesFile);
      if (reserveExists) {
        if (!await this.#regularFile(bytesFile)) return this.#unavailable();
        await unlink(bytesFile);
      }
      const inodeDirectoryExists = await this.#exists(inodeDirectory);
      if (inodeDirectoryExists) {
        if (!await this.#ownedDirectory(inodeDirectory)) return this.#unavailable();
        const entries = await readdir(inodeDirectory);
        if (entries.some((name) => !inodeName.test(name))) return this.#unavailable();
        for (const name of entries) {
          const path = join(inodeDirectory, name);
          if (!await this.#regularFile(path)) return this.#unavailable();
          await unlink(path);
        }
        await rmdir(inodeDirectory);
      }
      this.#released = true;
      return this.#releasedSnapshot(Number((await statfs(root)).type));
    } catch { return this.#unavailable(); }
  }

  async #ensure(): Promise<ControlPlaneCapacitySnapshot> {
    try {
      await mkdir(this.dataDirectory, { recursive: true, mode: 0o700 });
      const root = await realpath(resolve(this.dataDirectory));
      const filesystem = await statfs(root);
      const rootMetadata = await stat(root);
      if (!supportedFilesystemTypes.has(Number(filesystem.type))) return this.#unavailable(Number(filesystem.type));
      const { bytesFile, inodeDirectory } = this.#paths(root);
      await this.#createOrValidateFile(bytesFile, this.policy.reserveBytes);
      await mkdir(inodeDirectory, { recursive: false, mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      if (!await this.#ownedDirectory(inodeDirectory) || (await stat(inodeDirectory)).dev !== rootMetadata.dev) return this.#unavailable(Number(filesystem.type));
      for (let i = 0; i < this.policy.reserveInodes; i += 1) {
        const path = join(inodeDirectory, 'reserve-' + String(i).padStart(6, '0'));
        await this.#createOrValidateFile(path, 0);
      }
      const result = await this.snapshot();
      if (result.status !== 'protected') return result;
      this.#released = false;
      return result;
    } catch { return this.#unavailable(); }
  }

  async #createOrValidateFile(path: string, bytes: number): Promise<void> {
    let file = await this.#regularFile(path);
    if (!file) {
      try {
        const handle = await open(path, 'wx', 0o600);
        await handle.close();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      file = await this.#regularFile(path);
    }
    if (!file) throw new Error('capacity_reserve_file_invalid');
    if (bytes > 0 && Number(file.blocks) * 512 < bytes) this.allocate(path, bytes);
    const verified = await this.#regularFile(path);
    if (!verified || Number(verified.size) < bytes || (bytes > 0 && Number(verified.blocks) * 512 < bytes)) {
      throw new Error('capacity_reserve_allocation_unverified');
    }
  }

  async #exists(path: string): Promise<boolean> {
    try { await lstat(path); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async #regularFile(path: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
    try {
      const metadata = await lstat(path);
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1
        || (typeof process.getuid === 'function' && metadata.uid !== process.getuid())
        || (metadata.mode & 0o077) !== 0) return undefined;
      return metadata;
    } catch { return undefined; }
  }

  async #ownedDirectory(path: string): Promise<boolean> {
    try {
      const metadata = await lstat(path);
      return metadata.isDirectory() && !metadata.isSymbolicLink()
        && (typeof process.getuid !== 'function' || metadata.uid === process.getuid())
        && (metadata.mode & 0o077) === 0;
    } catch { return false; }
  }

  #paths(root: string): { bytesFile: string; inodeDirectory: string } {
    return { bytesFile: join(root, '.qorkbot-control-plane-reserve'), inodeDirectory: join(root, '.qorkbot-inode-reserve') };
  }

  #unavailable(filesystemType: number | null = null): ControlPlaneCapacitySnapshot {
    const value = { status: 'unavailable' as const, filesystemType, freeBytes: null, freeInodes: null,
      reserveBytes: 0, reserveInodes: 0, checkedAt: this.now() };
    return { ...value };
  }

  #releasedSnapshot(filesystemType: number | null): ControlPlaneCapacitySnapshot {
    const value = { status: 'released' as const, filesystemType, freeBytes: null, freeInodes: null,
      reserveBytes: 0, reserveInodes: 0, checkedAt: this.now() };
    return { ...value };
  }
}

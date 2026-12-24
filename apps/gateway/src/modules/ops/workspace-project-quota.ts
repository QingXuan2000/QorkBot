import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath, statfs } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const EXT4_SUPER_MAGIC = 0xef53;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_MANIFEST_ROWS = 100_000;
const MANIFEST_HEADER = 'bot_id\tproject_id\tworkspace_sha256\thard_bytes\thard_inodes';

export interface WorkspaceProjectQuotaStatfs {
  type: number;
  bsize: number;
  blocks: number;
  bavail: number;
  files: number;
  ffree: number;
}

export interface WorkspaceProjectAttributes {
  projectId: number;
  inheritsProjectId: boolean;
}

export interface WorkspaceProjectQuotaProbe {
  statfs(path: string): Promise<WorkspaceProjectQuotaStatfs>;
  projectAttributes(path: string): Promise<WorkspaceProjectAttributes>;
}

interface ManifestEntry {
  botId: string;
  projectId: number;
  workspaceSha256: string;
  hardBytes: number;
  hardInodes: number;
}

export interface WorkspaceProjectQuotaVerifierOptions {
  manifestPath?: string;
  requireRootOwnedManifest?: boolean;
  probe?: WorkspaceProjectQuotaProbe;
}

export interface WorkspaceProjectQuotaTarget {
  botId: string;
  workspacePath: string;
}

export interface WorkspaceProjectQuotaBatchResult {
  verified: boolean;
  checkedBotCount: number;
  failedBotIds: string[];
}

function readProjectAttributes(path: string): Promise<WorkspaceProjectAttributes> {
  const executable = process.env.QORKBOT_LSATTR_PATH || '/usr/bin/lsattr';
  return new Promise((resolveAttributes, reject) => {
    execFile(executable, ['-pd', '--', path], {
      encoding: 'utf8',
      timeout: 1_000,
      maxBuffer: 4_096,
    }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      const lines = stdout.trim().split(/\r?\n/);
      if (lines.length !== 1) {
        reject(new Error('project_attribute_output_invalid'));
        return;
      }
      const match = /^([0-9]+)\s+(\S+)\s+(.+)$/.exec(lines[0]!);
      const projectId = match ? Number(match[1]) : NaN;
      if (!match || !Number.isSafeInteger(projectId) || projectId < 1) {
        reject(new Error('project_attribute_output_invalid'));
        return;
      }
      resolveAttributes({ projectId, inheritsProjectId: match[2]!.includes('P') });
    });
  });
}

function parseManifest(content: string): Map<string, ManifestEntry> | undefined {
  if (content.includes('\0')) return undefined;
  const lines = content.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length < 2 || lines.length > MAX_MANIFEST_ROWS + 1 || lines[0] !== MANIFEST_HEADER) return undefined;

  const entries = new Map<string, ManifestEntry>();
  const workspaceDigests = new Set<string>();
  for (const line of lines.slice(1)) {
    const fields = line.split('\t');
    if (fields.length !== 5) return undefined;
    const [botId, rawProjectId, workspaceSha256, rawHardBytes, rawHardInodes] = fields as [string, string, string, string, string];
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(botId)
      || !/^[1-9][0-9]{0,9}$/.test(rawProjectId)
      || !/^[a-f0-9]{64}$/.test(workspaceSha256)
      || !/^[1-9][0-9]{0,15}$/.test(rawHardBytes)
      || !/^[1-9][0-9]{0,11}$/.test(rawHardInodes)) return undefined;
    const projectId = Number(rawProjectId);
    const hardBytes = Number(rawHardBytes);
    const hardInodes = Number(rawHardInodes);
    if (!Number.isSafeInteger(projectId) || projectId > 4_294_967_295
      || !Number.isSafeInteger(hardBytes) || hardBytes < 4_096
      || !Number.isSafeInteger(hardInodes) || hardInodes > 1_000_000_000_000
      || entries.has(botId) || workspaceDigests.has(workspaceSha256)) return undefined;
    entries.set(botId, { botId, projectId, workspaceSha256, hardBytes, hardInodes });
    workspaceDigests.add(workspaceSha256);
  }
  return entries;
}

export class WorkspaceProjectQuotaVerifier {
  private readonly manifestPath: string;
  private readonly requireRootOwnedManifest: boolean;
  private readonly probe: WorkspaceProjectQuotaProbe;

  constructor(options: WorkspaceProjectQuotaVerifierOptions = {}) {
    this.manifestPath = resolve(options.manifestPath
      ?? join(process.env.QORKBOT_QUOTA_REGISTRY_DIR || '/etc/qorkbot', 'project-quotas.tsv'));
    this.requireRootOwnedManifest = options.requireRootOwnedManifest ?? true;
    this.probe = options.probe ?? {
      statfs: async (path) => statfs(path),
      projectAttributes: readProjectAttributes,
    };
  }

  async verify(botId: string, workspacePath: string, requiredAdditionalBytes: number): Promise<boolean> {
    const result = await this.verifyMany([{ botId, workspacePath }], requiredAdditionalBytes);
    return result.verified;
  }

  /** Verify a restore staging directory against the final path's registered project. */
  async verifyRestoreStage(botId: string, stagePath: string, finalPath: string): Promise<boolean> {
    try {
      const entry = (await this.#readManifest()).get(botId);
      return !!entry && await this.#verifyTarget({ botId, workspacePath: stagePath }, entry, 0, finalPath);
    } catch { return false; }
  }

  /** Read the trusted manifest once, then verify every active Bot workspace before publishing mutation tools. */
  async verifyMany(targets: readonly WorkspaceProjectQuotaTarget[], requiredAdditionalBytes: number): Promise<WorkspaceProjectQuotaBatchResult> {
    const failedBotIds = new Set<string>();
    let entries: Map<string, ManifestEntry>;
    try {
      entries = await this.#readManifest();
    } catch {
      return { verified: false, checkedBotCount: targets.length, failedBotIds: targets.map((target) => target.botId) };
    }
    let cursor = 0;
    const verifyNext = async (): Promise<void> => {
      while (true) {
        const index = cursor++;
        if (index >= targets.length) return;
        const target = targets[index]!;
        const entry = entries.get(target.botId);
        if (!entry || !await this.#verifyTarget(target, entry, requiredAdditionalBytes)) failedBotIds.add(target.botId);
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, targets.length) }, () => verifyNext()));
    const failed = [...failedBotIds].sort();
    return { verified: targets.length > 0 && failed.length === 0, checkedBotCount: targets.length, failedBotIds: failed };
  }

  async #verifyTarget(target: WorkspaceProjectQuotaTarget, entry: ManifestEntry, requiredAdditionalBytes: number, registeredPath = target.workspacePath): Promise<boolean> {
    const { botId, workspacePath } = target;
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(botId)
      || !workspacePath.startsWith('/')
      || !Number.isSafeInteger(requiredAdditionalBytes)
      || requiredAdditionalBytes < 0) return false;
    try {
      const declaredWorkspace = await lstat(workspacePath);
      if (!declaredWorkspace.isDirectory() || declaredWorkspace.isSymbolicLink()) return false;
      const canonicalWorkspace = await realpath(workspacePath);
      if (resolve(workspacePath) !== canonicalWorkspace) return false;
      const workspaceStat = await lstat(canonicalWorkspace);
      if (!workspaceStat.isDirectory() || workspaceStat.isSymbolicLink()
        || resolve(registeredPath) !== registeredPath || createHash('sha256').update(registeredPath).digest('hex') !== entry.workspaceSha256) return false;

      const [attributes, filesystem] = await Promise.all([
        this.probe.projectAttributes(canonicalWorkspace),
        this.probe.statfs(canonicalWorkspace),
      ]);
      if (attributes.projectId !== entry.projectId || !attributes.inheritsProjectId) return false;
      if (!this.#hasExpectedLimits(filesystem, entry, requiredAdditionalBytes)) return false;
      return true;
    } catch {
      return false;
    }
  }

  async #readManifest(): Promise<Map<string, ManifestEntry>> {
    if (!this.manifestPath.startsWith('/')) throw new Error('quota_manifest_path_invalid');
    const directory = await lstat(dirname(this.manifestPath));
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('quota_manifest_directory_invalid');
    if (this.requireRootOwnedManifest && (directory.uid !== 0 || (directory.mode & 0o022) !== 0)) {
      throw new Error('quota_manifest_directory_untrusted');
    }

    const handle = await open(this.manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size < 1 || metadata.size > MAX_MANIFEST_BYTES) {
        throw new Error('quota_manifest_file_invalid');
      }
      if (this.requireRootOwnedManifest && (metadata.uid !== 0 || (metadata.mode & 0o022) !== 0)) {
        throw new Error('quota_manifest_file_untrusted');
      }
      const parsed = parseManifest(await handle.readFile({ encoding: 'utf8' }));
      if (!parsed) throw new Error('quota_manifest_invalid');
      return parsed;
    } finally {
      await handle.close();
    }
  }

  #hasExpectedLimits(
    filesystem: WorkspaceProjectQuotaStatfs,
    entry: ManifestEntry,
    requiredAdditionalBytes: number,
  ): boolean {
    const values = [filesystem.type, filesystem.bsize, filesystem.blocks, filesystem.bavail, filesystem.files, filesystem.ffree];
    if (filesystem.type !== EXT4_SUPER_MAGIC
      || values.some((value) => !Number.isSafeInteger(value))
      || filesystem.bsize < 1 || filesystem.blocks < 0 || filesystem.bavail < 0
      || filesystem.files < 1 || filesystem.ffree < 0) return false;

    const hardKiB = Math.ceil(entry.hardBytes / 1_024);
    const expectedBytes = Math.ceil((hardKiB * 1_024) / filesystem.bsize) * filesystem.bsize;
    const actualBytes = filesystem.blocks * filesystem.bsize;
    const availableBytes = filesystem.bavail * filesystem.bsize;
    return Number.isSafeInteger(actualBytes) && actualBytes === expectedBytes
      && filesystem.files === entry.hardInodes
      && Number.isSafeInteger(availableBytes) && availableBytes >= requiredAdditionalBytes
      && filesystem.ffree >= 1;
  }
}

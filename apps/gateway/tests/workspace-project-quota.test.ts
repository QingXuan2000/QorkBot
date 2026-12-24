import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WorkspaceProjectQuotaVerifier,
  type WorkspaceProjectQuotaProbe,
  type WorkspaceProjectQuotaStatfs,
} from '../src/modules/ops/workspace-project-quota.js';

let temporaryRoot: string | undefined;

const filesystem: WorkspaceProjectQuotaStatfs = {
  type: 0xef53,
  bsize: 4096,
  blocks: 256,
  bavail: 64,
  files: 10,
  ffree: 9,
};

async function fixture(overrides: {
  botId?: string;
  projectId?: number;
  probeProjectId?: number;
  workspaceSha256?: string;
  hardBytes?: number;
  hardInodes?: number;
  stats?: Partial<WorkspaceProjectQuotaStatfs>;
  inheritsProjectId?: boolean;
  invalidManifest?: boolean;
} = {}) {
  temporaryRoot = await mkdtemp(join(tmpdir(), 'qorkbot-project-quota-'));
  const workspace = join(temporaryRoot, 'workspace');
  const manifestPath = join(temporaryRoot, 'project-quotas.tsv');
  await mkdir(workspace);
  const workspaceSha256 = overrides.workspaceSha256
    ?? createHash('sha256').update(workspace).digest('hex');
  const manifestRow = [
    overrides.botId ?? 'demo-bot',
    overrides.projectId ?? 1234,
    workspaceSha256,
    overrides.hardBytes ?? 1_048_576,
    overrides.hardInodes ?? 10,
  ].join('\t');
  const manifest = overrides.invalidManifest
    ? 'invalid\n'
    : [
      'bot_id\tproject_id\tworkspace_sha256\thard_bytes\thard_inodes',
      manifestRow,
      '',
    ].join('\n');
  await writeFile(manifestPath, manifest, { mode: 0o600 });

  const probe: WorkspaceProjectQuotaProbe = {
    statfs: async () => ({ ...filesystem, ...overrides.stats }),
    projectAttributes: async () => ({
      projectId: overrides.probeProjectId ?? overrides.projectId ?? 1234,
      inheritsProjectId: overrides.inheritsProjectId ?? true,
    }),
  };
  const verifier = new WorkspaceProjectQuotaVerifier({
    manifestPath,
    requireRootOwnedManifest: false,
    probe,
  });
  return { workspace, verifier };
}

afterEach(async () => {
  if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  temporaryRoot = undefined;
});

describe('Workspace project quota verifier', () => {
  it('accepts the numeric prefix of generated Bot UUIDs', async () => {
    const botId = '01234567-89ab-4cde-8f01-234567890abc';
    const { workspace, verifier } = await fixture({ botId });
    await expect(verifier.verify(botId, workspace, 65_536)).resolves.toBe(true);
  });

  it('accepts a Bot workspace only when project identity, hard byte/inode limits, and temporary headroom match', async () => {
    const { workspace, verifier } = await fixture();
    await expect(verifier.verify('demo-bot', workspace, 65_536)).resolves.toBe(true);
  });

  it('verifies enabled Bot workspaces from one manifest and reports every missing quota binding', async () => {
    const { workspace, verifier } = await fixture();
    await expect(verifier.verifyMany([
      { botId: 'demo-bot', workspacePath: workspace },
      { botId: 'unregistered-bot', workspacePath: workspace },
    ], 65_536)).resolves.toEqual({
      verified: false,
      checkedBotCount: 2,
      failedBotIds: ['unregistered-bot'],
    });
  });

  it('rejects a missing Bot entry, mismatched path digest, or malformed manifest', async () => {
    const missingBot = await fixture();
    await expect(missingBot.verifier.verify('other-bot', missingBot.workspace, 1)).resolves.toBe(false);

    const wrongPath = await fixture({ workspaceSha256: 'a'.repeat(64) });
    await expect(wrongPath.verifier.verify('demo-bot', wrongPath.workspace, 1)).resolves.toBe(false);

    const malformed = await fixture({ invalidManifest: true });
    await expect(malformed.verifier.verify('demo-bot', malformed.workspace, 1)).resolves.toBe(false);
  });

  it('rejects a workspace reached through a symlink alias even when it resolves to the registered directory', async () => {
    const { workspace, verifier } = await fixture();
    const finalAlias = join(temporaryRoot!, 'workspace-link');
    await symlink(workspace, finalAlias, 'dir');
    await expect(verifier.verify('demo-bot', finalAlias, 1)).resolves.toBe(false);

    const parentAlias = join(temporaryRoot!, 'parent-link');
    await symlink(temporaryRoot!, parentAlias, 'dir');
    await expect(verifier.verify('demo-bot', join(parentAlias, 'workspace'), 1)).resolves.toBe(false);
  });

  it('rejects mismatched project ID, missing inheritance, wrong filesystem limits, and exhausted headroom', async () => {
    const wrongProject = await fixture({ probeProjectId: 5678 });
    await expect(wrongProject.verifier.verify('demo-bot', wrongProject.workspace, 1)).resolves.toBe(false);

    const noInheritance = await fixture({ inheritsProjectId: false });
    await expect(noInheritance.verifier.verify('demo-bot', noInheritance.workspace, 1)).resolves.toBe(false);

    const wrongLimits = await fixture({ stats: { files: 9 } });
    await expect(wrongLimits.verifier.verify('demo-bot', wrongLimits.workspace, 1)).resolves.toBe(false);

    const noHeadroom = await fixture({ stats: { bavail: 0 } });
    await expect(noHeadroom.verifier.verify('demo-bot', noHeadroom.workspace, 1)).resolves.toBe(false);
  });
});

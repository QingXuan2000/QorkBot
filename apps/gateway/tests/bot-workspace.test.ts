import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOT_PROFILE_FILE_NAMES,
  initializeBotWorkspace,
  loadBotWorkspaceProfile,
  resolveBotWorkDirectory,
} from '../src/modules/workspace/bot-workspace.js';
import { filePathPolicy } from '../src/modules/execution/path-policy.js';

const directories: string[] = [];

async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'qorkbot-bot-files-'));
  directories.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('Bot workspace layout', () => {
  it('creates workspace/ and every default profile file without overwriting retained content', async () => {
    const botRoot = await root();
    const workingDirectory = await initializeBotWorkspace(botRoot, 'Alice');
    expect(workingDirectory).toBe(join(botRoot, 'workspace'));
    expect((await readdir(botRoot)).sort()).toEqual(['workspace', ...BOT_PROFILE_FILE_NAMES].sort());
    for (const name of BOT_PROFILE_FILE_NAMES) {
      expect((await readFile(join(botRoot, name), 'utf8')).trim().length).toBeGreaterThan(0);
    }
    expect(await readFile(join(botRoot, 'IDENTITY.md'), 'utf8')).toContain('Alice');

    await writeFile(join(botRoot, 'AGENTS.md'), 'Keep the user-edited rules.');
    await initializeBotWorkspace(botRoot, 'Changed Name');
    expect(await readFile(join(botRoot, 'AGENTS.md'), 'utf8')).toBe('Keep the user-edited rules.');
    expect(await readFile(join(botRoot, 'workspace', 'AGENTS.md'), 'utf8').catch(() => null)).toBeNull();
  });

  it('loads real profile content while ignoring symlinked and oversized files', async () => {
    const botRoot = await root();
    await initializeBotWorkspace(botRoot, 'Profile');
    await writeFile(join(botRoot, 'SOUL.md'), 'Warm and exact.');
    await writeFile(join(botRoot, 'MEMORY.md'), 'x'.repeat(20_000));
    const outside = await root();
    await writeFile(join(outside, 'USER.md'), 'outside secrets');
    await rm(join(botRoot, 'USER.md'));
    await symlink(join(outside, 'USER.md'), join(botRoot, 'USER.md'));

    const profile = await loadBotWorkspaceProfile(botRoot);
    expect(profile).toMatchObject({
      agents: expect.stringContaining('工作方式'),
      identity: expect.stringContaining('Profile'),
      soul: 'Warm and exact.',
      tools: expect.stringContaining('workspace/'),
    });
    expect(profile?.user).toBeUndefined();
    expect(profile?.memory).toBeUndefined();
  });

  it('uses workspace/ for initialized Bots and preserves legacy root workspaces', async () => {
    const initialized = await root();
    await initializeBotWorkspace(initialized, 'New');
    const workingDirectory = resolveBotWorkDirectory(initialized);
    expect(workingDirectory).toBe(join(initialized, 'workspace'));
    await writeFile(join(workingDirectory, 'report.txt'), 'work output');
    expect(filePathPolicy('read', { path: 'report.txt' }, workingDirectory))
      .toMatchObject({ outsideWorkspace: false, resolvedPath: join(workingDirectory, 'report.txt') });
    expect(filePathPolicy('read', { path: '../SOUL.md' }, workingDirectory))
      .toMatchObject({ outsideWorkspace: true, resolvedPath: join(initialized, 'SOUL.md') });

    const legacy = await root();
    expect(resolveBotWorkDirectory(legacy)).toBe(legacy);

    const unsafe = await root();
    const outside = await root();
    await symlink(outside, join(unsafe, 'workspace'));
    expect(() => resolveBotWorkDirectory(unsafe)).toThrow('bot_workspace_directory_invalid');
  });
});

import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readHeartbeatInstructions } from '../src/modules/runtime/heartbeat-instructions.js';

const directories: string[] = [];

async function workspace(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'qorkbot-heartbeat-file-'));
  directories.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('Heartbeat instruction snapshot file', () => {
  it('reads and trims a regular HEARTBEAT.md', async () => {
    const root = await workspace();
    await writeFile(join(root, 'HEARTBEAT.md'), '\n  inspect local status  \n');
    await expect(readHeartbeatInstructions(root)).resolves.toBe('inspect local status');
  });

  it('rejects missing, empty, oversized, and symlink instruction files', async () => {
    const root = await workspace();
    await expect(readHeartbeatInstructions(root)).rejects.toThrow(/Unable to load HEARTBEAT.md/);
    await writeFile(join(root, 'HEARTBEAT.md'), '  \n');
    await expect(readHeartbeatInstructions(root)).rejects.toThrow(/Unable to load HEARTBEAT.md/);
    await writeFile(join(root, 'HEARTBEAT.md'), 'x'.repeat(20_001));
    await expect(readHeartbeatInstructions(root)).rejects.toThrow(/Unable to load HEARTBEAT.md/);

    const outside = await workspace();
    await writeFile(join(outside, 'outside.txt'), 'do not read outside workspace');
    await rm(join(root, 'HEARTBEAT.md'));
    await symlink(join(outside, 'outside.txt'), join(root, 'HEARTBEAT.md'));
    await expect(readHeartbeatInstructions(root)).rejects.toThrow(/Unable to load HEARTBEAT.md/);
  });

  it('resolves a workspace symlink before enforcing instruction containment', async () => {
    const root = await workspace();
    const alias = join(root, 'alias');
    const target = join(root, 'target');
    await mkdir(target);
    await writeFile(join(target, 'HEARTBEAT.md'), 'target text');
    await symlink(target, alias);
    await expect(readHeartbeatInstructions(alias)).resolves.toBe('target text');
  });
});

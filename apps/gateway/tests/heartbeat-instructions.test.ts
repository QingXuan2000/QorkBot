import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HEARTBEAT_INSTRUCTION, readHeartbeatInstructions, renderHeartbeatInstruction } from '../src/modules/runtime/heartbeat-instructions.js';

const directories: string[] = [];

async function workspace(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'qorkbot-heartbeat-file-'));
  directories.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('Gateway heartbeat instruction and workspace guidance', () => {
  it('loads bounded user guidance from a regular HEARTBEAT.md', async () => {
    const root = await workspace();
    await writeFile(join(root, 'HEARTBEAT.md'), '\n  inspect local status  \n');
    await expect(readHeartbeatInstructions(root)).resolves.toBe('inspect local status');
    const rendered = renderHeartbeatInstruction('inspect local status');
    expect(rendered).toContain('## Heartbeat workspace guidance\ninspect local status');
    expect(rendered).toContain(HEARTBEAT_INSTRUCTION);
    expect(rendered.endsWith('exactly HEARTBEAT_OK. Otherwise, briefly report the evidence and the next useful action.')).toBe(true);
  });

  it('ignores missing, empty, oversized, and symlink instruction files', async () => {
    const root = await workspace();
    await expect(readHeartbeatInstructions(root)).resolves.toBe('');
    await writeFile(join(root, 'HEARTBEAT.md'), '  \n');
    await expect(readHeartbeatInstructions(root)).resolves.toBe('');
    await writeFile(join(root, 'HEARTBEAT.md'), 'x'.repeat(20_001));
    await expect(readHeartbeatInstructions(root)).resolves.toBe('');

    const outside = await workspace();
    await writeFile(join(outside, 'outside.txt'), 'do not read outside workspace');
    await rm(join(root, 'HEARTBEAT.md'));
    await symlink(join(outside, 'outside.txt'), join(root, 'HEARTBEAT.md'));
    await expect(readHeartbeatInstructions(root)).resolves.toBe('');
  });

  it('does not consult aliased Bot roots', async () => {
    const root = await workspace();
    const alias = join(root, 'alias');
    const target = join(root, 'target');
    await mkdir(target);
    await writeFile(join(target, 'HEARTBEAT.md'), 'target text');
    await symlink(target, alias);
    await expect(readHeartbeatInstructions(alias)).resolves.toBe('');
  });
});

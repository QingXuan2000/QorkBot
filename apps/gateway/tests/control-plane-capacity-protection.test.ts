import { mkdtemp, rm, symlink, writeFile, stat, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlPlaneCapacityProtection } from '../src/modules/ops/control-plane-capacity-protection.js';

let dataDir: string | undefined;

afterEach(async () => {
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
  dataDir = undefined;
});

function createProtection(overrides: Partial<ConstructorParameters<typeof ControlPlaneCapacityProtection>[1]> = {}) {
  return new ControlPlaneCapacityProtection(dataDir!, {
    reserveBytes: 1_048_576,
    reserveInodes: 8,
    minimumFreeBytes: 1_048_576,
    minimumFreeInodes: 8,
    ...overrides,
  });
}

describe('control-plane physical capacity protection', () => {
  it('physically reserves bytes and inodes, verifies them, and restores them after emergency release', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-control-capacity-'));
    const protection = createProtection();

    const first = await protection.ensureProtection();
    const reserveFile = await stat(join(dataDir, '.qorkbot-control-plane-reserve'));
    expect(first.status).toBe('protected');
    expect(reserveFile.blocks * 512).toBeGreaterThanOrEqual(1_048_576);
    expect(first.reserveInodes).toBe(8);
    expect((await protection.ensureProtection()).status).toBe('protected');

    expect((await protection.releaseForEmergency()).status).toBe('released');
    expect((await protection.snapshot()).status).toBe('released');
    expect((await protection.ensureProtection()).status).toBe('protected');
  });

  it('fails closed when the reserve path is a symlink', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-control-capacity-'));
    const victim = join(dataDir, 'victim');
    await writeFile(victim, 'keep');
    await symlink(victim, join(dataDir, '.qorkbot-control-plane-reserve'));

    expect((await createProtection().ensureProtection()).status).toBe('unavailable');
    expect(await readFile(victim, 'utf8')).toBe('keep');
  });

  it('does not report protection when the configured minimum free headroom is unmet', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'qorkbot-control-capacity-'));
    const protection = createProtection({ minimumFreeBytes: Number.MAX_SAFE_INTEGER });

    expect((await protection.ensureProtection()).status).toBe('unavailable');
  });
});

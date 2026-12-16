import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

// Keep Gateway fixtures on a short path in the host's local persistent filesystem.
// WSL /tmp is a small tmpfs and can trip the production 5 GiB storage gate.
const testTempRoot = mkdtempSync(join(process.platform === 'linux' ? '/var/tmp' : tmpdir(), 'qgb-'));
process.env.TMPDIR = testTempRoot;
const testDataDir = mkdtempSync(join(tmpdir(), 'qorkbot-gateway-test-'));
process.env.QORKBOT_DATA_DIR = testDataDir;

afterAll(() => {
  rmSync(testTempRoot, { recursive: true, force: true });
});

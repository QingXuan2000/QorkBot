import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';
import { findRepoEnvFile } from '../src/load-env.js';

test('finds the repo .env by walking up from the Gateway source or dist directory', () => {
	const root = mkdtempSync(join(tmpdir(), 'qorkbot-env-'));
	writeFileSync(join(root, '.env'), 'MAGPIE_API_KEY=fixture\n');
	const sourceDir = join(root, 'apps', 'gateway', 'src');
	const distDir = join(root, 'apps', 'gateway', 'dist');
	mkdirSync(sourceDir, { recursive: true });
	mkdirSync(distDir, { recursive: true });
	expect(findRepoEnvFile(pathToFileURL(join(sourceDir, 'main.ts')).href, sourceDir)).toBe(join(root, '.env'));
	expect(findRepoEnvFile(pathToFileURL(join(distDir, 'main.js')).href, distDir)).toBe(join(root, '.env'));
});

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Walk up from the running module and cwd until a `.env` file is found. */
export function findRepoEnvFile(startUrl = import.meta.url, cwd = process.cwd()): string | undefined {
	const starts = [dirname(fileURLToPath(startUrl)), cwd];
	for (const start of starts) {
		let dir = start;
		for (let i = 0; i < 8; i += 1) {
			const candidate = resolve(dir, '.env');
			if (existsSync(candidate)) return candidate;
			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
	}
	return undefined;
}

/** Load provider credentials from the repo `.env` when the file is present. */
export function loadRepoEnvFile(startUrl = import.meta.url, cwd = process.cwd()): void {
	const path = findRepoEnvFile(startUrl, cwd);
	if (!path) return;
	process.loadEnvFile(path);
}

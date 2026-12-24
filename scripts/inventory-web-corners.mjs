import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

// Source inventory. Runtime and browser-owned geometry still requires the
// separate Chromium audit; this scan records declarations, not rendered pixels.
const root = 'apps/web/src';
async function files(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(entries.map(entry => entry.isDirectory()
    ? files(join(dir, entry.name)) : [join(dir, entry.name)]));
  return nested.flat().sort();
}
const inventory = [];
for (const file of await files(root)) {
  if (!/\.(css|tsx|ts)$/.test(file) || /\.test\./.test(file)) continue;
  const source = await readFile(file, 'utf8');
  const pattern = /\b(?:border-radius|border-(?:top|bottom)-(?:left|right)-radius|borderRadius|clip-path|clipPath|corner-shape|rx|ry)\s*:\s*([^;\n}]+)/g;
  for (const match of source.matchAll(pattern)) {
    const line = source.slice(0, match.index).split('\n').length;
    const selector = file.endsWith('.css')
      ? source.slice(0, match.index).split('{').at(-2)?.split('}').at(-1)?.trim().slice(-180)
      : undefined;
    inventory.push({ file: relative('.', file).replaceAll('\\', '/'), line,
      ...(selector ? { selector } : {}), declaration: match[0].trim() });
  }
}
await writeFile('docs/architecture/g2-source-inventory.json', JSON.stringify(inventory, null, 2) + '\n');
console.log(`Recorded ${inventory.length} source declarations`);

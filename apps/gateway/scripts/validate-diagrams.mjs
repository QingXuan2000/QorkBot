import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const docs = [
  'docs/architecture/gateway.md',
  'docs/architecture/model-gateway-v0.1.md',
  'docs/plans/action-plan.md',
];
const cli = '@mermaid-js/mermaid-cli@12.2.0';
const outputRoot = await mkdtemp(path.join(os.tmpdir(), 'qorkbot-mermaid-'));

try {
  let total = 0;
  for (const relativePath of docs) {
    const sourcePath = path.join(root, relativePath);
    const source = await readFile(sourcePath, 'utf8');
    const expected = [...source.matchAll(/^```mermaid\s*$/gm)].length;
    const name = path.basename(relativePath, '.md');
    const renderedMarkdown = path.join(outputRoot, `${name}.md`);
    const artifacts = path.join(outputRoot, `${name}-artifacts`);
    await mkdir(artifacts, { recursive: true });

    const result = spawnSync('pnpm', [
      'dlx', '--package', cli, 'mmdc',
      '--input', sourcePath,
      '--output', renderedMarkdown,
      '--artefacts', artifacts,
      '--outputFormat', 'svg',
      '--jobs', '4',
      '--quiet',
    ], { cwd: root, encoding: 'utf8', stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Mermaid CLI failed for ${relativePath} (exit ${result.status})`);

    const rendered = (await readdir(artifacts)).filter((file) => file.endsWith('.svg')).length;
    if (rendered !== expected) {
      throw new Error(`${relativePath}: expected ${expected} SVGs, found ${rendered}`);
    }
    total += rendered;
    console.log(`${relativePath}: ${rendered}/${expected} diagrams rendered`);
  }
  console.log(`All ${total} Mermaid diagrams rendered with ${cli}.`);
} finally {
  await rm(outputRoot, { recursive: true, force: true });
}

#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { chmod, cp, lstat, mkdir, readdir, realpath, rename } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = await realpath(join(dirname(fileURLToPath(import.meta.url)), '..'));
const [destination, ...extra] = process.argv.slice(2);
const run = (command, args, capture = false) => execFileSync(command, args, {
  cwd: root, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
});

async function main() {
  if (!destination || !isAbsolute(destination) || extra.length) {
    throw new Error('Usage: node scripts/assemble-gateway-release.mjs <absolute-new-release-directory>');
  }
  const parent = await realpath(dirname(destination));
  const output = join(parent, destination.split(sep).at(-1));
  const inside = relative(root, output);
  if (!inside.startsWith(`..${sep}`) && inside !== '..' && !isAbsolute(inside)) {
    throw new Error('Release directory must be outside the checkout.');
  }
  if (run('git', ['status', '--porcelain'], true).trim()) throw new Error('A clean checkout is required.');
  const revision = run('git', ['rev-parse', 'HEAD'], true).trim();
  try { await lstat(output); throw new Error('Release directory already exists.'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (process.platform !== 'linux') throw new Error('Gateway releases must be assembled on Linux.');
  // Native outputs are generated files; always rebuild them from this revision.
  run('pnpm', ['build:native']);
  run('pnpm', ['--filter', '@qorkbot/gateway', 'build']);
  run('pnpm', ['--filter', '@qorkbot/gateway', 'deploy', '--prod', '--legacy', output]);
  // Injected workspace dependencies can predate the native build. Replace the
  // deployed binary without modifying any hardlinked package store files.
  const binding = await realpath(join(output, 'node_modules/@qorkbot/native-binding'));
  const bindingRelative = relative(output, binding);
  if (bindingRelative === '..' || bindingRelative.startsWith(`..${sep}`) || isAbsolute(bindingRelative)) {
    throw new Error('Native binding points outside the release.');
  }
  const native = join(root, 'apps/gateway/native');
  const bindingTemp = join(binding, '.qorkbot-index.node.new');
  await cp(join(native, 'bindings/node/index.node'), bindingTemp, { force: false, errorOnExist: true });
  await chmod(bindingTemp, 0o644);
  await rename(bindingTemp, join(binding, 'index.node'));
  const engineDir = join(output, 'native/bin');
  await mkdir(engineDir, { recursive: true });
  const engineTemp = join(engineDir, '.qorkbot-engine.new');
  await cp(join(native, 'bin/qorkbot-engine'), engineTemp, { force: false, errorOnExist: true });
  await chmod(engineTemp, 0o755);
  await rename(engineTemp, join(engineDir, 'qorkbot-engine'));
  const ops = join(output, 'ops');
  await mkdir(ops);
  for (const asset of ['admin-cli.mjs', 'backup-crypto.mjs', 'release-manifest.mjs']) {
    await cp(join(root, 'scripts', asset), join(ops, asset), { errorOnExist: true, force: false });
  }
  await cp(join(root, 'deploy'), join(ops, 'deploy'), { recursive: true, dereference: false });
  if (run('git', ['status', '--porcelain'], true).trim() || run('git', ['rev-parse', 'HEAD'], true).trim() !== revision) {
    throw new Error('Checkout changed during assembly; discard this release directory.');
  }
  const files = await readdir(output);
  if (!files.includes('dist') || !files.includes('node_modules')) throw new Error('Incomplete deployment output.');
  process.stdout.write(`Release assembled: ${resolve(output)}\nRevision: ${revision}\nNormalize permissions and sign before installation.\n`);
}

try { await main(); }
catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }

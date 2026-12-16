import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const gatewayDirectory = path.resolve(scriptDirectory, '..');
const repositoryRoot = path.resolve(gatewayDirectory, '../..');
const sourceRoot = path.join(gatewayDirectory, 'src');
const inventoryPath = path.join(gatewayDirectory, 'docs/spikes/s7-write-inventory.json');
const writerOwnedFiles = new Set(['apps/gateway/src/modules/store/storage-write-processor.ts']);
const families = [
  ['writer-core', /^apps\/gateway\/src\/modules\/store\//],
  ['runtime', /^apps\/gateway\/src\/modules\/runtime\//],
  ['model', /^apps\/gateway\/src\/modules\/model\//],
  ['execution', /^apps\/gateway\/src\/modules\/execution\//],
  ['recovery', /^apps\/gateway\/src\/modules\/recovery\//],
  ['api', /^apps\/gateway\/src\/modules\/api\//],
  ['ops', /^apps\/gateway\/src\/modules\/ops\//],
  ['plugins', /^apps\/gateway\/src\/plugins\//],
];

function familyFor(file) {
  return families.find(([, pattern]) => pattern.test(file))?.[0];
}

async function sourceFiles(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await sourceFiles(fullPath));
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) result.push(fullPath);
  }
  return result;
}

async function collectInventory() {
  const records = new Map();
  const databaseOpenViolations = [];
  for (const filePath of await sourceFiles(sourceRoot)) {
    const relativeFile = path.relative(repositoryRoot, filePath).split(path.sep).join('/');
    const source = await readFile(filePath, 'utf8');
    const lines = source.split(/\r?\n/);
    const callLines = [];
    // Tracks the current Store facade API across whitespace and line breaks.
    const transactionCalls = /\b(?:this\s*\.\s*)?store\s*\.\s*transaction\s*\(/g;
    for (const match of source.matchAll(transactionCalls)) {
      callLines.push(source.slice(0, match.index).split(/\r?\n/).length);
    }
    const databaseConstructors = /\bnew\s+(DatabaseSync|SqliteDatabase)\s*\(/g;
    for (const match of source.matchAll(databaseConstructors)) {
      if (relativeFile === 'apps/gateway/src/modules/store/sqlite-store.ts') continue;
      const end = source.indexOf(')', match.index);
      const expression = source.slice(match.index, end < 0 ? match.index + 512 : end + 1);
      if (match[1] !== 'DatabaseSync' || !/\breadOnly\s*:\s*true\b/.test(expression)) {
        const line = source.slice(0, match.index).split(/\r?\n/).length;
        databaseOpenViolations.push(`${relativeFile}:${line}: raw database connections outside GatewayStore must be read-only`);
      }
    }
    if (!callLines.length) continue;
    const family = familyFor(relativeFile);
    if (!family) throw new Error(`Storage write source has no registered family: ${relativeFile}`);
    records.set(relativeFile, {
      file: relativeFile,
      family,
      count: callLines.length,
      lines: callLines,
      writerOwned: writerOwnedFiles.has(relativeFile),
    });
  }
  return {
    records: [...records.values()].sort((left, right) => left.file.localeCompare(right.file)),
    databaseOpenViolations,
  };
}

const { records: current, databaseOpenViolations } = await collectInventory();
if (databaseOpenViolations.length) {
  process.stderr.write('Direct writable SQLite connection detected outside GatewayStore:\n');
  for (const violation of databaseOpenViolations) process.stderr.write(`  ${violation}\n`);
  process.exit(1);
}
if (process.argv.includes('--write-baseline')) {
  const manifest = {
    version: 1,
    generatedBy: 'apps/gateway/scripts/check-storage-write-inventory.mjs',
    rule: 'Track GatewayStore.transaction call counts by source file and owning family. Any net count change per file requires a deliberate baseline review.',
    migrationStatus: 'legacy-main-thread-writes-pending',
    callSiteCount: current.reduce((sum, record) => sum + record.count, 0),
    files: current.map(({ file, family, count, writerOwned }) => ({ file, family, count, writerOwned })),
  };
  await writeFile(inventoryPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  process.stdout.write(`Wrote ${manifest.callSiteCount} Gateway Store transaction call sites in ${current.length} files.\n`);
  process.exit(0);
}

const baseline = JSON.parse(await readFile(inventoryPath, 'utf8'));
if (baseline.version !== 1 || !Array.isArray(baseline.files)) throw new Error('Storage write inventory manifest is invalid.');
const expected = new Map(baseline.files.map((entry) => [entry.file, entry]));
const observed = new Map(current.map((entry) => [entry.file, entry]));
const differences = [];
for (const [file, currentEntry] of observed) {
  const expectedEntry = expected.get(file);
  if (!expectedEntry) differences.push(`added file ${file} (${currentEntry.count} calls)`);
  else if (expectedEntry.count !== currentEntry.count || expectedEntry.family !== currentEntry.family
    || expectedEntry.writerOwned !== currentEntry.writerOwned) {
    differences.push(`${file}: baseline=${expectedEntry.count}/${expectedEntry.family}/${expectedEntry.writerOwned}, current=${currentEntry.count}/${currentEntry.family}/${currentEntry.writerOwned}`);
  }
}
for (const [file, expectedEntry] of expected) if (!observed.has(file)) differences.push(`removed file ${file} (${expectedEntry.count} calls)`);
if (differences.length) {
  process.stderr.write('Storage write inventory differs from the reviewed baseline. Review transaction ownership, then deliberately update the manifest with `pnpm --filter @qorkbot/gateway exec node scripts/check-storage-write-inventory.mjs --write-baseline`.\n');
  for (const difference of differences) process.stderr.write(`  ${difference}\n`);
  process.exit(1);
}

const total = current.reduce((sum, record) => sum + record.count, 0);
const legacyCount = current.filter((entry) => !entry.writerOwned).reduce((sum, entry) => sum + entry.count, 0);
const summary = new Map();
for (const record of current) summary.set(record.family, (summary.get(record.family) ?? 0) + record.count);
if (process.argv.includes('--require-writer-only') && legacyCount > 0) {
  process.stderr.write(`Writer-only mode rejected ${legacyCount} direct Store transactions outside Writer core.\n`);
  process.exit(1);
}
process.stdout.write(`Storage write inventory passed: ${total} call sites in ${current.length} files (${legacyCount} outside Writer core); ${[...summary].map(([family, count]) => `${family}=${count}`).join(', ')}.\n`);

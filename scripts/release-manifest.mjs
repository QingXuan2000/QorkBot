#!/usr/bin/env node
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

const manifestName = '.qorkbot-release.json';
const [operation, directory, keyPath, revision, ...extra] = process.argv.slice(2);

async function readKey(path, privateKey) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 16_384 || privateKey && process.platform !== 'win32' && (info.mode & 0o077)) {
      throw new Error('Signing key must be a private regular file.');
    }
    const key = privateKey ? createPrivateKey(await file.readFile()) : createPublicKey(await file.readFile());
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('An Ed25519 key is required.');
    return key;
  } finally { await file.close(); }
}

async function inventory(root) {
  const entries = [];
  async function visit(path, prefix) {
    for (const name of (await readdir(path)).sort()) {
      if (!prefix && name === manifestName) continue;
      const absolute = join(path, name);
      const entry = prefix ? `${prefix}/${name}` : name;
      const info = await lstat(absolute);
      const mode = info.mode & 0o777;
      if (info.isSymbolicLink()) {
        const target = await readlink(absolute);
        if (isAbsolute(target)) throw new Error(`Absolute symlink: ${entry}`);
        const resolved = await realpath(absolute);
        const rel = relative(root, resolved);
        if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`External symlink: ${entry}`);
        entries.push({ path: entry, kind: 'link', target });
      } else if (info.isDirectory()) {
        entries.push({ path: entry, kind: 'directory', mode });
        await visit(absolute, entry);
      } else if (info.isFile()) {
        const file = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const opened = await file.stat();
          if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) throw new Error(`File changed: ${entry}`);
          const hash = createHash('sha256');
          const buffer = Buffer.allocUnsafe(64 * 1024);
          let size = 0;
          while (true) {
            const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
            if (!bytesRead) break;
            size += bytesRead;
            hash.update(buffer.subarray(0, bytesRead));
          }
          if (size !== opened.size) throw new Error(`File changed: ${entry}`);
          entries.push({ path: entry, kind: 'file', mode, size: opened.size, sha256: hash.digest('hex') });
        } finally { await file.close(); }
      } else throw new Error(`Unsupported release entry: ${entry}`);
    }
  }
  await visit(root, '');
  return entries;
}

async function main() {
  if (!['create', 'verify'].includes(operation) || !directory || !keyPath || extra.length
    || (operation === 'create' ? !revision || !/^[a-f0-9]{40}$|^[a-f0-9]{64}$/.test(revision) : revision !== undefined)) {
    throw new Error('Usage: node scripts/release-manifest.mjs create <directory> <private-key> <git-revision> | verify <directory> <public-key>');
  }
  const root = await realpath(directory);
  const path = join(root, manifestName);
  if (operation === 'create') {
    const keyRelative = relative(root, await realpath(keyPath));
    if (keyRelative !== '..' && !keyRelative.startsWith(`..${sep}`) && !isAbsolute(keyRelative)) {
      throw new Error('Signing key must be outside the release directory.');
    }
    const key = await readKey(keyPath, true);
    const payload = JSON.stringify({ version: 1, revision, entries: await inventory(root) });
    const signature = sign(null, Buffer.from(payload), key).toString('base64');
    const envelope = JSON.stringify({ payload, signature }) + '\n';
    if (Buffer.byteLength(envelope) > 64 * 1024 ** 2) throw new Error('Release manifest exceeds the size limit.');
    const file = await open(path, 'wx', 0o644);
    try { await file.writeFile(envelope); await file.sync(); }
    finally { await file.close(); }
  } else {
    const key = await readKey(keyPath, false);
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let envelope;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 64 * 1024 ** 2) throw new Error('Invalid release manifest.');
      envelope = JSON.parse(await file.readFile('utf8'));
    } finally { await file.close(); }
    if (typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string'
      || !verify(null, Buffer.from(envelope.payload), key, Buffer.from(envelope.signature, 'base64'))) throw new Error('Invalid release signature.');
    const payload = JSON.parse(envelope.payload);
    if (payload.version !== 1 || typeof payload.revision !== 'string'
      || JSON.stringify(payload.entries) !== JSON.stringify(await inventory(root))) throw new Error('Release inventory mismatch.');
    process.stdout.write(`Verified release ${payload.revision}\n`);
  }
}

try { await main(); }
catch (error) { process.stderr.write(`${error instanceof Error ? error.message : 'Release manifest failed.'}\n`); process.exitCode = 1; }

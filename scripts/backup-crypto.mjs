#!/usr/bin/env node
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const magic = Buffer.from('QORKBK01');
const headerSize = magic.length + 12;
const tagSize = 16;
const maxBytes = 60 * 1024 ** 3;
const [operation, keyPath, inputPath, outputPath, ...extra] = process.argv.slice(2);

async function main() {
  if (!['encrypt', 'decrypt'].includes(operation) || !keyPath || !inputPath || !outputPath || extra.length) {
    throw new Error('Usage: node scripts/backup-crypto.mjs <encrypt|decrypt> <key-file> <input-file> <output-file>');
  }
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const keyFile = await open(keyPath, constants.O_RDONLY | noFollow);
  let key;
  try {
    const info = await keyFile.stat();
    if (!info.isFile() || info.size !== 32 || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
      throw new Error('Key must be a private regular file containing exactly 32 bytes.');
    }
    key = await keyFile.readFile();
  } finally { await keyFile.close(); }

  let input;
  try { input = await open(inputPath, constants.O_RDONLY | noFollow); }
  catch (error) { key.fill(0); throw error; }
  const destination = resolve(outputPath);
  const temporary = join(dirname(destination), `.qorkbot-crypto-${randomUUID()}.tmp`);
  let output;
  let created = false;
  try {
    const info = await input.stat();
    const decrypt = operation === 'decrypt';
    const size = info.size - (decrypt ? headerSize + tagSize : 0);
    if (!info.isFile() || !Number.isSafeInteger(size) || size < 0 || size > maxBytes) {
      throw new Error('Input must be a regular file within the supported size limit.');
    }
    const header = Buffer.alloc(headerSize);
    if (decrypt) {
      if ((await input.read(header, 0, header.length, 0)).bytesRead !== header.length
        || !header.subarray(0, magic.length).equals(magic)) throw new Error('Invalid encrypted backup header.');
    } else {
      magic.copy(header);
      randomBytes(12).copy(header, magic.length);
    }
    const nonce = header.subarray(magic.length);
    const cipher = decrypt ? createDecipheriv('aes-256-gcm', key, nonce) : createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(header);
    if (decrypt) {
      const tag = Buffer.alloc(tagSize);
      if ((await input.read(tag, 0, tagSize, headerSize + size)).bytesRead !== tagSize) throw new Error('Missing authentication tag.');
      cipher.setAuthTag(tag);
    }
    output = await open(temporary, 'wx', 0o600);
    created = true;
    if (!decrypt) await writeAt(output, header, 0);
    const start = decrypt ? headerSize : 0;
    const source = size === 0 ? Readable.from([]) : input.createReadStream({ start, end: start + size - 1, autoClose: false });
    await pipeline(source, cipher, output.createWriteStream({ start: decrypt ? 0 : headerSize, autoClose: false }));
    if ((await output.stat()).size !== size + (decrypt ? 0 : headerSize)) throw new Error('Input changed or output was incomplete.');
    if (!decrypt) await writeAt(output, cipher.getAuthTag(), headerSize + size);
    await output.sync();
    await output.close();
    output = undefined;
    // Publish without replacing an existing destination, including a symlink.
    await link(temporary, destination);
  } finally {
    key.fill(0);
    await input.close();
    if (output) await output.close();
    if (created) await unlink(temporary);
  }
}

async function writeAt(file, bytes, position) {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, position + offset);
    if (!bytesWritten) throw new Error('Unable to write backup output.');
    offset += bytesWritten;
  }
}

try { await main(); }
catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'Backup encryption failed.'}\n`);
  process.exitCode = 1;
}

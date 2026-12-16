import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';

const instructionFileName = 'HEARTBEAT.md';
const maxInstructionBytes = 20_000;

export class HeartbeatInstructionError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = 'HeartbeatInstructionError'; }
}

export async function readHeartbeatInstructions(workspacePath: string): Promise<string> {
  let root: string;
  let instructionPath: string;
  try {
    root = await realpath(workspacePath);
    const rootInfo = await lstat(root);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('Workspace is not a real directory.');
    instructionPath = resolve(root, instructionFileName);
    const info = await lstat(instructionPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > maxInstructionBytes) throw new Error('Instruction file must be a regular file no larger than 20000 bytes.');
    const actualPath = await realpath(instructionPath);
    const pathFromRoot = relative(root, actualPath);
    if (!pathFromRoot || pathFromRoot.startsWith('..') || isAbsolute(pathFromRoot)) throw new Error('Instruction file resolved outside its Bot workspace.');
    const handle = await open(actualPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const currentInfo = await handle.stat();
      if (!currentInfo.isFile() || currentInfo.size > maxInstructionBytes) throw new Error('Instruction file changed during validation or exceeds 20000 bytes.');
      const bytes = Buffer.alloc(maxInstructionBytes + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead > maxInstructionBytes) throw new Error('Instruction file exceeds 20000 bytes.');
      const contents = bytes.subarray(0, bytesRead).toString('utf8');
      if (!contents.trim()) throw new Error('Instruction file is empty.');
      return contents.trim();
    } finally { await handle.close(); }
  } catch (cause) {
    if (cause instanceof HeartbeatInstructionError) throw cause;
    throw new HeartbeatInstructionError(`Unable to load ${instructionFileName} inside the Bot workspace.`, { cause });
  }
}

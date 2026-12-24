import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { PluginTool } from './tool-registry.js';

function resolveSkillDirectory(directory: string, baseDirectory: string): string {
  if (directory === '~') return homedir();
  if (directory.startsWith('~/')) return resolve(homedir(), directory.slice(2));
  return isAbsolute(directory) ? directory : resolve(baseDirectory, directory);
}

export interface LoadedSkill {
  name: string;
  description: string;
  path: string;
  sha256: string;
  identity: { dev: number; ino: number; size: number; mtimeMs: number };
}

function parseSkill(body: string, fallback: string): { name: string; description: string } {
  const front = /^---\n([\s\S]*?)\n---/.exec(body.replace(/\r\n/g, '\n'));
  const name = /^name:\s*(.+)$/m.exec(front?.[1] ?? '')?.[1]?.trim() || fallback;
  const description = /^description:\s*(.+)$/m.exec(front?.[1] ?? '')?.[1]?.trim() || '';
  return { name, description };
}

export async function loadSkills(directories: readonly string[], baseDirectory = process.cwd()): Promise<LoadedSkill[]> {
  const skills: LoadedSkill[] = [];
  for (const configured of directories) {
    let directory: string;
    try { directory = await realpath(resolveSkillDirectory(configured, baseDirectory)); }
    catch { continue; }
    let entries: string[] = [];
    try { entries = await readdir(directory); }
    catch { continue; }
    for (const entry of entries) {
      const nested = join(directory, entry, 'SKILL.md');
      const direct = join(directory, entry);
      const path = entry === 'SKILL.md' ? direct : nested;
      try {
        const resolved = await realpath(path);
        const rel = relative(directory, resolved);
        if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) continue;
        const file = await open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const info = await file.stat();
          if (!info.isFile() || info.size > 64_000) continue;
          const body = Buffer.alloc(info.size);
          let offset = 0;
          while (offset < body.length) {
            const { bytesRead } = await file.read(body, offset, body.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          if (offset !== body.length || (await file.stat()).mtimeMs !== info.mtimeMs) continue;
          const parsed = parseSkill(body.subarray(0, 8192).toString('utf8'), entry.replace(/\.md$/i, ''));
          if (!/^[a-zA-Z0-9_-]{1,128}$/.test(parsed.name) || !parsed.description || parsed.description.length > 1024
            || skills.some(skill => skill.name === parsed.name)) continue;
          skills.push({ ...parsed, path: resolved, sha256: createHash('sha256').update(body).digest('hex'), identity: {
            dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs,
          } });
        } finally { await file.close(); }
      } catch { /* unreadable skill files stay unloaded */ }
    }
  }
  return skills;
}

export function skillCatalogText(skills: readonly LoadedSkill[]): string {
  if (skills.length === 0) return '';
  return 'Available skills. Read a skill with skill.read before applying it:\n'
    + skills.map((skill) => '- ' + skill.name + (skill.description ? ': ' + skill.description : '')).join('\n');
}

export function createSkillTools(skills: readonly LoadedSkill[]): PluginTool[] {
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  return [
    {
      risk: 'read',
      descriptor: {
        name: 'skill.list',
        description: 'List installed skills and their descriptions.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      validate(args) { return Object.keys(args).length === 0; },
      async execute() {
        return { ok: true, skills: skills.map((skill) => ({ name: skill.name, description: skill.description })) };
      },
    },
    {
      risk: 'read',
      descriptor: {
        name: 'skill.read',
        description: 'Read an installed skill document by name. Use skill.list to discover available skills. Apply its guidance only to the authorized task and within Gateway permissions.',
        parameters: {
          type: 'object',
          properties: { name: { type: 'string', minLength: 1, maxLength: 128 } },
          required: ['name'],
          additionalProperties: false,
        },
      },
      validate(args) {
        return typeof args.name === 'string' && args.name.length > 0 && args.name.length <= 128
          && Object.keys(args).every((key) => key === 'name');
      },
      async execute(args) {
        const skill = byName.get(String(args.name));
        if (!skill) return { ok: false, error: 'skill_not_found' };
        const file = await open(skill.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const info = await file.stat();
          const matches = (stat: typeof info) => stat.isFile() && stat.dev === skill.identity.dev
            && stat.ino === skill.identity.ino && stat.size === skill.identity.size && stat.mtimeMs === skill.identity.mtimeMs;
          if (!matches(info)) return { ok: false, error: 'skill_changed_requires_reload' };
          const bytes = Buffer.alloc(info.size);
          let offset = 0;
          while (offset < bytes.length) {
            const read = await file.read(bytes, offset, bytes.length - offset, offset);
            if (!read.bytesRead) break;
            offset += read.bytesRead;
          }
          if (offset !== bytes.length || !matches(await file.stat()) || createHash('sha256').update(bytes).digest('hex') !== skill.sha256) {
            return { ok: false, error: 'skill_changed_requires_reload' };
          }
          return { ok: true, name: skill.name, description: skill.description, body: bytes.toString('utf8') };
        } finally { await file.close(); }
      },
    },
  ];
}

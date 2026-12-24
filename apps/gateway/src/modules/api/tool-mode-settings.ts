import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath, stat, open, rename, unlink } from 'node:fs/promises';
import { parseDocument } from 'yaml';
import type { GatewayConfig } from '../../config.js';

export const toolModes = ['disabled', 'sandboxed_read', 'sandboxed_mutation', 'mock'] as const;
export type ToolMode = typeof toolModes[number];
const revision = (text: string) => createHash('sha256').update(text).digest('hex');
const startupModes = new WeakMap<GatewayConfig, ToolMode>();
export function recordStartupToolMode(config: GatewayConfig): void {
  startupModes.set(config, config.tools.mode);
}

export async function readToolModeSettings(config: GatewayConfig) {
  if (!config.configPath) throw new Error('tool_mode_config_unavailable');
  const text = await readFile(config.configPath, 'utf8');
  const document = parseDocument(text);
  if (document.errors.length) throw new Error('tool_mode_config_invalid');
  const configured = document.getIn(['tools', 'mode']) ?? 'mock';
  if (!toolModes.includes(configured as ToolMode)) throw new Error('tool_mode_config_invalid');
  if (!startupModes.has(config)) startupModes.set(config, configured as ToolMode);
  return { configuredMode: configured as ToolMode, effectiveMode: config.tools.mode,
    revision: revision(text), restartRequired: configured !== startupModes.get(config) };
}

export async function saveToolModeSettings(config: GatewayConfig, mode: ToolMode, expectedRevision: string) {
  await readToolModeSettings(config);
  if (!config.configPath || !toolModes.includes(mode)) throw new Error('tool_mode_config_unavailable');
  const path = await realpath(config.configPath);
  const text = await readFile(path, 'utf8');
  if (revision(text) !== expectedRevision) throw new Error('tool_mode_config_conflict');
  const document = parseDocument(text);
  if (document.errors.length) throw new Error('tool_mode_config_invalid');
  document.setIn(['tools', 'mode'], mode);
  const metadata = await stat(path);
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    const file = await open(temporary, 'wx', metadata.mode & 0o777);
    try { await file.writeFile(document.toString(), 'utf8'); await file.sync(); }
    finally { await file.close(); }
    // Avoid overwriting an external edit made while the replacement was prepared.
    if (revision(await readFile(path, 'utf8')) !== expectedRevision) throw new Error('tool_mode_config_conflict');
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => undefined); }
  return readToolModeSettings(config);
}

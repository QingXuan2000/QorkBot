import { createHash } from 'node:crypto';
import type { ModelRequest } from './protocol/index.js';

/** Upstream OpenAI-style APIs allow only `^[a-zA-Z0-9_-]+$` on wire tool names. */
const WIRE_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
const OPENAI_TOOL_NAME_MAX = 64;
const ENCODED_PREFIX = 'qtn_';
const HASHED_PREFIX = 'qtnh_';
const HASH_HEX_LENGTH = 16;
// Public Agent names. Native execution keeps its durable protocol identifiers.
const agentNames: Record<string, string> = {
  'web.search': 'web_search',
  'web.fetch': 'web_fetch',
  'skill.read': 'skill',
};

export function isWireCompatibleToolName(name: string): boolean {
  return WIRE_TOOL_NAME_PATTERN.test(name);
}

function isReservedWireName(name: string): boolean {
  return name.startsWith(ENCODED_PREFIX) || name.startsWith(HASHED_PREFIX);
}

function encodeBody(name: string): string {
  let body = '';
  for (const ch of name) {
    if (ch === 'u') body += 'u75_';
    else if (/^[a-zA-Z0-9_-]$/.test(ch)) body += ch;
    else body += `u${ch.codePointAt(0)!.toString(16)}_`;
  }
  return body;
}

function decodeBody(body: string): string | undefined {
  let canonical = '';
  for (let index = 0; index < body.length; ) {
    if (body[index] !== 'u') {
      canonical += body[index++];
      continue;
    }
    const end = body.indexOf('_', index + 1);
    if (end < 0 || end === index + 1 || !/^[0-9a-f]+$/.test(body.slice(index + 1, end))) return undefined;
    const codePoint = Number.parseInt(body.slice(index + 1, end), 16);
    if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return undefined;
    canonical += String.fromCodePoint(codePoint);
    index = end + 1;
  }
  return canonical;
}

function hashedWireName(name: string): string {
  return HASHED_PREFIX + createHash('sha256').update(name).digest('hex').slice(0, HASH_HEX_LENGTH);
}

/** Canonical tool names advertised or replayed on a model request, used to reverse hashed wire names. */
export function knownToolNames(request: Pick<ModelRequest, 'tools' | 'messages' | 'toolChoice'>): string[] {
  const names = new Set<string>();
  for (const tool of request.tools ?? []) names.add(tool.name);
  if (request.toolChoice?.type === 'specific') names.add(request.toolChoice.name);
  for (const message of request.messages) {
    for (const part of message.content) {
      if (part.type === 'tool_call') names.add(part.call.name);
    }
  }
  return [...names];
}

/** Maps canonical QorkBot tool names (e.g. `web.search`) to provider-safe wire names. */
export function encodeProviderToolName(name: string): string {
  if (Object.hasOwn(agentNames, name)) name = agentNames[name]!;
  if (WIRE_TOOL_NAME_PATTERN.test(name) && name.length <= OPENAI_TOOL_NAME_MAX && !isReservedWireName(name)) return name;
  const encoded = ENCODED_PREFIX + encodeBody(name);
  if (encoded.length <= OPENAI_TOOL_NAME_MAX && WIRE_TOOL_NAME_PATTERN.test(encoded)) return encoded;
  return hashedWireName(name);
}

/**
 * Restores canonical tool names from provider wire names.
 * Already-canonical names such as `mock.echo` pass through unchanged.
 * Hashed overflow names need `knownNames` from the originating request.
 */
export function decodeProviderToolName(wireName: string, knownNames?: readonly string[]): string {
  if (knownNames?.length) {
    for (const name of knownNames) {
      if (encodeProviderToolName(name) === wireName) return name;
    }
  }
  if (wireName.startsWith(HASHED_PREFIX)) return wireName;
  if (!wireName.startsWith(ENCODED_PREFIX)) return wireName;
  return decodeBody(wireName.slice(ENCODED_PREFIX.length)) ?? wireName;
}

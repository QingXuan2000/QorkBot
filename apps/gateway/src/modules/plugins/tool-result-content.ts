import type { ContentPart, MediaSource } from '../model/protocol/schemas.js';

const mediaTypes = new Set(['image', 'audio', 'video', 'file']);

function isMediaSource(value: unknown): value is MediaSource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const source = value as Record<string, unknown>;
  if (source.type === 'inline') return typeof source.mediaType === 'string' && typeof source.data === 'string';
  if (source.type === 'url') return typeof source.url === 'string';
  if (source.type === 'asset') return typeof source.assetId === 'string';
  return false;
}

export function contentPartsFromUnknown(value: unknown): ContentPart[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 16) return undefined;
  const parts: ContentPart[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    const part = item as Record<string, unknown>;
    if (part.type === 'text' && typeof part.text === 'string') {
      parts.push({ type: 'text', text: part.text });
      continue;
    }
    if (typeof part.type === 'string' && mediaTypes.has(part.type) && isMediaSource(part.source)) {
      if (part.type === 'file') parts.push({ type: 'file', source: part.source, ...(typeof part.name === 'string' ? { name: part.name } : {}) });
      else parts.push({ type: part.type as 'image' | 'audio' | 'video', source: part.source });
      continue;
    }
    return undefined;
  }
  return parts;
}

/** Extract structured media parts from a stored tool result or user message. */
export function contentPartsFromStored(value: unknown): ContentPart[] | undefined {
  let parsed = value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{')) return undefined;
    try { parsed = JSON.parse(trimmed) as unknown; }
    catch { return undefined; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.kind === 'qorkbot.content') return contentPartsFromUnknown(record.parts);
  return contentPartsFromUnknown(record.parts) ?? contentPartsFromUnknown(record.content);
}

export function storedContentEnvelope(parts: ContentPart[]): string {
  return JSON.stringify({ kind: 'qorkbot.content', parts });
}

export function mediaKind(mediaType: string): 'image' | 'audio' | 'video' | 'file' {
  if (mediaType.startsWith('image/')) return 'image';
  if (mediaType.startsWith('audio/')) return 'audio';
  if (mediaType.startsWith('video/')) return 'video';
  return 'file';
}

export function sniffMediaType(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString('ascii') === 'GIF87a') return 'image/gif';
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString('ascii') === 'GIF89a') return 'image/gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') return 'video/mp4';
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'OggS') return 'audio/ogg';
  if (bytes.length >= 3 && bytes.subarray(0, 3).toString('ascii') === 'ID3') return 'audio/mpeg';
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) return 'audio/mpeg';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WAVE') return 'audio/wav';
  return undefined;
}

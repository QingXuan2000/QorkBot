import type { ContentPart, MediaSource } from './protocol/schemas.js';

export function inlineMedia(source: MediaSource): { mediaType: string; data: string } | undefined {
  if (source.type !== 'inline') return undefined;
  return { mediaType: source.mediaType, data: source.data };
}

export function mediaDataUrl(source: MediaSource): string | undefined {
  const inline = inlineMedia(source);
  if (inline) return 'data:' + inline.mediaType + ';base64,' + inline.data;
  if (source.type === 'url') return source.url;
  return undefined;
}

export function textFromParts(parts: readonly ContentPart[]): string {
  return parts.map((part) => {
    if (part.type === 'text') return part.text;
    if (part.type === 'refusal') return part.text ?? '';
    if (part.type === 'image' || part.type === 'audio' || part.type === 'video' || part.type === 'file') {
      const mediaType = part.source.type === 'inline' ? part.source.mediaType : part.type;
      return '[' + part.type + ' ' + mediaType + ']';
    }
    return '';
  }).filter(Boolean).join('\n');
}

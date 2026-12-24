import type { UiAttachment } from '../types';

export interface ParsedMessageContent {
  content: string;
  attachments: UiAttachment[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function fallbackAttachmentName(type: string): string {
  if (type === 'image') return '图片附件';
  if (type === 'audio') return '音频附件';
  if (type === 'video') return '视频附件';
  if (type === 'file') return '文件附件';
  return '附件';
}

function inlineImagePreview(source: unknown): string | undefined {
  if (!isRecord(source) || source.type !== 'inline') return undefined;
  if (typeof source.mediaType !== 'string' || !/^image\/[a-z0-9.+-]+$/i.test(source.mediaType)) return undefined;
  if (typeof source.data !== 'string' || !source.data) return undefined;
  return `data:${source.mediaType};base64,${source.data}`;
}

export function parseStoredMessageContent(raw: string): ParsedMessageContent {
  const plain = { content: raw, attachments: [] };
  if (!raw.trimStart().startsWith('{')) return plain;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return plain;
  }
  if (!isRecord(parsed) || parsed.kind !== 'qorkbot.content' || !Array.isArray(parsed.parts)) return plain;

  const textParts: string[] = [];
  const attachments: UiAttachment[] = [];
  for (const [index, item] of parsed.parts.entries()) {
    if (!isRecord(item) || typeof item.type !== 'string') continue;
    if (item.type === 'text') {
      if (typeof item.text === 'string' && item.text) textParts.push(item.text);
      continue;
    }
    if (!['image', 'audio', 'video', 'file'].includes(item.type)) continue;
    const name = typeof item.name === 'string' && item.name.trim()
      ? item.name
      : `${fallbackAttachmentName(item.type)} ${index + 1}`;
    const previewUrl = item.type === 'image' ? inlineImagePreview(item.source) : undefined;
    attachments.push({ name, ...(previewUrl ? { previewUrl } : {}) });
  }

  if (textParts.length === 0 && attachments.length === 0) return plain;
  return {
    content: textParts.join('\n\n'),
    attachments,
  };
}

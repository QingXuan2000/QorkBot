import type { MessageContentPart, PendingAttachment } from '../types';

export const MAX_ATTACHMENT_COUNT = 8;
export const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 4_000_000;

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`无法读取文件：${file.name}`));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(file);
  });
}

export async function readAttachment(file: File): Promise<PendingAttachment> {
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`单个文件不能超过 ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB。`);
  }
  const dataUrl = await readAsDataUrl(file);
  const comma = dataUrl.indexOf(',');
  if (comma < 0) throw new Error(`无法读取文件：${file.name}`);
  const mediaType = file.type || 'application/octet-stream';
  return {
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    name: file.name,
    size: file.size,
    mediaType,
    data: dataUrl.slice(comma + 1),
    kind: mediaType.startsWith('image/') ? 'image' : 'file',
  };
}

export function totalAttachmentBytes(attachments: PendingAttachment[]): number {
  return attachments.reduce((sum, attachment) => sum + attachment.size, 0);
}

export function toMessageParts(attachments: PendingAttachment[]): MessageContentPart[] {
  return attachments.map((attachment) => ({
    type: attachment.kind,
    name: attachment.name,
    source: {
      type: 'inline',
      mediaType: attachment.mediaType,
      data: attachment.data,
    },
  }));
}

export function attachmentPreviewUrl(attachment: PendingAttachment): string | undefined {
  if (attachment.kind !== 'image') return undefined;
  return `data:${attachment.mediaType};base64,${attachment.data}`;
}

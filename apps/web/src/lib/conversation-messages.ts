import type { PublicMessage, UiMessage } from '../types';
import { parseStoredMessageContent } from './message-content';
export function mapMessages(records: PublicMessage[]): UiMessage[] {
  return records.flatMap((record) => {
    if (record.role !== 'user' && record.role !== 'assistant' && record.role !== 'system') return [];
    const rawContent = record.content ?? '';
    const parsed = record.role === 'user'
      ? parseStoredMessageContent(rawContent)
      : { content: rawContent, attachments: [] };
    if (!parsed.content && parsed.attachments.length === 0 && record.role !== 'assistant') return [];
    return [{
      id: record.id,
      runId: record.runId,
      role: record.role,
      content: parsed.content,
      ...(parsed.attachments.length ? { attachments: parsed.attachments } : {}),
      ...(record.toolNames?.length ? { toolNames: record.toolNames } : {}),
      ...(record.toolCalls?.length ? { toolCalls: record.toolCalls } : {}),
      ...(record.role === 'user' ? { state: 'sent' as const } : {}),
    }];
  });
}

const ASSISTANT_MESSAGE_PREVIEW_LIMIT = 240;

export function compactAssistantMessage(content: string | null | undefined): string | null {
  const normalized = content?.replace(/\s+/g, ' ').trim() ?? '';
  if (!normalized) return null;
  return normalized.length > ASSISTANT_MESSAGE_PREVIEW_LIMIT
    ? `${normalized.slice(0, ASSISTANT_MESSAGE_PREVIEW_LIMIT - 1)}…`
    : normalized;
}

export function latestAssistantMessagePreview(messages: UiMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'assistant') continue;
    const preview = compactAssistantMessage(message.content);
    if (preview) return preview;
  }
  return null;
}


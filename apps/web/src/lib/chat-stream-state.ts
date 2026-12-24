import type { UiMessage } from '../types';

export function appendChatDelta(messages: UiMessage[], id: string, text: string): UiMessage[] {
  const lastIndex = messages.length - 1;
  if (lastIndex >= 0 && messages[lastIndex]?.id === id) {
    const current = messages[lastIndex]!;
    return [...messages.slice(0, lastIndex), { ...current, content: current.content + text }];
  }
  for (let index = lastIndex; index >= 0; index--) {
    if (messages[index]?.id === id) {
      const next = messages.slice();
      next[index] = { ...messages[index]!, content: messages[index]!.content + text };
      return next;
    }
  }
  return [...messages, { id, role: 'assistant', content: text, streaming: true }];
}

export function commitChatSegment(messages: UiMessage[], id: string, segment: {
  segmentId: string; text: string; toolNames: string[]; toolCalls?: UiMessage['toolCalls'];
}): UiMessage[] {
  const committed: UiMessage = { id: `segment-${segment.segmentId}`, renderKey: id, role: 'assistant',
    content: segment.text, toolNames: segment.toolNames, ...(segment.toolCalls ? { toolCalls: segment.toolCalls } : {}) };
  return messages.some((message) => message.id === id)
    ? messages.map((message) => message.id === id ? committed : message)
    : [...messages, committed];
}

export function updateChatTool(messages: UiMessage[], id: string, status: string): UiMessage[] {
  return messages.map((message) => message.toolCalls?.some((tool) => tool.id === id)
    ? { ...message, toolCalls: message.toolCalls.map((tool) => tool.id === id ? { ...tool, status } : tool) } : message);
}

export function completeChat(messages: UiMessage[], userId: string, activeId: string, runId: string, reply: string): UiMessage[] {
  const committed: UiMessage = { id: `assistant-${runId}`, renderKey: activeId, role: 'assistant', content: reply };
  const settled = messages.map((message) => message.id === userId ? { ...message, state: 'sent' as const }
    : message.id === activeId ? committed : message);
  return settled.some((message) => message.id === committed.id) ? settled : [...settled, committed];
}

function sameToolCalls(left: UiMessage['toolCalls'], right: UiMessage['toolCalls']): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (left[index]!.id !== right[index]!.id
      || left[index]!.name !== right[index]!.name
      || left[index]!.status !== right[index]!.status) return false;
  }
  return true;
}

function sameAttachments(left: UiMessage['attachments'], right: UiMessage['attachments']): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (left[index]!.name !== right[index]!.name
      || left[index]!.previewUrl !== right[index]!.previewUrl) return false;
  }
  return true;
}

function sameMessageContent(left: UiMessage, right: UiMessage): boolean {
  return left.role === right.role
    && left.content === right.content
    && (left.role !== 'user' || left.runId === right.runId)
    && left.state === right.state
    && left.streaming === right.streaming
    && sameToolCalls(left.toolCalls, right.toolCalls)
    && sameAttachments(left.attachments, right.attachments)
    && (left.toolNames?.length ?? 0) === (right.toolNames?.length ?? 0)
    && (left.toolNames ?? []).every((name, index) => name === right.toolNames?.[index]);
}

// History uses database IDs, while a live turn has temporary IDs. Keep the
// React identity of matching messages across the history refresh.
export function reconcileConversation(current: UiMessage[], records: UiMessage[]): UiMessage[] {
  const byId = new Map(current.map(message => [message.id, message]));
  const reserved = new Set(records.map(message => message.id));
  const used = new Set<UiMessage>();
  const result = [...records];
  const byContent = new Map<string, UiMessage[]>();
  for (const message of current) {
    const key = `${message.role}\u0000${message.content}`;
    const bucket = byContent.get(key);
    if (bucket) bucket.push(message);
    else byContent.set(key, [message]);
  }
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index]!;
    let previous = byId.get(record.id);
    if (!previous) {
      const bucket = byContent.get(`${record.role}\u0000${record.content}`);
      while (bucket && bucket.length > 0) {
        const candidate = bucket.pop()!;
        if (!used.has(candidate) && !reserved.has(candidate.id)) {
          previous = candidate;
          break;
        }
      }
    }
    if (previous) {
      used.add(previous);
      if (sameMessageContent(previous, record)) {
        if (previous.renderKey !== undefined || previous.id === record.id) {
          result[index] = previous;
        } else {
          result[index] = { ...previous, renderKey: previous.id };
        }
      } else {
        result[index] = { ...record, renderKey: previous.renderKey ?? previous.id };
      }
    }
  }
  return result;
}

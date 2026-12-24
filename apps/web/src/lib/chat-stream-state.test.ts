import { describe, expect, it } from 'vitest';
import { appendChatDelta, commitChatSegment, completeChat, reconcileConversation, updateChatTool } from './chat-stream-state';
import type { UiMessage } from '../types';

describe('chat stream state', () => {
  it('keeps tool turns separate and settles the final reply without losing either', () => {
    let messages: UiMessage[] = [{ id: 'user', role: 'user', content: '你好', state: 'sending' }];
    messages = appendChatDelta(messages, 'first', '我先');
    messages = appendChatDelta(messages, 'first', '查看。');
    messages = commitChatSegment(messages, 'first', { segmentId: 'inv-1', text: '我先查看。', toolNames: ['grep'] });
    messages = appendChatDelta(messages, 'second', '查看');
    messages = appendChatDelta(messages, 'second', '完成。');
    messages = completeChat(messages, 'user', 'second', 'run-1', '查看完成。');
    expect(messages).toEqual([
      { id: 'user', role: 'user', content: '你好', state: 'sent' },
      { id: 'segment-inv-1', renderKey: 'first', role: 'assistant', content: '我先查看。', toolNames: ['grep'] },
      { id: 'assistant-run-1', renderKey: 'second', role: 'assistant', content: '查看完成。' },
    ]);
    expect(completeChat(messages, 'user', 'second', 'run-1', '查看完成。')).toEqual(messages);
  });

  it('preserves the live message identity through long output, completion and history sync', () => {
    const prose = ['# 雨后，沿着河岸走', ...Array.from({ length: 40 }, (_, i) =>
      `## ${i === 0 ? '一条刚刚苏醒的河' : i === 1 ? '桥下的旧长椅' : '河岸 ' + i}\n\n` +
      '雨后的河水缓缓流过，桥下的长椅还留着水珠。'.repeat(8)), '## 把今天带回去\n\n我带着面包回家。'].join('\n\n');
    let messages: UiMessage[] = [{ id: 'local-user', role: 'user', content: '再来一篇长散文' }];
    for (let offset = 0; offset < prose.length; offset += 19) {
      messages = appendChatDelta(messages, 'live', prose.slice(offset, offset + 19));
      expect(messages.at(-1)?.id).toBe('live');
    }
    messages = completeChat(messages, 'local-user', 'live', 'run', prose);
    expect(messages.at(-1)).toMatchObject({ renderKey: 'live', content: prose });
    expect(messages.at(-1)?.streaming).toBeUndefined();
    const synced = reconcileConversation(messages, [
      { id: 'db-user', role: 'user', content: '再来一篇长散文', state: 'sent' },
      { id: 'db-assistant', role: 'assistant', content: prose },
    ]);
    expect(synced.map(message => message.renderKey)).toEqual(['local-user', 'live']);
    expect(synced.at(-1)?.content).toBe(prose);
    expect(synced.at(-1)).toBe(messages.at(-1));
    expect(reconcileConversation(synced, synced).map(message => message.renderKey)).toEqual(['local-user', 'live']);
  });

  it('updates the tool status on its own segment', () => {
    const messages = commitChatSegment([], 'first', { segmentId: 'inv-1', text: '查看', toolNames: ['grep'],
      toolCalls: [{ id: 'tool-1', name: 'grep', status: 'proposed' }] });
    expect(updateChatTool(messages, 'tool-1', 'succeeded')[0]?.toolCalls).toEqual([
      { id: 'tool-1', name: 'grep', status: 'succeeded' },
    ]);
  });
});

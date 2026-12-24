import { describe, expect, it } from 'vitest';
import { storedMessageContent } from '@qorkbot/gateway-contracts';
import { parseStoredMessageContent } from './message-content';

describe('parseStoredMessageContent', () => {
  it('keeps plain text unchanged', () => {
    expect(parseStoredMessageContent('普通消息')).toEqual({
      content: '普通消息',
      attachments: [],
    });
  });

  it('extracts text and image previews from a stored envelope', () => {
    const raw = JSON.stringify({
      kind: 'qorkbot.content',
      parts: [
        { type: 'text', text: '请看这张图' },
        {
          type: 'image',
          name: 'screen.png',
          source: { type: 'inline', mediaType: 'image/png', data: 'AQID' },
        },
      ],
    });

    expect(parseStoredMessageContent(raw)).toEqual({
      content: '请看这张图',
      attachments: [{ name: 'screen.png', previewUrl: 'data:image/png;base64,AQID' }],
    });
  });

  it('round-trips text and image parts produced by the storage contract', () => {
    const raw = storedMessageContent({
      message: '图片说明',
      parts: [{
        type: 'image',
        name: 'screen.png',
        source: { type: 'inline', mediaType: 'image/png', data: 'AQID' },
      }],
    });

    expect(parseStoredMessageContent(raw)).toEqual({
      content: '图片说明',
      attachments: [{ name: 'screen.png', previewUrl: 'data:image/png;base64,AQID' }],
    });
  });

  it('preserves non-envelope JSON as message text', () => {
    expect(parseStoredMessageContent('{"hello":"world"}')).toEqual({
      content: '{"hello":"world"}',
      attachments: [],
    });
  });
});

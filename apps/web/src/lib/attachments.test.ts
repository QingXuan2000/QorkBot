import { describe, expect, it } from 'vitest';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_COUNT,
  MAX_TOTAL_ATTACHMENT_BYTES,
  toMessageParts,
  totalAttachmentBytes,
} from './attachments';
import type { PendingAttachment } from '../types';

const image: PendingAttachment = {
  id: 'image-1',
  name: 'layout.png',
  size: 1_200,
  mediaType: 'image/png',
  data: 'aW1hZ2U=',
  kind: 'image',
};

const file: PendingAttachment = {
  id: 'file-1',
  name: 'notes.txt',
  size: 800,
  mediaType: 'text/plain',
  data: 'bm90ZXM=',
  kind: 'file',
};

describe('attachment helpers', () => {
  it('keeps the browser upload limits explicit', () => {
    expect(MAX_ATTACHMENT_COUNT).toBe(8);
    expect(MAX_ATTACHMENT_BYTES).toBe(3 * 1024 * 1024);
    expect(MAX_TOTAL_ATTACHMENT_BYTES).toBe(4_000_000);
    expect(Math.ceil(MAX_TOTAL_ATTACHMENT_BYTES / 3) * 4).toBeLessThanOrEqual(5_500_000);
  });

  it('sums attachment sizes and maps inline message parts', () => {
    expect(totalAttachmentBytes([image, file])).toBe(2_000);
    expect(toMessageParts([image, file])).toEqual([
      {
        type: 'image',
        name: 'layout.png',
        source: { type: 'inline', mediaType: 'image/png', data: 'aW1hZ2U=' },
      },
      {
        type: 'file',
        name: 'notes.txt',
        source: { type: 'inline', mediaType: 'text/plain', data: 'bm90ZXM=' },
      },
    ]);
  });
});

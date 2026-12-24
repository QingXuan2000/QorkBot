import { describe, expect, it } from 'vitest';
import { isMarkdownContent } from './ai-message-format';

describe('isMarkdownContent', () => {
  it('treats plain prose as plain text', () => {
    expect(isMarkdownContent('你好，这是一段没有格式的回复。')).toBe(false);
    expect(isMarkdownContent('第一行\n第二行\n\n第三段')).toBe(false);
    expect(isMarkdownContent('snake_case_name 和 3 * 4 * 5')).toBe(false);
  });

  it('detects common Markdown syntax', () => {
    expect(isMarkdownContent('## 标题\n正文')).toBe(true);
    expect(isMarkdownContent('- 第一项\n- 第二项')).toBe(true);
    expect(isMarkdownContent('1. 第一步\n2. 第二步')).toBe(true);
    expect(isMarkdownContent('> 引用')).toBe(true);
    expect(isMarkdownContent('**加粗** 与 `行内代码`')).toBe(true);
    expect(isMarkdownContent('[链接](https://example.com)')).toBe(true);
    expect(isMarkdownContent('```ts\nconst value = 1;\n```')).toBe(true);
    expect(isMarkdownContent('```mermaid\ngraph TD; A-->B\n```')).toBe(true);
    expect(isMarkdownContent('| 列 | 值 |\n| --- | --- |\n| a | b |')).toBe(true);
    expect(isMarkdownContent('第一行<br>第二行')).toBe(true);
  });
});

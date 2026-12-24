import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarkdownMessage } from './MarkdownMessage';

describe('MarkdownMessage', () => {
  it('renders HTML line-break tags inside GFM table cells', () => {
    const content = [
      '| 项目 | 内容 |',
      '| --- | --- |',
      '| 列表 | 第一项<br>第二项<BR />第三项 |',
    ].join('\n');

    const html = renderToStaticMarkup(<MarkdownMessage content={content} />);

    expect(html).toMatch(/第一项<br\/>\s*第二项<br\/>\s*第三项/);
    expect(html).not.toContain('&lt;br');
  });

  it('does not enable arbitrary raw HTML', () => {
    const html = renderToStaticMarkup(
      <MarkdownMessage content={'<script>alert("x")</script>'} />,
    );

    expect(html).not.toContain('<script>');
  });

  it('highlights fenced source code', () => {
    const html = renderToStaticMarkup(
      <MarkdownMessage content={'```python\ndef greet():\n    return "hello"\n```'} />,
    );

    expect(html).toContain('language-python');
    expect(html).toMatch(/<span class="hljs-keyword">def<\/span>/);
    expect(html).toMatch(/<span class="hljs-string">/);
  });

  it('closes fenced code blocks that end without a trailing newline', () => {
    const html = renderToStaticMarkup(
      <MarkdownMessage content={'```python\nprint("hi")\n```'} />,
    );

    expect(html).toContain('language-python');
    expect(html).not.toContain('```');
  });

  it('parses single-line headings without a trailing newline', () => {
    const html = renderToStaticMarkup(<MarkdownMessage content="## 标题" />);

    expect(html).toContain('<h2>标题</h2>');
    expect(html).not.toContain('## 标题');
  });

  it('renders inline markdown elements', () => {
    const content = '**加粗** 与 *斜体*、`code`、~~删除~~ 和 [链接](https://example.com) <br> ![图](https://example.com/a.png)';
    const html = renderToStaticMarkup(<MarkdownMessage content={content} />);

    expect(html).toContain('<strong>加粗</strong>');
    expect(html).toContain('<em>斜体</em>');
    expect(html).toContain('<code class="inline-code">code</code>');
    expect(html).toContain('<del>删除</del>');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('<br/>');
    expect(html).toContain('markdown-image');
    expect(html).toContain('data-lightbox-src="https://example.com/a.png"');
    expect(html).not.toContain('lightbox-trigger');
    expect(html).not.toContain('ai-text-reveal');
  });

  it('keeps a streaming heading as a heading before the line is closed', () => {
    const html = renderToStaticMarkup(<MarkdownMessage content="## 标题" streaming />);

    expect(html).toContain('<h2>');
    expect(html).toContain('标题');
    expect(html).not.toContain('<p>## 标题</p>');
  });

  it('keeps a streaming table row and a closing fence visible', () => {
    const table = renderToStaticMarkup(
      <MarkdownMessage content={'| 项目 | 内容 |\n| --- | --- |\n| 列表 | 第一项 |'} streaming />,
    );
    expect(table).toContain('<table>');
    expect(table).toContain('第一项');

    const code = renderToStaticMarkup(
      <MarkdownMessage content={'```python\nprint("hi")\n```'} streaming />,
    );
    expect(code).toContain('language-python');
    expect(code).toContain('print');
    expect(code).not.toContain('```');
  });
});

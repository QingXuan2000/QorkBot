import {
  Fragment,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
  type ReactNode,
} from 'react';
import { Check, Copy } from 'lucide-react';
import {
  parseInline,
  StreamParser,
  type Block,
  type BlockMeta,
  type InlinePlugin,
  type InlineToken,
} from 'stream-md';
import hljs from 'highlight.js/lib/common';
import { ZeroJitter, type LayoutState, type ZeroJitterHandle } from 'zero-jitter';
import { isMarkdownContent } from '../lib/ai-message-format';
import { LightboxImage } from './ImageLightbox';
import { MermaidDiagram } from './MermaidDiagram';

const htmlBreakPlugin: InlinePlugin = {
  name: 'br',
  triggers: '<',
  match(text, position) {
    const match = /^<br\s*\/?>/i.exec(text.slice(position));
    if (!match) return null;
    return { consumed: match[0].length, token: { type: 'br', content: '' } };
  },
  render: () => <br />,
};

const inlinePlugins: InlinePlugin[] = [htmlBreakPlugin];

interface RevealSegment {
  id: number;
  length: number;
  createdAt: number;
}

interface RevealPlan {
  visible: string;
  settled: number;
  segments: RevealSegment[];
}

interface InlineRenderContext {
  reveal: boolean;
  settled: number;
  segments: RevealSegment[];
  segmentEnds: number[];
  offset: number;
}

interface ParsedInline {
  tokens: InlineToken[];
  visible: string;
}

function parseInlineContent(text: string): ParsedInline {
  const tokens = parseInline(text, { plugins: inlinePlugins });
  return {
    tokens,
    visible: tokens.map(visibleTextOfToken).join(''),
  };
}

function visibleTextOfToken(token: InlineToken): string {
  if (token.type === 'br') return '';
  if (token.type === 'image' && token.href) return '';
  if (token.type === 'link' && !token.href) return token.content;
  if (token.children && token.children.length > 0) {
    return token.children.map(visibleTextOfToken).join('');
  }
  return token.content;
}

function buildRevealPlan(
  previous: RevealPlan,
  visible: string,
  reveal: boolean,
  nextId: { current: number },
): RevealPlan {
  if (!reveal) {
    return previous.visible === visible && previous.segments.length === 0
      ? previous
      : { visible, settled: visible.length, segments: [] };
  }
  if (previous.visible === visible) return previous;
  let common = 0;
  const limit = Math.min(previous.visible.length, visible.length);
  while (common < limit && previous.visible.charCodeAt(common) === visible.charCodeAt(common)) common++;
  const segments: RevealSegment[] = [];
  let settled = previous.settled;
  if (common >= previous.settled) {
    const now = Date.now();
    let offset = previous.settled;
    for (const segment of previous.segments) {
      const end = offset + segment.length;
      if (end <= common) {
        if (now - segment.createdAt >= REVEAL_DURATION_MS) {
          settled = end;
        } else {
          segments.push(segment);
        }
      } else if (offset < common) {
        if (now - segment.createdAt >= REVEAL_DURATION_MS) {
          settled = common;
        } else {
          segments.push({ id: segment.id, length: common - offset, createdAt: segment.createdAt });
        }
      }
      offset = end;
      if (offset >= common) break;
    }
  } else {
    settled = common;
  }
  if (visible.length > common) {
    segments.push({ id: nextId.current++, length: visible.length - common, createdAt: Date.now() });
  }
  return { visible, settled, segments };
}

function renderRevealText(text: string, context: InlineRenderContext): ReactNode {
  const start = context.offset;
  context.offset += text.length;
  if (!context.reveal || text.length === 0) return text;
  const nodes: ReactNode[] = [];
  let position = 0;
  while (position < text.length) {
    const absolute = start + position;
    if (absolute < context.settled) {
      const take = Math.min(context.settled - absolute, text.length - position);
      nodes.push(text.slice(position, position + take));
      position += take;
      continue;
    }
    let index = 0;
    while (index < context.segmentEnds.length && context.segmentEnds[index]! <= absolute) index++;
    const segment = context.segments[index];
    if (!segment) {
      nodes.push(text.slice(position));
      break;
    }
    const end = context.segmentEnds[index]!;
    const take = Math.min(end - absolute, text.length - position);
    if (take <= 0) {
      nodes.push(text.slice(position));
      break;
    }
    nodes.push(
      <span key={`${segment.id}:${position}`} className="ai-text-reveal">
        {text.slice(position, position + take)}
      </span>,
    );
    position += take;
  }
  return nodes.length === 1 ? nodes[0] : nodes;
}

function renderInlineChildren(token: InlineToken, context: InlineRenderContext): ReactNode {
  if (token.children && token.children.length > 0) {
    return token.children.map((child, index) => renderInlineToken(child, index, context));
  }
  return renderRevealText(token.content, context);
}

function renderInlineToken(token: InlineToken, key: number, context: InlineRenderContext): ReactNode {
  for (const plugin of inlinePlugins) {
    if (plugin.render && (plugin.name === token.type || token.type === 'math')) {
      const node = plugin.render(token);
      if (node !== null && node !== undefined) {
        return <Fragment key={key}>{node}</Fragment>;
      }
    }
  }
  switch (token.type) {
    case 'text':
      return <Fragment key={key}>{renderRevealText(token.content, context)}</Fragment>;
    case 'br':
      return <br key={key} />;
    case 'bold':
      return <strong key={key}>{renderInlineChildren(token, context)}</strong>;
    case 'italic':
      return <em key={key}>{renderInlineChildren(token, context)}</em>;
    case 'bolditalic':
      return <strong key={key}><em>{renderInlineChildren(token, context)}</em></strong>;
    case 'strikethrough':
      return <del key={key}>{renderInlineChildren(token, context)}</del>;
    case 'code':
      return <code key={key} className="inline-code">{renderRevealText(token.content, context)}</code>;
    case 'link': {
      if (!token.href) {
        return <Fragment key={key}>{renderRevealText(token.content, context)}</Fragment>;
      }
      const children = renderInlineChildren(token, context);
      return (
        <a key={key} href={token.href} title={token.title} target="_blank" rel="noreferrer noopener">
          {children}
        </a>
      );
    }
    case 'image': {
      if (!token.href) {
        return <Fragment key={key}>{renderRevealText(token.content, context)}</Fragment>;
      }
      return <LightboxImage key={key} src={token.href} alt={token.alt ?? ''} className="markdown-image" />;
    }
    default:
      return <Fragment key={key}>{token.content}</Fragment>;
  }
}

const StreamingInline = memo(function StreamingInline({ text, reveal }: { text: string; reveal: boolean }) {
  const parsed = useMemo(() => parseInlineContent(text), [text]);
  const { tokens, visible } = parsed;
  const nextSegmentId = useRef(0);
  const planRef = useRef<RevealPlan>({ visible: '', settled: 0, segments: [] });
  const plan = buildRevealPlan(planRef.current, visible, reveal, nextSegmentId);
  planRef.current = plan;
  const segmentEnds = useMemo(() => {
    const ends: number[] = [];
    let total = plan.settled;
    for (const segment of plan.segments) {
      total += segment.length;
      ends.push(total);
    }
    return ends;
  }, [plan]);
  const context: InlineRenderContext = {
    reveal: reveal && plan.segments.length > 0,
    settled: plan.settled,
    segments: plan.segments,
    segmentEnds,
    offset: 0,
  };
  return <>{tokens.map((token, index) => renderInlineToken(token, index, context))}</>;
});

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);
}

function highlightCodeHtml(code: string, language: string): string {
  const name = language.trim().toLowerCase();
  if (name && hljs.getLanguage(name)) {
    try {
      return hljs.highlight(code, { language: name, ignoreIllegals: true }).value;
    } catch {
      return escapeHtml(code);
    }
  }
  return escapeHtml(code);
}

function splitHighlightedLines(html: string): string[] {
  const lines: string[] = [];
  const stack: string[] = [];
  let current = '';
  const tokenPattern = /<span[^>]*>|<\/span>|[^<]+/g;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(html)) !== null) {
    const token = match[0];
    if (token === '</span>') {
      stack.pop();
      current += token;
    } else if (token.startsWith('<span')) {
      stack.push(token);
      current += token;
    } else {
      const parts = token.split('\n');
      for (let index = 0; index < parts.length; index++) {
        if (index > 0) {
          current += '</span>'.repeat(stack.length);
          lines.push(current);
          current = stack.join('');
        }
        current += parts[index];
      }
    }
  }
  lines.push(current + '</span>'.repeat(stack.length));
  return lines;
}

function SourceCodeBlock({ code, language, streaming }: { code: string; language: string; streaming: boolean }) {
  const [copied, setCopied] = useState(false);
  const languageLabel = language ? language.charAt(0).toUpperCase() + language.slice(1) : 'Code';
  const highlighted = useMemo(
    () => streaming ? '' : highlightCodeHtml(code, language),
    [code, language, streaming],
  );
  const highlightedLines = useMemo(() => splitHighlightedLines(highlighted), [highlighted]);
  const plainLines = useMemo(() => streaming ? code.split('\n') : [], [code, streaming]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_600);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="code-block">
      <div className="code-block-header">
        <span>{languageLabel}</span>
        <button
          className="code-copy"
          type="button"
          onClick={() => { void copy(); }}
          aria-label={copied ? '已复制代码' : '复制代码'}
          title={copied ? '已复制' : '复制代码'}
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </button>
      </div>
      <pre>
        <code className={language ? `language-${language}` : undefined}>
          {streaming
            ? plainLines.map((line, index) => (
                <Fragment key={index}>
                  <span className="ai-text-reveal">{line}</span>
                  {index < plainLines.length - 1 ? '\n' : null}
                </Fragment>
              ))
            : highlightedLines.map((line, index) => (
                <Fragment key={index}>
                  <span dangerouslySetInnerHTML={{ __html: line }} />
                  {index < highlightedLines.length - 1 ? '\n' : null}
                </Fragment>
              ))}
        </code>
      </pre>
    </div>
  );
}

interface ParsedListItem {
  text: string;
  indent: number;
  isTask?: boolean;
  taskChecked?: boolean;
  children?: ParsedListItem[];
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\||\|$/g, '');
  if (!trimmed) return [];
  const cells: string[] = [];
  let buffer = '';
  for (let index = 0; index < trimmed.length; index++) {
    const character = trimmed[index];
    if (character === '\\' && trimmed[index + 1] === '|') {
      buffer += '|';
      index++;
    } else if (character === '|') {
      cells.push(buffer.trim());
      buffer = '';
    } else {
      buffer += character;
    }
  }
  cells.push(buffer.trim());
  return cells;
}

type TableAlignment = 'left' | 'center' | 'right' | 'none';

function isTableSeparatorRow(line: string): boolean {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function parseTableContent(content: string): {
  headers: string[];
  rows: string[][];
  alignments: TableAlignment[];
} {
  const lines = content.split('\n').filter((line) => line.trim() !== '');
  if (lines.length === 0) return { headers: [], rows: [], alignments: [] };
  const headers = splitTableRow(lines[0]);
  let alignments: TableAlignment[] = headers.map(() => 'none');
  let dataStart = 1;
  if (lines.length > 1 && isTableSeparatorRow(lines[1])) {
    alignments = splitTableRow(lines[1]).map((cell) => {
      const trimmed = cell.trim();
      const left = trimmed.startsWith(':');
      const right = trimmed.endsWith(':');
      if (left && right) return 'center';
      if (right) return 'right';
      if (left) return 'left';
      return 'none';
    });
    dataStart = 2;
  }
  return {
    headers,
    rows: lines.slice(dataStart).map(splitTableRow),
    alignments,
  };
}

function parseListItems(content: string): ParsedListItem[] {
  const flat: ParsedListItem[] = [];
  for (const line of content.split('\n')) {
    const match = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (!match) {
      const previous = flat[flat.length - 1];
      if (previous) previous.text += '\n' + line.trim();
      continue;
    }
    const indent = match[1].length;
    let text = match[2];
    let isTask: boolean | undefined;
    let taskChecked: boolean | undefined;
    const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(text);
    if (taskMatch) {
      isTask = true;
      taskChecked = taskMatch[1] !== ' ';
      text = taskMatch[2];
    }
    flat.push({ text, indent, ...(isTask === undefined ? {} : { isTask, taskChecked }) });
  }
  const root: ParsedListItem[] = [];
  const stack: Array<{ indent: number; list: ParsedListItem[] }> = [{ indent: -1, list: root }];
  for (const item of flat) {
    while (stack.length > 1 && item.indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].list;
    parent.push(item);
    item.children ??= [];
    stack.push({ indent: item.indent, list: item.children });
  }
  const strip = (items: ParsedListItem[]): ParsedListItem[] => {
    for (const item of items) {
      if (item.children && item.children.length === 0) delete item.children;
      else if (item.children) strip(item.children);
    }
    return items;
  };
  return strip(root);
}

function ListItemView({ item, reveal }: { item: ParsedListItem; reveal: boolean }) {
  return (
    <li>
      {item.isTask !== undefined ? (
        <input
          type="checkbox"
          className="task-checkbox"
          checked={!!item.taskChecked}
          readOnly
          aria-label={item.taskChecked ? '已完成' : '未完成'}
        />
      ) : null}
      <StreamingInline text={item.text} reveal={reveal} />
      {item.children && item.children.length > 0 ? (
        <ul>{item.children.map((child, index) => <ListItemView key={index} item={child} reveal={reveal} />)}</ul>
      ) : null}
    </li>
  );
}

function StreamList({ block, reveal }: { block: Block; reveal: boolean }) {
  const ordered = block.meta.ordered ?? false;
  const items = useMemo(() => parseListItems(block.content), [block.content]);
  const ListTag = ordered ? 'ol' : 'ul';
  return (
    <ListTag start={ordered && block.meta.start && block.meta.start !== 1 ? block.meta.start : undefined}>
      {items.map((item, index) => <ListItemView key={index} item={item} reveal={reveal} />)}
    </ListTag>
  );
}

function StreamTable({ block, reveal }: { block: Block; reveal: boolean }) {
  const { headers, rows, alignments } = useMemo(
    () => parseTableContent(block.content),
    [block.content],
  );
  const alignClass = (alignment: TableAlignment | undefined) => (
    alignment && alignment !== 'none' ? `table-align-${alignment}` : undefined
  );
  return (
    <div className="table-scroll">
      <table>
        {headers.length > 0 ? (
          <thead>
            <tr>
              {headers.map((header, index) => (
                <th key={index} className={alignClass(alignments[index])}>
                  <StreamingInline text={header} reveal={reveal} />
                </th>
              ))}
            </tr>
          </thead>
        ) : null}
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, columnIndex) => (
                <td key={columnIndex} className={alignClass(alignments[columnIndex])}>
                  <StreamingInline text={cell} reveal={reveal} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface BlockViewProps {
  block: Block;
  active: boolean;
  live: boolean;
}

const BlockView = memo(function BlockView({ block, live }: BlockViewProps) {
  switch (block.type) {
    case 'heading': {
      const level = Math.min(6, Math.max(1, block.meta.level ?? 1));
      const HeadingTag = `h${level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      return <HeadingTag><StreamingInline text={block.content} reveal={live} /></HeadingTag>;
    }
    case 'code': {
      const code = block.content.endsWith('\n') ? block.content.slice(0, -1) : block.content;
      const language = block.meta.language ?? '';
      if (language.toLowerCase() === 'mermaid') {
        return <MermaidDiagram source={code} streaming={live} />;
      }
      return <SourceCodeBlock code={code} language={language} streaming={live} />;
    }
    case 'list':
      return <StreamList block={block} reveal={live} />;
    case 'table':
      return <StreamTable block={block} reveal={live} />;
    case 'blockquote':
      return (
        <blockquote>
          {block.content.split('\n').map((line, index) => (
            <span key={index}>
              {index > 0 ? <br /> : null}
              <StreamingInline text={line} reveal={live} />
            </span>
          ))}
        </blockquote>
      );
    case 'hr':
      return <hr />;
    case 'paragraph':
    case 'math':
    case 'html':
    default:
      return <p><StreamingInline text={block.content} reveal={live} /></p>;
  }
}, (previous, next) => (
  !previous.active && !next.active
  && previous.live === next.live
  && previous.block === next.block
  && previous.block.closed === next.block.closed
));

function appendLine(content: string, line: string): string {
  return content ? `${content}\n${line}` : line;
}

function parseListLine(line: string): { ordered: boolean; start?: number; indent: number } | null {
  const unordered = /^(\s*)([-*+])\s+(.*)$/.exec(line);
  if (unordered) return { ordered: false, indent: unordered[1].length };
  const ordered = /^(\s*)(\d{1,9})([.)])\s+(.*)$/.exec(line);
  if (ordered) {
    return {
      ordered: true,
      indent: ordered[1].length,
      start: Number.parseInt(ordered[2], 10),
    };
  }
  return null;
}

interface CodeFenceInfo {
  character: string;
  count: number;
  indent: number;
}

const codeFenceCache = new WeakMap<Block, CodeFenceInfo>();

function isClosingFenceLine(line: string, fence: CodeFenceInfo): boolean {
  const match = /^( {0,3})(`{3,}|~{3,})\s*$/.exec(line);
  return !!match
    && match[2]![0] === fence.character
    && match[2]!.length >= fence.count;
}

function codeFenceInfo(block: Block, source: string): CodeFenceInfo | undefined {
  const cached = codeFenceCache.get(block);
  if (cached) return cached;
  let current: CodeFenceInfo | undefined;
  const lines = source.endsWith('\n') ? source.split('\n') : source.split('\n').slice(0, -1);
  for (const line of lines) {
    if (current) {
      if (isClosingFenceLine(line, current)) current = undefined;
      continue;
    }
    const match = /^( {0,3})(`{3,}|~{3,})\s*([^`]*)$/.exec(line);
    if (match && !(match[2]!.startsWith('`') && match[3]!.includes('`'))) {
      current = {
        character: match[2]![0]!,
        count: match[2]!.length,
        indent: match[1]!.length,
      };
    }
  }
  if (current) codeFenceCache.set(block, current);
  return current;
}

function parseIncompleteBlock(line: string, index: number): Block {
  const fence = /^( {0,3})(`{3,}|~{3,})\s*([^`]*)$/.exec(line);
  if (fence && !(fence[2].startsWith('`') && fence[3].includes('`'))) {
    const info = fence[3].trim();
    const spaceIndex = info.search(/\s/);
    const language = spaceIndex >= 0 ? info.slice(0, spaceIndex) : info;
    return {
      id: `_incomplete-${index}`,
      type: 'code',
      content: '',
      closed: false,
      meta: { language },
    };
  }

  const atx = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/.exec(line);
  if (atx) {
    return {
      id: `_incomplete-${index}`,
      type: 'heading',
      content: (atx[2] ?? '').trim(),
      closed: true,
      meta: { level: atx[1].length },
    };
  }

  const blockquote = /^ {0,3}>\s?(.*)$/.exec(line);
  if (blockquote) {
    return {
      id: `_incomplete-${index}`,
      type: 'blockquote',
      content: blockquote[1],
      closed: false,
      meta: {},
    };
  }

  if (/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
    return {
      id: `_incomplete-${index}`,
      type: 'hr',
      content: '',
      closed: true,
      meta: {},
    };
  }

  const list = parseListLine(line);
  if (list) {
    const meta: BlockMeta = { ordered: list.ordered, indent: list.indent };
    if (list.start !== undefined) meta.start = list.start;
    return {
      id: `_incomplete-${index}`,
      type: 'list',
      content: line,
      closed: false,
      meta,
    };
  }

  return {
    id: `_incomplete-${index}`,
    type: 'paragraph',
    content: line,
    closed: false,
    meta: {},
  };
}

function buildDisplayBlocks(blocks: Block[], incompleteLine: string, source: string): Block[] {
  const display = blocks.slice();
  const lastIndex = display.length - 1;
  let last = lastIndex >= 0 ? display[lastIndex] : undefined;
  const fence = last?.type === 'code' ? codeFenceInfo(last, source) : undefined;

  // StreamParser mutates its active block in place. Snapshot it before React
  // compares props so unchanged closed blocks can stay memoized.
  if (last && !last.closed) {
    last = { ...last };
    display[lastIndex] = last;
  }

  if (!incompleteLine) return display;

  if (!last || last.closed) {
    display.push(parseIncompleteBlock(incompleteLine, display.length));
    return display;
  }

  if (last.type === 'code') {
    if (fence && isClosingFenceLine(incompleteLine, fence)) {
      last.closed = true;
    } else {
      const indentation = fence?.indent ?? 0;
      const line = indentation > 0
        ? incompleteLine.replace(new RegExp(`^ {0,${indentation}}`), '')
        : incompleteLine;
      last.content = appendLine(last.content, line);
    }
    return display;
  }

  if (last.type === 'paragraph') {
    if (/^ {0,3}=+\s*$/.test(incompleteLine)) {
      last.type = 'heading';
      last.meta = { level: 1 };
      last.closed = true;
      return display;
    }
    if (/^ {0,3}-+\s*$/.test(incompleteLine)) {
      last.type = 'heading';
      last.meta = { level: 2 };
      last.closed = true;
      return display;
    }
    if (last.content.includes('|') && !last.content.includes('\n') && isTableSeparatorRow(incompleteLine)) {
      last.type = 'table';
      last.content = appendLine(last.content, incompleteLine);
      last.meta = {};
      return display;
    }
    const next = parseIncompleteBlock(incompleteLine, display.length);
    if (next.type !== 'paragraph') {
      last.closed = true;
      display.push(next);
    } else {
      last.content = appendLine(last.content, incompleteLine);
    }
    return display;
  }

  if (last.type === 'list') {
    const list = parseListLine(incompleteLine);
    if (list && list.ordered === !!last.meta.ordered) {
      last.content = appendLine(last.content, incompleteLine);
    } else if (!list && /^\s+\S/.test(incompleteLine)) {
      last.content = appendLine(last.content, incompleteLine);
    } else {
      last.closed = true;
      display.push(parseIncompleteBlock(incompleteLine, display.length));
    }
    return display;
  }

  if (last.type === 'table') {
    if (incompleteLine.includes('|')) {
      last.content = appendLine(last.content, incompleteLine);
    } else {
      last.closed = true;
      display.push(parseIncompleteBlock(incompleteLine, display.length));
    }
    return display;
  }

  if (last.type === 'blockquote') {
    const blockquote = /^ {0,3}>\s?(.*)$/.exec(incompleteLine);
    if (blockquote) {
      last.content = appendLine(last.content, blockquote[1]);
    } else {
      last.closed = true;
      display.push(parseIncompleteBlock(incompleteLine, display.length));
    }
    return display;
  }

  last.content = appendLine(last.content, incompleteLine);
  return display;
}

function MarkdownContent({ content, streaming }: { content: string; streaming: boolean }) {
  const parserRef = useRef<StreamParser | null>(null);
  if (!parserRef.current) parserRef.current = new StreamParser();
  const parsed = useMemo(() => {
    const parser = parserRef.current!;
    const result = parser.push(content);
    return {
      blocks: result.blocks,
      incompleteLine: parser.getIncompleteLine(),
    };
  }, [content]);
  const displayBlocks = useMemo(
    () => buildDisplayBlocks(parsed.blocks, parsed.incompleteLine, content),
    [parsed, content],
  );

  return (
    <div className="markdown-body">
      {displayBlocks.map((block, index) => {
        const active = index === displayBlocks.length - 1 && !block.closed;
        return (
          <BlockView
            key={index}
            block={block}
            active={active}
            live={active && streaming}
          />
        );
      })}
    </div>
  );
}

const PLAIN_TEXT_FONT = '16px "Newsreader Variable", Georgia, "Times New Roman", Times, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", serif';
const PLAIN_TEXT_LINE_HEIGHT = 30;
const REVEAL_DURATION_MS = 80;

let measureContext: CanvasRenderingContext2D | null | undefined;

function measurePlainTextWidth(text: string): number {
  if (measureContext === undefined) {
    measureContext = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null;
  }
  if (!measureContext) return 0;
  measureContext.font = PLAIN_TEXT_FONT;
  return measureContext.measureText(text).width;
}

interface RevealStrip {
  left: number;
  top: number;
  width: number;
  height: number;
}

function plainTextRevealStrips(
  previous: LayoutState,
  next: LayoutState,
  lineHeight: number,
): RevealStrip[] {
  if (next.lineCount === 0) return [];
  let startIndex = 0;
  if (previous.lineCount > 0) {
    startIndex = Math.max(0, previous.lineCount - 1);
    for (let index = 0; index < startIndex; index++) {
      if (previous.lines[index]?.text !== next.lines[index]?.text) {
        startIndex = index;
        break;
      }
    }
  }
  const previousLast = previous.lineCount > 0 && startIndex === previous.lineCount - 1
    ? previous.lines[startIndex]
    : undefined;
  const strips: RevealStrip[] = [];
  for (let index = startIndex; index < next.lines.length; index++) {
    const line = next.lines[index];
    if (!line) continue;
    if (index === startIndex && previousLast && line.text === previousLast.text) continue;
    let left = 0;
    if (index === startIndex && previousLast && line.text.startsWith(previousLast.text)) {
      left = measurePlainTextWidth(previousLast.text);
    }
    const width = line.width - left;
    if (width < 0.5) continue;
    strips.push({
      left,
      top: line.y,
      width,
      height: lineHeight,
    });
  }
  return strips;
}

function revealPlainText(host: HTMLElement, strips: RevealStrip[]): void {
  if (strips.length === 0) return;
  for (const strip of strips) {
    if (strip.width < 1 || strip.height < 1) continue;
    const box = document.createElement('div');
    box.className = 'plain-text-reveal';
    box.style.left = `${strip.left}px`;
    box.style.top = `${strip.top}px`;
    box.style.width = `${strip.width}px`;
    box.style.height = `${strip.height}px`;
    host.appendChild(box);
    const remove = () => box.remove();
    box.addEventListener('animationend', remove, { once: true });
    window.setTimeout(remove, REVEAL_DURATION_MS + 80);
  }
}

const themeListeners = new Set<() => void>();
let themeObserver: MutationObserver | null = null;

function themeSnapshot(): boolean {
  return typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark';
}

function subscribeTheme(listener: () => void): () => void {
  themeListeners.add(listener);
  if (!themeObserver && typeof document !== 'undefined') {
    themeObserver = new MutationObserver(() => {
      for (const notify of themeListeners) notify();
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }
  return () => {
    themeListeners.delete(listener);
    if (themeListeners.size === 0) {
      themeObserver?.disconnect();
      themeObserver = null;
    }
  };
}

function useDarkTheme(): boolean {
  return useSyncExternalStore(subscribeTheme, themeSnapshot, () => false);
}

function usePlainTextReady(containerRef: RefObject<HTMLDivElement | null>): boolean {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return undefined;
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    let cancelled = false;
    const update = () => {
      if (cancelled) return;
      const widthReady = element.clientWidth > 0;
      const fontReady = !fonts || fonts.check(PLAIN_TEXT_FONT);
      setReady(widthReady && fontReady);
    };
    update();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : undefined;
    observer?.observe(element);
    if (fonts) {
      void fonts.ready.then(update).catch(() => undefined);
      fonts.addEventListener('loadingdone', update);
    }
    return () => {
      cancelled = true;
      observer?.disconnect();
      fonts?.removeEventListener('loadingdone', update);
    };
  }, [containerRef]);

  return ready;
}

function PlainTextMessage({ content, streaming }: { content: string; streaming: boolean }) {
  const ref = useRef<ZeroJitterHandle>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const previousContent = useRef('');
  const dark = useDarkTheme();
  const ready = usePlainTextReady(containerRef);
  const textColor = dark ? '#eeeeee' : '#3a3a3a';

  useEffect(() => {
    if (!ready) return undefined;
    let cancelled = false;
    let frame = 0;
    const apply = () => {
      if (cancelled) return;
      const handle = ref.current;
      if (!handle) return;
      if (!handle.fontReady) {
        frame = requestAnimationFrame(apply);
        return;
      }
      const previous = previousContent.current;
      if (content === previous) return;
      if (previous && content.startsWith(previous)) handle.appendText(content.slice(previous.length));
      else handle.setText(content);
      previousContent.current = content;
    };
    apply();
    return () => {
      cancelled = true;
      if (frame) cancelAnimationFrame(frame);
    };
  }, [content, ready]);

  useEffect(() => {
    if (!streaming) return undefined;
    let cancelled = false;
    let frame = 0;
    let previous: LayoutState = ref.current?.layout ?? { lines: [], totalHeight: 0, lineCount: 0 };
    const tick = () => {
      if (cancelled) return;
      const layout = ref.current?.layout;
      if (layout && layout !== previous) {
        const host = containerRef.current?.firstElementChild;
        if (host instanceof HTMLElement) {
          revealPlainText(host, plainTextRevealStrips(
            previous,
            layout,
            PLAIN_TEXT_LINE_HEIGHT,
          ));
        }
        previous = layout;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [streaming, textColor]);

  return (
    <div ref={containerRef} className="markdown-body plain-text-message">
      <ZeroJitter
        ref={ref}
        font={PLAIN_TEXT_FONT}
        lineHeight={PLAIN_TEXT_LINE_HEIGHT}
        color={textColor}
        whiteSpace="pre-wrap"
        cursor="off"
        autoScroll={false}
        selectable
        ariaLabel="AI 回复"
      />
    </div>
  );
}

interface MarkdownMessageProps {
  content: string;
  streaming?: boolean;
}

export const MarkdownMessage = memo(function MarkdownMessage({ content, streaming = false }: MarkdownMessageProps) {
  const modeRef = useRef<'markdown' | 'plain' | null>(null);
  if (modeRef.current === 'markdown') {
    return <MarkdownContent content={content} streaming={streaming} />;
  }
  const markdown = isMarkdownContent(content);
  if (modeRef.current === null) {
    modeRef.current = markdown ? 'markdown' : 'plain';
  } else if (modeRef.current === 'plain' && markdown) {
    // Markdown markers can arrive after the first plain-text delta. Switch
    // once and keep the renderer stable from then on.
    modeRef.current = 'markdown';
  }
  if (modeRef.current === 'plain') {
    return <PlainTextMessage content={content} streaming={streaming} />;
  }
  return <MarkdownContent content={content} streaming={streaming} />;
});

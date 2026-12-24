import type { PluginTool } from './tool-registry.js';
import { assertPublicHttpUrl, fetchBounded } from './network-policy.js';
import {
  DEFAULT_WEB_SEARCH_ENGINES,
  type WebSearchEngineId,
  type WebSearchEngineSelection,
} from './web-search-settings.js';

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

interface SearchTarget {
  url: string;
  queryParameter: string;
  userAgent?: string;
}

interface SearchEngineDefinition {
  id: WebSearchEngineId;
  targets: readonly SearchTarget[];
}

const SEARCH_RESULT_LIMIT = 8;
const AGGREGATE_RESULT_LIMIT = 12;
const DEFAULT_SEARCH_MAX_BYTES = 2_000_000;
const SEARCH_TIMEOUT_MS = 15_000;
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MOBILE_BROWSER_USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

const SEARCH_ENGINES: readonly SearchEngineDefinition[] = [
  {
    id: 'baidu',
    targets: [
      { url: 'https://www.baidu.com/s', queryParameter: 'wd', userAgent: BROWSER_USER_AGENT },
      { url: 'https://m.baidu.com/s', queryParameter: 'wd', userAgent: MOBILE_BROWSER_USER_AGENT },
    ],
  },
  {
    id: 'bing',
    targets: [
      { url: 'https://www.bing.com/search', queryParameter: 'q', userAgent: BROWSER_USER_AGENT },
      { url: 'https://cn.bing.com/search', queryParameter: 'q', userAgent: BROWSER_USER_AGENT },
    ],
  },
  { id: '360', targets: [{ url: 'https://www.so.com/s', queryParameter: 'q', userAgent: BROWSER_USER_AGENT }] },
  { id: 'google', targets: [{ url: 'https://www.google.com/search', queryParameter: 'q', userAgent: BROWSER_USER_AGENT }] },
  {
    id: 'yahoo',
    targets: [
      { url: 'https://search.yahoo.com/search', queryParameter: 'p', userAgent: BROWSER_USER_AGENT },
      { url: 'https://search.yahoo.co.jp/search', queryParameter: 'p', userAgent: BROWSER_USER_AGENT },
    ],
  },
  {
    id: 'duckduckgo',
    targets: [
      { url: 'https://html.duckduckgo.com/html/', queryParameter: 'q', userAgent: BROWSER_USER_AGENT },
      { url: 'https://lite.duckduckgo.com/lite/', queryParameter: 'q', userAgent: BROWSER_USER_AGENT },
    ],
  },
];

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  quot: '"',
  lt: '<',
  gt: '>',
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  middot: '·',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(/&#(\d+);/g, (match, decimal: string) => {
      const code = Number(decimal);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(/&([a-z][a-z0-9]+);/gi, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

function stripTags(value: string): string {
  return decodeEntities(value
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim());
}

function attributeValue(attributes: string, name: string): string | undefined {
  const pattern = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    'i',
  );
  const match = pattern.exec(attributes);
  return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? '') : undefined;
}

function hasClassToken(value: string | undefined, token: string): boolean {
  if (!value) return false;
  return value.split(/\s+/).some((entry) => entry === token || entry.startsWith(token + '_'));
}

function firstAnchor(value: string): RegExpExecArray | undefined {
  return /<a\b([^>]*)>([\s\S]*?)<\/a>/i.exec(value) ?? undefined;
}

function elementTextByClass(value: string, token: string): string {
  const className = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `<([a-z][a-z0-9]*)\\b[^>]*class=(?:"[^"]*(?<![A-Za-z0-9-])${className}(?![A-Za-z0-9-])[^"]*"|'[^']*(?<![A-Za-z0-9-])${className}(?![A-Za-z0-9-])[^']*')[^>]*>([\\s\\S]*?)<\\/\\1>`,
    'i',
  );
  return stripTags(pattern.exec(value)?.[2] ?? '');
}

function elementTextByClassFragment(value: string, fragment: string): string {
  const escaped = fragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `<([a-z][a-z0-9]*)\\b[^>]*class=(?:"[^"]*${escaped}[^"]*"|'[^']*${escaped}[^']*')[^>]*>([\\s\\S]*?)<\\/\\1>`,
    'i',
  );
  return stripTags(pattern.exec(value)?.[2] ?? '');
}

function paragraphText(value: string): string {
  return stripTags(/<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(value)?.[1] ?? '');
}

function openingElementsByClass(
  html: string,
  tagName: string,
  classToken: string,
): Array<{ index: number; end: number; openTag: string }> {
  const pattern = new RegExp(`<${tagName}\\b[^>]*>`, 'gi');
  const elements: Array<{ index: number; end: number; openTag: string }> = [];
  for (const match of html.matchAll(pattern)) {
    if (!hasClassToken(attributeValue(match[0], 'class'), classToken)) continue;
    const index = match.index ?? 0;
    elements.push({ index, end: index + match[0].length, openTag: match[0] });
  }
  return elements;
}

function parseHttpUrl(raw: string | undefined, base?: string): URL | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw.trim(), base);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function hostMatches(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith('.' + domain);
}

function dedupeKey(raw: string): string {
  try {
    const url = new URL(raw);
    url.protocol = 'https:';
    url.hash = '';
    if (url.hostname.startsWith('www.')) url.hostname = url.hostname.slice(4);
    return url.href.replace(/\/$/, '');
  } catch {
    return raw;
  }
}

function addResult(
  results: WebSearchResult[],
  seen: Set<string>,
  titleHtml: string,
  url: URL | undefined,
  snippetHtml: string,
): void {
  if (results.length >= SEARCH_RESULT_LIMIT || !url) return;
  const title = stripTags(titleHtml);
  if (!title) return;
  const key = dedupeKey(url.href);
  if (seen.has(key)) return;
  seen.add(key);
  results.push({ title, url: url.href, snippet: stripTags(snippetHtml) });
}

function unwrapBingUrl(raw: string | undefined): URL | undefined {
  const parsed = parseHttpUrl(raw, 'https://www.bing.com/');
  if (!parsed) return undefined;
  if (hostMatches(parsed.hostname, 'bing.com')) {
    if (!parsed.pathname.startsWith('/ck/a')) return undefined;
    const encoded = parsed.searchParams.get('u');
    if (!encoded) return undefined;
    const target = encoded.startsWith('a1')
      ? Buffer.from(encoded.slice(2), 'base64url').toString('utf8')
      : encoded;
    return parseHttpUrl(target);
  }
  return parsed;
}

function unwrapGoogleUrl(raw: string | undefined): URL | undefined {
  const parsed = parseHttpUrl(raw, 'https://www.google.com/');
  if (!parsed) return undefined;
  if (/(^|\.)google\.[a-z.]+$/i.test(parsed.hostname)) {
    for (const name of ['q', 'url', 'u']) {
      const target = parsed.searchParams.get(name);
      if (!target) continue;
      const unwrapped = parseHttpUrl(target);
      if (unwrapped) return unwrapped;
    }
    return undefined;
  }
  return parsed;
}

function unwrapYahooUrl(raw: string | undefined, base: string): URL | undefined {
  const parsed = parseHttpUrl(raw, base);
  if (!parsed) return undefined;
  let candidate = parsed.searchParams.get('RU') ?? parsed.searchParams.get('ru') ?? undefined;
  if (!candidate) candidate = /\/RU=([^/]+)/i.exec(parsed.pathname + parsed.search)?.[1];
  if (candidate) {
    let decoded = candidate;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const next = decodeURIComponent(decoded);
        if (next === decoded) break;
        decoded = next;
      } catch {
        break;
      }
    }
    const target = parseHttpUrl(decoded);
    if (target) return target;
  }
  if (hostMatches(parsed.hostname, 'search.yahoo.com')
    || hostMatches(parsed.hostname, 'search.yahoo.co.jp')) {
    return undefined;
  }
  return parsed;
}

function unwrapDuckDuckGoUrl(raw: string | undefined): URL | undefined {
  const parsed = parseHttpUrl(raw, 'https://duckduckgo.com/');
  if (!parsed) return undefined;
  if (hostMatches(parsed.hostname, 'duckduckgo.com')) {
    const encoded = parsed.searchParams.get('uddg');
    if (encoded) return parseHttpUrl(encoded);
    return undefined;
  }
  return parsed;
}

function extractJsonUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    for (const key of ['mu', 'url', 'targetUrl']) {
      if (typeof record[key] === 'string') return record[key];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function extractBaiduUrl(openTag: string, block: string, headingIndex: number): URL | undefined {
  const metadata = block.slice(0, headingIndex >= 0 ? headingIndex : Math.min(block.length, 2_000));
  const candidates = [
    attributeValue(openTag, 'mu'),
    attributeValue(metadata, 'mu'),
    extractJsonUrl(attributeValue(openTag, 'data-tools')),
    extractJsonUrl(attributeValue(metadata, 'data-tools')),
    extractJsonUrl(attributeValue(openTag, 'data-log')),
    extractJsonUrl(attributeValue(metadata, 'data-log')),
  ];
  for (const candidate of candidates) {
    const url = parseHttpUrl(candidate, 'https://www.baidu.com/');
    if (url) return url;
  }
  return undefined;
}

export function parseSearchResults(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  const pattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(pattern)) {
    if (results.length >= SEARCH_RESULT_LIMIT) break;
    if (!hasClassToken(attributeValue(match[1] ?? '', 'class'), 'result__a')) continue;
    const url = unwrapDuckDuckGoUrl(attributeValue(match[1] ?? '', 'href'));
    const end = (match.index ?? 0) + match[0].length;
    const nearby = html.slice(end, end + 5_000);
    const snippet = elementTextByClass(nearby, 'result__snippet');
    addResult(results, seen, match[2] ?? '', url, snippet);
  }
  return results;
}

function parseBaiduSearchResults(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  const starts = openingElementsByClass(html, 'div', 'c-container').filter(({ openTag }) => {
    const className = attributeValue(openTag, 'class');
    return hasClassToken(className, 'result') || hasClassToken(className, 'result-op');
  });
  for (let index = 0; index < starts.length && results.length < SEARCH_RESULT_LIMIT; index += 1) {
    const start = starts[index]!;
    const end = index + 1 < starts.length ? starts[index + 1]!.index : Math.min(html.length, start.index + 16_000);
    const block = html.slice(start.index, end);
    const headingMatch = /<h3\b[^>]*>([\s\S]*?)<\/h3>/i.exec(block);
    const anchor = headingMatch ? firstAnchor(headingMatch[1] ?? '') : firstAnchor(block);
    let url = extractBaiduUrl(start.openTag, block, headingMatch?.index ?? -1);
    if (!url) {
      const href = parseHttpUrl(anchor ? attributeValue(anchor[1] ?? '', 'href') : undefined, 'https://www.baidu.com/');
      if (href && !(href.hostname === 'www.baidu.com' && href.pathname.startsWith('/s'))) url = href;
    }
    const snippetHtml = elementTextByClass(block, 'c-abstract')
      || elementTextByClass(block, 'content-right')
      || paragraphText(block);
    addResult(results, seen, anchor?.[2] ?? '', url, snippetHtml);
  }
  return results;
}

function parseBaiduMobileSearchResults(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  const starts = openingElementsByClass(html, 'div', 'c-result');
  for (let index = 0; index < starts.length && results.length < SEARCH_RESULT_LIMIT; index += 1) {
    const start = starts[index]!;
    const end = index + 1 < starts.length ? starts[index + 1]!.index : Math.min(html.length, start.index + 32_000);
    const block = html.slice(start.index, end);
    const heading = /<h3\b[^>]*>([\s\S]*?)<\/h3>/i.exec(block);
    if (!heading) continue;
    let target: string | undefined;
    const log = attributeValue(start.openTag, 'data-log');
    if (log) {
      try {
        const parsed = JSON.parse(log) as { mu?: unknown };
        if (typeof parsed.mu === 'string') target = parsed.mu;
      } catch {
        // The regular anchor fallback below also handles malformed card metadata.
      }
    }
    const anchor = firstAnchor(block);
    const url = parseHttpUrl(target, 'https://m.baidu.com/')
      ?? parseHttpUrl(anchor ? attributeValue(anchor[1] ?? '', 'data-mdurl') : undefined, 'https://m.baidu.com/')
      ?? parseHttpUrl(anchor ? attributeValue(anchor[1] ?? '', 'href') : undefined, 'https://m.baidu.com/');
    const snippetHtml = elementTextByClassFragment(block, 'summary-text')
      || elementTextByClass(block, 'result_snippet')
      || elementTextByClass(block, 'c-abstract')
      || paragraphText(block);
    addResult(results, seen, heading[1] ?? '', url, snippetHtml);
  }
  return results;
}

function parseBingSearchResults(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  const starts = openingElementsByClass(html, 'li', 'b_algo');
  for (let index = 0; index < starts.length && results.length < SEARCH_RESULT_LIMIT; index += 1) {
    const start = starts[index]!;
    const end = index + 1 < starts.length ? starts[index + 1]!.index : Math.min(html.length, start.index + 16_000);
    const block = html.slice(start.index, end);
    const heading = /<h2\b[^>]*>([\s\S]*?)<\/h2>/i.exec(block);
    const anchor = heading ? firstAnchor(heading[1] ?? '') : firstAnchor(block);
    const url = unwrapBingUrl(anchor ? attributeValue(anchor[1] ?? '', 'href') : undefined);
    const afterHeading = heading ? block.slice((heading.index ?? 0) + heading[0].length) : block;
    const snippetHtml = elementTextByClass(afterHeading, 'b_lineclamp3') || paragraphText(afterHeading);
    addResult(results, seen, anchor?.[2] ?? '', url, snippetHtml);
  }
  return results;
}

function parse360SearchResults(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  const starts = openingElementsByClass(html, 'li', 'res-list');
  for (let index = 0; index < starts.length && results.length < SEARCH_RESULT_LIMIT; index += 1) {
    const start = starts[index]!;
    const end = index + 1 < starts.length ? starts[index + 1]!.index : Math.min(html.length, start.index + 12_000);
    const block = html.slice(start.index, end);
    const heading = /<h3\b[^>]*>([\s\S]*?)<\/h3>/i.exec(block);
    const anchor = heading ? firstAnchor(heading[1] ?? '') : firstAnchor(block);
    if (!anchor) continue;
    const rawUrl = attributeValue(anchor[1] ?? '', 'data-mdurl')
      ?? attributeValue(anchor[1] ?? '', 'href');
    const url = parseHttpUrl(rawUrl, 'https://www.so.com/');
    if (!url || hostMatches(url.hostname, 'so.com')) continue;
    const snippetHtml = elementTextByClass(block, 'res-desc') || paragraphText(block);
    addResult(results, seen, anchor[2] ?? '', url, snippetHtml);
  }
  return results;
}

function parseGoogleSearchResults(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  const anchors = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(anchors)) {
    if (results.length >= SEARCH_RESULT_LIMIT) break;
    const titleHtml = /<h3\b[^>]*>([\s\S]*?)<\/h3>/i.exec(match[2] ?? '')?.[1];
    if (!titleHtml) continue;
    const url = unwrapGoogleUrl(attributeValue(match[1] ?? '', 'href'));
    const end = (match.index ?? 0) + match[0].length;
    const nearby = html.slice(end, end + 2_500);
    const snippetHtml = elementTextByClass(nearby, 'VwiC3b')
      || elementTextByClass(nearby, 'yXK7lf')
      || elementTextByClass(nearby, 'lEBKkf')
      || elementTextByClass(nearby, 'IsZvec')
      || elementTextByClass(nearby, 'aCOpRe');
    addResult(results, seen, titleHtml, url, snippetHtml);
  }
  return results;
}

function parseYahooGlobalResults(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  const starts = openingElementsByClass(html, 'div', 'algo');
  for (let index = 0; index < starts.length && results.length < SEARCH_RESULT_LIMIT; index += 1) {
    const start = starts[index]!;
    const end = index + 1 < starts.length ? starts[index + 1]!.index : Math.min(html.length, start.index + 16_000);
    const block = html.slice(start.index, end);
    const heading = /<h3\b[^>]*>([\s\S]*?)<\/h3>/i.exec(block);
    const anchor = heading ? firstAnchor(heading[1] ?? '') : firstAnchor(block);
    const url = unwrapYahooUrl(anchor ? attributeValue(anchor[1] ?? '', 'href') : undefined, 'https://search.yahoo.com/');
    const afterHeading = heading ? block.slice((heading.index ?? 0) + heading[0].length) : block;
    const snippetHtml = elementTextByClass(afterHeading, 'compText') || paragraphText(afterHeading);
    addResult(results, seen, anchor?.[2] ?? '', url, snippetHtml);
  }
  return results;
}

function parseYahooJapanResults(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  const web = /<div\b[^>]*id="web"[^>]*>[\s\S]*?<ol\b[^>]*>([\s\S]*?)<\/ol>/i.exec(html)?.[1];
  if (!web) return results;
  for (const item of web.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
    if (results.length >= SEARCH_RESULT_LIMIT) break;
    const block = item[1] ?? '';
    const anchor = firstAnchor(block);
    const url = unwrapYahooUrl(anchor ? attributeValue(anchor[1] ?? '', 'href') : undefined, 'https://search.yahoo.co.jp/');
    const remaining = anchor ? block.slice((anchor.index ?? 0) + anchor[0].length) : block;
    const snippetHtml = /<div\b[^>]*>([\s\S]*?)<\/div>/i.exec(remaining)?.[1] ?? '';
    addResult(results, seen, anchor?.[2] ?? '', url, snippetHtml);
  }
  return results;
}

function parseYahooSearchResults(html: string): WebSearchResult[] {
  const global = parseYahooGlobalResults(html);
  return global.length > 0 ? global : parseYahooJapanResults(html);
}

export function parseSoSearchResults(html: string): WebSearchResult[] {
  return parse360SearchResults(html);
}

export function parseProviderSearchResults(provider: WebSearchEngineId, html: string): WebSearchResult[] {
  switch (provider) {
    case 'baidu': {
      const desktop = parseBaiduSearchResults(html);
      return desktop.length > 0 ? desktop : parseBaiduMobileSearchResults(html);
    }
    case 'bing': return parseBingSearchResults(html);
    case '360': return parse360SearchResults(html);
    case 'google': return parseGoogleSearchResults(html);
    case 'yahoo': return parseYahooSearchResults(html);
    case 'duckduckgo': return parseSearchResults(html);
  }
}

export function isSoEmptyResultPage(html: string): boolean {
  return /<p[^>]*class="[^"]*\btips\b[^"]*"[^>]*>[\s\S]{0,200}(?:未找到|没有找到|暂无)/i.test(html);
}

function isEmptyResultPage(provider: WebSearchEngineId, html: string): boolean {
  switch (provider) {
    case '360': return isSoEmptyResultPage(html);
    case 'baidu': return /(?:没有找到|抱歉).{0,80}(?:网页|结果)/i.test(stripTags(html.slice(0, 100_000)));
    case 'bing': return /There are no results|没有与此相关的结果|找不到与此相关的结果/i.test(html);
    case 'google': return /did not match any documents|找不到和您查询的.{0,80}相符/i.test(html);
    case 'yahoo': return /We did not find results|一致する情報は見つかりませんでした/i.test(html);
    case 'duckduckgo': return /No results found|No results\./i.test(html);
  }
}

export function mergeSearchResults(
  groups: readonly WebSearchResult[][],
  limit = AGGREGATE_RESULT_LIMIT,
): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  const longest = groups.reduce((maximum, group) => Math.max(maximum, group.length), 0);
  for (let index = 0; index < longest; index += 1) {
    for (const group of groups) {
      const result = group[index];
      if (!result) continue;
      const key = dedupeKey(result.url);
      if (seen.has(key)) continue;
      seen.add(key);
      results.push(result);
      if (results.length >= limit) return results;
    }
  }
  return results;
}

function queryTerms(query: string): string[] {
  const normalized = query.toLocaleLowerCase();
  const terms = new Set(normalized.match(/[a-z0-9]{2,}/g) ?? []);
  const cjkChunks = normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? [];
  for (const chunk of cjkChunks) {
    if (chunk.length <= 2) {
      terms.add(chunk);
      continue;
    }
    for (let index = 0; index < chunk.length - 1; index += 1) terms.add(chunk.slice(index, index + 2));
  }
  return [...terms];
}

export function rankSearchResults(results: readonly WebSearchResult[], query: string): WebSearchResult[] {
  const terms = queryTerms(query);
  if (terms.length === 0) return [...results];
  return results
    .map((result, index) => {
      const haystack = `${result.title} ${result.snippet}`.toLocaleLowerCase();
      return {
        result,
        index,
        score: terms.reduce((total, term) => total + (haystack.includes(term) ? 1 : 0), 0),
      };
    })
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map((entry) => entry.result);
}

export function unavailableSearchResult(query: string): {
  ok: true;
  query: string;
  results: WebSearchResult[];
  status: 'unavailable';
  message: string;
} {
  return {
    ok: true,
    query,
    results: [],
    status: 'unavailable',
    message: 'No enabled search engine returned usable results.',
  };
}

async function searchWithEngine(
  engine: SearchEngineDefinition,
  query: string,
  requestSignal: AbortSignal,
  parentSignal: AbortSignal,
): Promise<{ results: WebSearchResult[]; empty: boolean }> {
  for (const target of engine.targets) {
    try {
      const url = new URL(target.url);
      url.searchParams.set(target.queryParameter, query);
      const publicUrl = await assertPublicHttpUrl(url.toString(), false);
      const page = await fetchBounded(publicUrl, requestSignal, DEFAULT_SEARCH_MAX_BYTES, false, target.userAgent);
      const html = page.body.toString('utf8');
      const results = parseProviderSearchResults(engine.id, html);
      if (results.length > 0) return { results, empty: false };
      if (isEmptyResultPage(engine.id, html)) return { results: [], empty: true };
    } catch (error) {
      if (parentSignal.aborted) throw error;
    }
  }
  return { results: [], empty: false };
}

export function structureHtml(html: string, url: string): Record<string, unknown> {
  const title = stripTags(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '');
  const headings = [...html.matchAll(/<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/gi)].slice(0, 24).map((match) => ({
    level: Number(match[1]), text: stripTags(match[2] ?? ''),
  })).filter((heading) => heading.text);
  const links = [...html.matchAll(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)].slice(0, 32).map((match) => ({
    href: decodeEntities(match[1] ?? ''), text: stripTags(match[2] ?? ''),
  })).filter((link) => link.href && link.text);
  const text = stripTags(html).slice(0, 20_000);
  return { url, title, headings, links, text };
}

export function createSearchTool(
  endpoint?: string,
  getEnabledEngines?: () => WebSearchEngineSelection,
): PluginTool {
  return {
    risk: 'policy',
    descriptor: {
      name: 'web.search',
      description: 'Search enabled public search engines from this host and return structured titles, URLs, and snippets.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', minLength: 1, maxLength: 500 } },
        required: ['query'],
        additionalProperties: false,
      },
    },
    validate(args) {
      return typeof args.query === 'string' && args.query.trim().length > 0 && args.query.length <= 500
        && Object.keys(args).every((key) => key === 'query');
    },
    async execute(args, context) {
      const query = String(args.query).trim();
      if (endpoint) {
        const target = new URL(endpoint);
        target.searchParams.set('q', query);
        const url = await assertPublicHttpUrl(target.toString(), true);
        const page = await fetchBounded(url, context.signal, 512_000, true);
        return { ok: true, query, results: parseSearchResults(page.body.toString('utf8')) };
      }
      const selection = getEnabledEngines?.() ?? DEFAULT_WEB_SEARCH_ENGINES;
      const engines = SEARCH_ENGINES.filter((engine) => selection[engine.id]);
      if (engines.length === 0) throw new Error('web_search_disabled');
      const requestSignal = AbortSignal.any([context.signal, AbortSignal.timeout(SEARCH_TIMEOUT_MS)]);
      const outcomes = await Promise.all(engines.map((engine) => searchWithEngine(
        engine,
        query,
        requestSignal,
        context.signal,
      )));
      const results = rankSearchResults(mergeSearchResults(outcomes.map((outcome) => outcome.results)), query);
      if (results.length > 0) return { ok: true, query, results };
      if (outcomes.some((outcome) => outcome.empty)) return { ok: true, query, results: [] };
      return unavailableSearchResult(query);
    },
  };
}

export function createFetchTool(allowPrivateNetwork: boolean): PluginTool {
  return {
    risk: 'policy',
    descriptor: {
      name: 'web.fetch',
      description: 'Fetch one HTTP or HTTPS page and return a structured title, headings, links, and text extract.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', minLength: 1, maxLength: 2_048 } },
        required: ['url'],
        additionalProperties: false,
      },
    },
    validate(args) {
      return typeof args.url === 'string' && args.url.length > 0 && args.url.length <= 2_048
        && Object.keys(args).every((key) => key === 'url');
    },
    async execute(args, context) {
      try {
        const url = await assertPublicHttpUrl(String(args.url), allowPrivateNetwork);
        const page = await fetchBounded(url, context.signal, 512_000, allowPrivateNetwork);
        const media = page.contentType.split(';')[0]?.trim() ?? '';
        if (media.startsWith('image/') || media.startsWith('audio/') || media.startsWith('video/')) {
          return {
            ok: true,
            url: page.finalUrl,
            parts: [
              { type: 'text', text: media + ' ' + page.body.byteLength + ' bytes' },
              { type: media.startsWith('image/') ? 'image' : media.startsWith('audio/') ? 'audio' : 'video',
                source: { type: 'inline', mediaType: media, data: page.body.toString('base64') } },
            ],
          };
        }
        return { ok: true, ...structureHtml(page.body.toString('utf8'), page.finalUrl) };
      } catch (error) {
        if (context.signal.aborted) throw error;
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'web_fetch_failed',
        };
      }
    },
  };
}

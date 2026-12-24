import { createServer } from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFetchTool, createSearchTool } from '../src/modules/plugins/web-tools.js';
import type { WebSearchEngineId } from '../src/modules/plugins/web-search-settings.js';
import { connectMcpServer } from '../src/modules/plugins/mcp-client.js';
import { fileURLToPath } from 'node:url';
import { loadSkills, createSkillTools, skillCatalogText } from '../src/modules/plugins/skill-tools.js';
import {
  isSoEmptyResultPage,
  mergeSearchResults,
  parseProviderSearchResults,
  parseSearchResults,
  parseSoSearchResults,
  rankSearchResults,
  structureHtml,
  unavailableSearchResult,
} from '../src/modules/plugins/web-tools.js';
import { contentPartsFromStored, sniffMediaType } from '../src/modules/plugins/tool-result-content.js';
import { isToolPermitted } from '../src/modules/model/permitted-tools.js';
import { storedMessageContent } from '@qorkbot/gateway-contracts';
import { encodeAnthropicMessagesRequest } from '../src/modules/model/anthropic-codec.js';

describe('plugin tools', () => {
  it('structures search hits and page text', () => {
    const results = parseSearchResults('<a class="result__a" href="https://example.com/a">Example</a><a class="result__snippet" href="https://example.com/a">A short summary</a>');
    expect(results).toEqual([{ title: 'Example', url: 'https://example.com/a', snippet: 'A short summary' }]);
    expect(structureHtml('<html><title>Doc</title><h1>Head</h1><a href="https://example.com">Go</a><p>Body</p></html>', 'https://example.com'))
      .toMatchObject({ title: 'Doc', text: expect.stringContaining('Body') });
  });

  it('parses all default search engine result formats', () => {
    const cases: Array<{ provider: WebSearchEngineId; html: string; expected: { title: string; url: string; snippet: string } }> = [
      {
        provider: 'baidu',
        html: '<div class="result c-container" mu="https://example.com/baidu"><h3><a href="http://www.baidu.com/link?url=abc">百度结果</a></h3><div class="c-abstract"><span>百度摘要</span></div></div>',
        expected: { title: '百度结果', url: 'https://example.com/baidu', snippet: '百度摘要' },
      },
      {
        provider: 'bing',
        html: '<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?p=x&amp;u=a1aHR0cHM6Ly9vcGVuYWkuY29tLw&amp;ntb=1">OpenAI | Research &amp; Deployment</a></h2><p class="b_lineclamp3">AI research &amp; deployment.</p></li>',
        expected: { title: 'OpenAI | Research & Deployment', url: 'https://openai.com/', snippet: 'AI research & deployment.' },
      },
      {
        provider: '360',
        html: '<li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=abc" data-mdurl="https://example.com/so">360 Result</a></h3><p class="res-desc">360 snippet</p></li>',
        expected: { title: '360 Result', url: 'https://example.com/so', snippet: '360 snippet' },
      },
      {
        provider: 'google',
        html: '<a href="/url?q=https%3A%2F%2Fexample.com%2Fgoogle&amp;sa=U"><h3>Google Result</h3></a><div class="VwiC3b">Google snippet</div>',
        expected: { title: 'Google Result', url: 'https://example.com/google', snippet: 'Google snippet' },
      },
      {
        provider: 'yahoo',
        html: '<div class="algo algo-sr"><h3><a href="https://r.search.yahoo.com/_ylt=x/RU=https%3a%2f%2fexample.com%2Fyahoo/RK=1">Yahoo Result</a></h3><div class="compText">Yahoo snippet</div></div>',
        expected: { title: 'Yahoo Result', url: 'https://example.com/yahoo', snippet: 'Yahoo snippet' },
      },
      {
        provider: 'duckduckgo',
        html: '<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fduck&amp;rut=x">DuckDuckGo Result</a><a class="result__snippet" href="https://example.com/duck">DuckDuckGo snippet</a>',
        expected: { title: 'DuckDuckGo Result', url: 'https://example.com/duck', snippet: 'DuckDuckGo snippet' },
      },
    ];
    for (const item of cases) {
      expect(parseProviderSearchResults(item.provider, item.html)).toEqual([item.expected]);
    }
  });

  it('parses legacy and 360 result pages, detects empty results, and merges engines', () => {
    const html = [
      '<ul class="result">',
      '<li class="res-list" data-result-type="normal" data-result-pos="1"><h3 class="res-title ">',
      '<a href="https://www.so.com/link?m=abc" data-mdurl="https://openai.com/" target="_blank"><em>OpenAI</em> | Research &amp; Deployment</a></h3>',
      '<p class="res-desc"><span data-result-summary>AI research &amp; deployment.</span></p></li>',
      '<li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=internal">Internal</a></h3></li>',
      '</ul>',
    ].join('');
    expect(parseSoSearchResults(html)).toEqual([
      { title: 'OpenAI | Research & Deployment', url: 'https://openai.com/', snippet: 'AI research & deployment.' },
    ]);
    expect(parseSearchResults('<a class="result__a" href="https://example.com/a">Example</a><a class="result__snippet" href="https://example.com/a">A short summary</a>'))
      .toEqual([{ title: 'Example', url: 'https://example.com/a', snippet: 'A short summary' }]);
    expect(parseSoSearchResults('<ul class="result"></ul>')).toEqual([]);
    expect(isSoEmptyResultPage('<p class="tips">抱歉，未找到相关搜索结果。</p>')).toBe(true);
    expect(isSoEmptyResultPage(html)).toBe(false);
    expect(mergeSearchResults([
      [
        { title: 'A', url: 'https://example.com/a', snippet: '' },
        { title: 'B', url: 'https://example.com/b', snippet: '' },
      ],
      [
        { title: 'Duplicate A', url: 'https://www.example.com/a/', snippet: '' },
        { title: 'C', url: 'https://example.com/c', snippet: '' },
      ],
    ]).map((result) => result.title)).toEqual(['A', 'B', 'C']);
  });

  it('falls back to the Baidu mobile result page structure', () => {
    const html = [
      '<div class="c-result result" data-log=\'{"mu":"https://example.com/mobile"}\'>',
      '<h3 class="cosc-title"><span>移动搜索结果</span></h3>',
      '<span class="summary-text_abc">移动结果摘要</span>',
      '</div>',
    ].join('');
    expect(parseProviderSearchResults('baidu', html)).toEqual([
      { title: '移动搜索结果', url: 'https://example.com/mobile', snippet: '移动结果摘要' },
    ]);
  });

  it('returns a structured unavailable result instead of a protocol failure', () => {
    expect(unavailableSearchResult('qorkbot')).toEqual({
      ok: true,
      query: 'qorkbot',
      results: [],
      status: 'unavailable',
      message: 'No enabled search engine returned usable results.',
    });
  });

  it('ranks results that match the query ahead of unrelated engine results', () => {
    expect(rankSearchResults([
      { title: '今日は令和何年？', url: 'https://example.com/japanese', snippet: '' },
      { title: '今天的科技新闻', url: 'https://example.com/relevant', snippet: '科技与新闻动态' },
    ], '今天的科技新闻').map((result) => result.url)).toEqual([
      'https://example.com/relevant',
      'https://example.com/japanese',
    ]);
  });

  it('returns web.fetch failures as tool results instead of throwing', async () => {
    const result = await createFetchTool(false).execute(
      { url: 'file:///etc/passwd' },
      { botId: 'b', runId: 'r', workspacePath: tmpdir(), signal: AbortSignal.timeout(1_000) },
    );
    expect(result).toEqual({ ok: false, error: 'url_protocol_rejected' });
  });

  it('rejects a default search when every engine is disabled', async () => {
    const tool = createSearchTool(undefined, () => ({
      baidu: false,
      bing: false,
      '360': false,
      google: false,
      yahoo: false,
      duckduckgo: false,
    }));
    await expect(tool.execute({ query: 'qorkbot' }, {
      botId: 'b', runId: 'r', workspacePath: tmpdir(), signal: AbortSignal.timeout(5_000),
    })).rejects.toThrow('web_search_disabled');
  });

  it('loads a skill document', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qorkbot-plugin-'));
    await writeFile(join(root, 'SKILL.md'), '---\nname: demo\ndescription: Demo skill\n---\nUse the demo skill.\n');
    const skills = await loadSkills([root]);
    expect(skills[0]?.name).toBe('demo');
    expect(skillCatalogText(skills)).toContain('demo: Demo skill');
    const read = createSkillTools(skills).find((tool) => tool.descriptor.name === 'skill.read')!;
    await expect(read.execute({ name: 'demo' }, { botId: 'b', runId: 'r', workspacePath: root, signal: AbortSignal.timeout(1_000) }))
      .resolves.toMatchObject({ ok: true, name: 'demo' });

  });

  it('fetches image, audio, and video responses as media parts', async () => {
    const server = createServer((request, response) => {
      const kind = request.url === '/clip.mp4' ? 'video/mp4' : request.url === '/tone.wav' ? 'audio/wav' : 'image/png';
      response.writeHead(200, { 'content-type': kind });
      response.end(Buffer.from([1, 2, 3, 4]));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('listen_failed');
    const tool = createFetchTool(true);
    const context = { botId: 'b', runId: 'r', workspacePath: tmpdir(), signal: AbortSignal.timeout(5_000) };
    try {
      for (const [path, type] of [['/dot.png', 'image'], ['/tone.wav', 'audio'], ['/clip.mp4', 'video']] as const) {
        const result = await tool.execute({ url: 'http://127.0.0.1:' + address.port + path }, context) as { parts: Array<{ type: string }> };
        expect(result.parts.some((part) => part.type === type)).toBe(true);
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('follows a local redirect into a structured extract', async () => {
    const server = createServer((request, response) => {
      if (request.url === '/from') {
        response.writeHead(302, { location: '/to' });
        response.end();
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html><title>Redirected</title><p>After the hop.</p></html>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('listen_failed');
    try {
      const result = await createFetchTool(true).execute({ url: 'http://127.0.0.1:' + address.port + '/from' }, {
        botId: 'b', runId: 'r', workspacePath: tmpdir(), signal: AbortSignal.timeout(5_000),
      });
      expect(result).toMatchObject({ ok: true, title: 'Redirected', text: expect.stringContaining('After the hop.') });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('fetches a local page into a structured extract', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html><title>Local</title><h1>Hello</h1><p>From the host network.</p></html>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('listen_failed');
    try {
      const result = await createFetchTool(true).execute({ url: 'http://127.0.0.1:' + address.port + '/page' }, {
        botId: 'b', runId: 'r', workspacePath: tmpdir(), signal: AbortSignal.timeout(5_000),
      });
      expect(result).toMatchObject({ ok: true, title: 'Local', text: expect.stringContaining('From the host network.') });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('searches a configured local endpoint and calls an MCP tool', async () => {
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<a class="result__a" href="https://example.com/hit">Hit for ' + new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('q') + '</a>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('listen_failed');
    try {
      const result = await createSearchTool('http://127.0.0.1:' + address.port + '/search').execute({ query: 'qorkbot' }, {
        botId: 'b', runId: 'r', workspacePath: tmpdir(), signal: AbortSignal.timeout(5_000),
      });
      expect(result).toMatchObject({ ok: true, results: [{ title: 'Hit for qorkbot', url: 'https://example.com/hit' }] });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }

    const connected = await connectMcpServer({
      name: 'echo',
      command: process.execPath,
      args: [fileURLToPath(new URL('./fixtures/mcp-echo-server.mjs', import.meta.url))],
    }, AbortSignal.timeout(5_000));
    try {
      const tool = connected.tools.find((item) => item.descriptor.name === 'mcp.echo.echo');
      expect(tool).toBeDefined();
      await expect(tool!.execute({ text: 'ping' }, {
        botId: 'b', runId: 'r', workspacePath: tmpdir(), signal: AbortSignal.timeout(5_000),
      })).resolves.toMatchObject({ ok: true, parts: [{ type: 'text', text: 'ping' }] });
      await expect(tool!.execute({ text: 'image' }, {
        botId: 'b', runId: 'r', workspacePath: tmpdir(), signal: AbortSignal.timeout(5_000),
      })).resolves.toMatchObject({ ok: true, parts: [{ type: 'image', source: { type: 'inline', mediaType: 'image/png', data: 'aaaa' } }] });
    } finally {
      connected.close();
    }
  });

  it('skips blank frame padding from an MCP server without exhausting the stack', async () => {
    const connected = await connectMcpServer({
      name: 'noisy',
      command: process.execPath,
      args: [fileURLToPath(new URL('./fixtures/mcp-noisy-server.mjs', import.meta.url))],
    }, AbortSignal.timeout(10_000));
    try {
      const tool = connected.tools.find((item) => item.descriptor.name === 'mcp.noisy.echo');
      expect(tool).toBeDefined();
      await expect(tool!.execute({ text: 'padded' }, {
        botId: 'b', runId: 'r', workspacePath: tmpdir(), signal: AbortSignal.timeout(5_000),
      })).resolves.toMatchObject({ ok: true, parts: [{ type: 'text', text: 'padded' }] });
    } finally {
      connected.close();
    }
  });

  it('permits plugin tools from an explicit name or plugins: true', () => {
    expect(isToolPermitted({ plugins: true }, 'web.search')).toBe(true);
    expect(isToolPermitted({ 'web.fetch': true }, 'web.fetch')).toBe(true);
    expect(isToolPermitted({ plugins: true }, 'bash')).toBe(false);
    expect(isToolPermitted({ plugins: true }, 'memory.global.write')).toBe(false);
    expect(isToolPermitted({ read: true }, 'web.search')).toBe(false);
  });

  it('stores multimodal user parts as a structured envelope', () => {
    const stored = storedMessageContent({
      parts: [
        { type: 'text', text: 'look' },
        { type: 'image', source: { type: 'inline', mediaType: 'image/png', data: 'AAAA' } },
      ],
    });
    expect(contentPartsFromStored(stored)?.some((part) => part.type === 'image')).toBe(true);
  });

  it('encodes image tool results for Anthropic', () => {
    const body = encodeAnthropicMessagesRequest({
      protocolVersion: '1', requestId: 'r', invocationId: 'i', model: 'm',
      messages: [{
        id: 't', role: 'tool',
        content: [{ type: 'tool_result', result: { callId: 'c', isError: false, content: [
          { type: 'text', text: 'image' },
          { type: 'image', source: { type: 'inline', mediaType: 'image/png', data: 'aaaa' } },
        ] } }],
      }],
    });
    expect(JSON.stringify(body)).toContain('"type":"image"');
  });
});

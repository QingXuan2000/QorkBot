import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, Code2, Copy, Play, Minus, Plus } from 'lucide-react';
import { Modal } from './Modal';
import { ZoomPanStage } from './ZoomPanStage';

// Mermaid configuration is global. Serialize renders across diagrams and themes.
let renderQueue: Promise<unknown> = Promise.resolve();
let nextDiagramId = 0;

// Keep completed diagrams across conversation unmounts. Data URLs remain valid
// after the original component is gone and can be decoded by the browser once.
type CachedDiagram = { url: string; width: number; height: number };
const diagramCache = new Map<string, CachedDiagram>();
const diagramKey = (source: string, dark: boolean) => JSON.stringify([source, dark]);

// Mermaid is not a language bundled with highlight.js. Color its common
// syntax locally while keeping the original source as plain text for copying.
function highlightMermaid(source: string): ReactNode[] {
  const tokens = /%%[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:<[-.=]+>|[-.=]+(?:>|[ox])|<[-.=]+)|\b(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|mindmap|timeline|subgraph|end|direction|participant|actor|activate|deactivate|loop|alt|else|opt|par|and|rect|note|Note|over|left|right|of|classDef|class|style|linkStyle|click|title|section|TB|TD|BT|LR|RL)\b|\b\d+(?:\.\d+)?\b/g;
  const result: ReactNode[] = [];
  let end = 0;
  for (const match of source.matchAll(tokens)) {
    const start = match.index;
    if (start > end) result.push(source.slice(end, start));
    const value = match[0];
    const kind = value.startsWith('%%') ? 'comment' : /^["']/.test(value) ? 'string'
      : /^\d/.test(value) ? 'number' : /^[<.=\-]/.test(value) ? 'operator' : 'keyword';
    result.push(<span key={start} className={`hljs-${kind}`}>{value}</span>);
    end = start + value.length;
  }
  if (end < source.length) result.push(source.slice(end));
  return result;
}

function cachedDiagram(key: string): CachedDiagram | undefined {
  const entry = diagramCache.get(key);
  if (entry) { diagramCache.delete(key); diagramCache.set(key, entry); }
  return entry;
}

function cacheDiagram(key: string, entry: CachedDiagram) {
  if (entry.url.length > 1_000_000) return;
  diagramCache.delete(key);
  diagramCache.set(key, entry);
  while (diagramCache.size > 32) {
    const oldest = diagramCache.keys().next().value;
    if (oldest === undefined) break;
    diagramCache.delete(oldest);
  }
}

function renderDiagram(source: string, dark: boolean, streaming: boolean): Promise<string> {
  const task = renderQueue.then(async () => {
    if (source.length > 50_000 || /^\s*---(?:\s|$)/.test(source) || /%%\s*\{/.test(source)) {
      throw new Error('Unsupported diagram configuration');
    }
    const { default: mermaid } = await import('mermaid');
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      maxTextSize: 50_000,
      maxEdges: 500,
      theme: 'base',
      themeVariables: {
        darkMode: dark,
        fontFamily: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
        fontSize: '16px',
        background: dark ? '#202020' : '#ffffff',
        primaryColor: dark ? '#263c4b' : '#eaf3fa',
        primaryTextColor: dark ? '#f1f5f9' : '#203444',
        primaryBorderColor: dark ? '#496579' : '#b6cede',
        lineColor: dark ? '#a9b5bf' : '#718392',
        secondaryColor: dark ? '#28433b' : '#e9f5ef',
        tertiaryColor: dark ? '#393447' : '#f1eef9',
        clusterBkg: dark ? '#292929' : '#f7f8fa',
        clusterBorder: dark ? '#464646' : '#dce2e8',
      },
    });
    // A partial line or an open subgraph may not parse yet. Try the most
    // recent complete lines and keep the previous picture if none are valid.
    let candidate = source;
    if (streaming) {
      const lines = source.split('\n');
      let valid = false;
      for (let attempt = 0; candidate && attempt < 12; attempt++) {
        if (await mermaid.parse(candidate, { suppressErrors: true })) { valid = true; break; }
        lines.pop();
        candidate = lines.join('\n');
      }
      if (!valid) throw new Error('Diagram is still streaming');
    }
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none';
    document.body.append(host);
    try {
      const { svg } = await mermaid.render('qork-mermaid-' + ++nextDiagramId, candidate, host);
      const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
      const style = doc.createElementNS('http://www.w3.org/2000/svg', 'style');
      style.textContent = '.node rect { rx: 12px; ry: 12px; } .flowchart-link { stroke-width: 1.6px; }';
      doc.documentElement.append(style);
      return new XMLSerializer().serializeToString(doc);
    } finally {
      host.remove();
    }
  });
  renderQueue = task.catch(() => undefined);
  return task;
}

export function MermaidDiagram({ source, streaming = false }: { source: string; streaming?: boolean }) {
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme === 'dark');
  const initial = !streaming ? cachedDiagram(diagramKey(source, dark)) : undefined;
  const [url, setUrl] = useState<string | undefined>(() => initial?.url);
  const [naturalWidth, setNaturalWidth] = useState(() => initial?.width ?? 800);
  const [naturalHeight, setNaturalHeight] = useState(() => initial?.height ?? 450);
  const [failed, setFailed] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const highlightedSource = useMemo(() => highlightMermaid(source), [source]);
  const [expanded, setExpanded] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [revision, setRevision] = useState(0);
  const busy = useRef(false);
  const alive = useRef(true);
  const lastAttempt = useRef('');
  const lastStarted = useRef(0);
  const renderedKey = useRef('');
  const currentDark = useRef(dark);
  currentDark.current = dark;

  useEffect(() => {
    alive.current = true;
    const observer = new MutationObserver(() => setDark(document.documentElement.dataset.theme === 'dark'));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => { alive.current = false; observer.disconnect(); };
  }, []);

  useEffect(() => {
    if (url?.startsWith('blob:')) return () => URL.revokeObjectURL(url);
    return undefined;
  }, [url]);

  useEffect(() => {
    const key = JSON.stringify([source, dark, streaming]);
    if (busy.current || lastAttempt.current === key) return;
    if (renderedKey.current === diagramKey(source, dark) && url) return;
    const cached = !streaming ? cachedDiagram(diagramKey(source, dark)) : undefined;
    if (cached) {
      lastAttempt.current = key;
      renderedKey.current = diagramKey(source, dark);
      setUrl(cached.url);
      setNaturalWidth(cached.width);
      setNaturalHeight(cached.height);
      setFailed(false);
      return;
    }
    // Throttle from the last start, rather than waiting for the stream to stop.
    const timer = window.setTimeout(() => {
      if (busy.current) return;
      busy.current = true;
      lastAttempt.current = key;
      lastStarted.current = Date.now();
      void renderDiagram(source, dark, streaming).then(async svg => {
        if (!alive.current || currentDark.current !== dark) return;
        const nextUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
        // Decode before swapping so streaming updates never flash an empty canvas.
        try {
          const image = new Image();
          image.src = nextUrl;
          await image.decode();
        } catch (error) {
          URL.revokeObjectURL(nextUrl);
          throw error;
        }
        if (!alive.current || currentDark.current !== dark) {
          URL.revokeObjectURL(nextUrl);
          return;
        }
        const svgRoot = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
        const viewBox = svgRoot.getAttribute('viewBox')?.trim().split(/[\s,]+/);
        const viewBoxWidth = Number(viewBox?.[2]);
        const viewBoxHeight = Number(viewBox?.[3]);
        const width = Number.isFinite(viewBoxWidth) && viewBoxWidth > 0 ? viewBoxWidth : 800;
        const height = Number.isFinite(viewBoxHeight) && viewBoxHeight > 0 ? viewBoxHeight : 450;
        renderedKey.current = diagramKey(source, dark);
        if (!streaming) {
          // A cached data URL survives unmounts; revoke the temporary blob.
          const persistentUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
          cacheDiagram(diagramKey(source, dark), { url: persistentUrl, width, height });
          URL.revokeObjectURL(nextUrl);
          setNaturalWidth(width);
          setNaturalHeight(height);
          setFailed(false);
          setUrl(persistentUrl);
          return;
        }
        setNaturalWidth(width);
        setNaturalHeight(height);
        setFailed(false);
        setUrl(nextUrl);
      }).catch(() => {
        if (alive.current && !streaming) setFailed(true);
      }).finally(() => {
        busy.current = false;
        if (alive.current) setRevision(value => value + 1);
      });
    }, streaming ? Math.max(0, 300 - (Date.now() - lastStarted.current)) : 0);
    return () => window.clearTimeout(timer);
  }, [source, dark, streaming, revision, url]);

  return (
    <div className={`mermaid-diagram${showSource || failed ? ' code-block mermaid-code-view' : ''}`}>
      <div className="mermaid-header">
        <span className="mermaid-title">Mermaid</span>
        <div className="mermaid-actions">
          {(showSource || failed) && <button type="button" className="code-copy" aria-label="复制代码" title="复制代码"
            onClick={() => { void navigator.clipboard.writeText(source).then(() => {
              setCopied(true); window.setTimeout(() => setCopied(false), 1600);
            }).catch(() => undefined); }}>{copied ? <Check size={14} /> : <Copy size={14} />}</button>}
          <button type="button" className="mermaid-mode" aria-pressed={showSource}
            aria-label="查看源码" title="查看源码" onClick={() => setShowSource(true)}><Code2 size={18} /></button>
          <button type="button" className="mermaid-mode" aria-pressed={!showSource}
            aria-label="查看图表" title="查看图表" onClick={() => setShowSource(false)}><Play size={16} fill="currentColor" /></button>
        </div>
      </div>
      {showSource || failed ? (
        <div className="mermaid-source">
          {failed && <p role="status">图表无法渲染，以下为 Mermaid 源码。</p>}
          <pre><code>{highlightedSource}</code></pre>
        </div>
      ) : url ? (
        <div className="mermaid-canvas">
          <button type="button" className="mermaid-preview" aria-label="放大图表" title="点击放大"
            onClick={() => { setZoom(1); setExpanded(true); }}>
            <img
              className={streaming ? 'ai-text-reveal' : undefined}
              src={url}
              alt="Mermaid 图表"
              style={{ width: Math.round(naturalWidth * 0.9), aspectRatio: `${naturalWidth} / ${naturalHeight}` }}
            />
          </button>
        </div>
      ) : <div className="mermaid-loading" aria-busy="true" />}
      <Modal open={expanded} title="图表" size="xl" className="mermaid-modal" onClose={() => setExpanded(false)}>
        <div className="mermaid-zoom-controls">
          <button className="mermaid-toggle" type="button" aria-label="缩小" title="缩小"
            disabled={zoom <= 0.5} onClick={() => setZoom(value => Math.max(0.5, value - 0.25))}><Minus size={16} /></button>
          <span>{Math.round(zoom * 100)}%</span>
          <button className="mermaid-toggle" type="button" aria-label="放大" title="放大"
            disabled={zoom >= 3} onClick={() => setZoom(value => Math.min(3, value + 0.25))}><Plus size={16} /></button>
        </div>
        <div className="mermaid-zoom-canvas">
          {url && expanded && <ZoomPanStage src={url} alt="Mermaid 图表" width={naturalWidth} zoom={zoom}
            onZoom={setZoom} minZoom={0.5} maxZoom={3} />}
        </div>
      </Modal>
    </div>
  );
}

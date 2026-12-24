// Run after pnpm build:web. Requires Edge/Chromium and Node 22+.
// Set G2_BROWSER to the browser executable when it is not in a standard location.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve('apps/web/dist');
assert(existsSync(join(root, 'index.html')), 'Build the WebUI first');
const browser = [
  process.env.G2_BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/microsoft-edge',
].find(path => path && existsSync(path));
assert(browser, 'Set G2_BROWSER to an Edge or Chromium executable');
const css = readFileSync('apps/web/src/styles/g2-corners.css', 'utf8')
  .replaceAll('@supports not (corner-shape: squircle)', '@media all')
  + '\n* { corner-shape: round !important; }';
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.png': 'image/png' };
const server = createServer((req, res) => {
  let path;
  try { path = resolve(root, '.' + decodeURIComponent(new URL(req.url, 'http://localhost').pathname)); }
  catch { res.writeHead(400).end(); return; }
  if (path !== root && !path.startsWith(root + sep)) { res.writeHead(403).end(); return; }
  if (!existsSync(path) || !statSync(path).isFile()) path = join(root, 'index.html');
  res.setHeader('Content-Type', mime[extname(path)] || 'application/octet-stream');
  res.end(readFileSync(path));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const profile = mkdtempSync(join(tmpdir(), 'qork-g2-check-'));
const child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run',
  '--remote-debugging-port=0', '--user-data-dir=' + profile, '--window-size=1200,900', 'about:blank'],
  { windowsHide: true, stdio: 'ignore' });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
try {
  const portFile = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !existsSync(portFile); i++) await delay(100);
  assert(existsSync(portFile), 'Browser did not expose DevTools');
  const port = readFileSync(portFile, 'utf8').split('\n')[0].trim();
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    const task = pending.get(message.id);
    if (!task) return;
    pending.delete(message.id);
    message.error ? task.reject(Error(message.error.message)) : task.resolve(message.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const n = ++id;
    pending.set(n, { resolve, reject });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.text);
    return result.result.value;
  };
  const until = async expression => {
    for (let i = 0; i < 100; i++) {
      try { const value = await evaluate(expression); if (value) return value; } catch { /* navigation */ }
      await delay(100);
    }
    console.error(await evaluate(`(() => ({ buttons: [...document.querySelectorAll('button')].map(b => b.getAttribute('aria-label')).filter(Boolean).slice(0,20),
    inspector: document.querySelector('.inspector')?.outerHTML.slice(0,400),
    supports: CSS.supports('corner-shape','squircle') }))()`));
    throw Error('Timed out: ' + expression);
  };
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `{
    const supports = CSS.supports.bind(CSS);
    CSS.supports = (a, b) => a === 'corner-shape' ? false : supports(a, b);
  }` });
  await send('Page.navigate', { url: process.env.G2_TEST_URL || `http://127.0.0.1:${server.address().port}/` });
  await until("!!document.querySelector('.app-shell')");
  const radii = await evaluate(`(() => {
    const s = getComputedStyle(document.documentElement);
    return [s.getPropertyValue('--radius-md').trim(), s.getPropertyValue('--radius-2xl').trim()];
  })()`);
  assert.deepEqual(radii, ['22px', '44px']);
  const scrollButton = await evaluate(`(() => {
    const el = document.createElement('button');
    el.className = 'scroll-to-bottom'; el.id = 'g2-scroll-test';
    el.style.cssText = 'position:fixed;left:30px;top:30px;bottom:auto;transform:none;z-index:9999';
    document.body.append(el);
    const s = getComputedStyle(el), r = el.getBoundingClientRect();
    return { shape: s.getPropertyValue('corner-shape'), radius: s.borderTopLeftRadius,
      x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (scrollButton.shape) assert.match(scrollButton.shape, /squircle|superellipse\(2\)/);
  assert.equal(scrollButton.radius, '16px');
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: scrollButton.x, y: scrollButton.y });
  await delay(400);
  assert.equal(await evaluate("getComputedStyle(document.querySelector('#g2-scroll-test')).borderTopColor"), 'rgba(0, 0, 0, 0)');
  await evaluate("document.querySelector('#g2-scroll-test')?.remove()");
  const picker = await evaluate(`(() => {
    const el = document.createElement('select');
    el.innerHTML = '<option>One</option><option>Two</option>';
    el.style.cssText = 'position:fixed;top:20px;left:20px;z-index:9999';
    document.body.append(el);
    const appearance = getComputedStyle(el).appearance;
    let shape = '';
    if (appearance === 'base-select') shape = getComputedStyle(el, '::picker(select)').getPropertyValue('corner-shape');
    el.remove();
    return { appearance, shape };
  })()`);
  if (picker.appearance === 'base-select') {
    assert.match(picker.shape, /squircle|superellipse\(2\)/, 'CSS picker must use G2 shaping');
    const opened = await send('Runtime.evaluate', { userGesture: true, returnByValue: true, expression: `(() => {
      const el = document.createElement('select');
      el.id = 'g2-picker-test'; el.innerHTML = '<option>One</option><option>Two</option>';
      document.body.append(el); el.showPicker(); return el.matches(':open');
    })()` });
    assert.equal(opened.result.value, true, 'Styled picker must open');
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await evaluate("document.querySelector('#g2-picker-test')?.remove()");
  }
  console.log('Select picker:', picker);
  if (process.env.G2_CAPTURE_DIR) {
    const supported = await evaluate("!!getComputedStyle(document.querySelector('.sidebar-create')).getPropertyValue('corner-shape')");
    assert(supported, 'Native corner-shape support is required for the comparison');
    const dir = resolve(process.env.G2_CAPTURE_DIR);
    mkdirSync(dir, { recursive: true });
    await evaluate("document.fonts.ready.then(() => true)");
    if (!await evaluate("!!document.querySelector('.modal-card')")) {
      await evaluate("[...document.querySelectorAll('button')].find(b => b.textContent.includes('创建 Bot'))?.click()");
    }
    await until("!!document.querySelector('.modal-card')");
    await evaluate("document.activeElement?.blur()");
    await delay(500);
    const clip = await evaluate(`(() => {
      const r = document.querySelector('.modal-card').getBoundingClientRect();
      return { x: Math.floor(r.x), y: Math.floor(r.y), width: Math.floor(r.width), height: Math.floor(r.height), scale: 1 };
    })()`);
    await evaluate(`(() => { const s = document.createElement('style'); s.id = 'g2-comparison-round';
      s.textContent = '*, *::before, *::after { corner-shape: round !important; }'; document.head.append(s); })()`);
    await delay(150);
    const before = await send('Page.captureScreenshot', { format: 'png', clip });
    writeFileSync(join(dir, 'g1-dialog.png'), Buffer.from(before.data, 'base64'));
    await evaluate("document.querySelector('#g2-comparison-round')?.remove()");
    await delay(150);
    const after = await send('Page.captureScreenshot', { format: 'png', clip });
    writeFileSync(join(dir, 'g2-dialog.png'), Buffer.from(after.data, 'base64'));
    await evaluate("document.querySelector('.modal-close')?.click()");
    await until("!document.querySelector('.modal-card')");
  }
  await evaluate(`(() => { const s = document.createElement('style'); s.textContent = ${JSON.stringify(css)}; document.head.append(s); })()`);
  await until("!!document.querySelector('.sidebar-create[data-g2-frame]')");
  await evaluate(`(() => {
    const parent = document.createElement('div'); parent.id = 'g2-focus-parent';
    parent.style.cssText = 'position:fixed;left:40px;top:40px;width:120px;height:50px;border-radius:20px;overflow:hidden';
    const el = document.createElement('input'); el.id = 'g2-focus-test';
    el.style.cssText = 'position:absolute;left:0;top:0;width:160px;height:40px;border-radius:20px;box-shadow:0 0 0 3px red;outline:2px solid blue;outline-offset:2px';
    parent.append(el); document.body.append(parent); el.focus();
  })()`);
  await until("!!document.querySelector('#g2-focus-test[data-g2-external-focus]') && !!document.querySelector('.g2-focus-overlay')");
  await delay(400);
  const overlay = await evaluate(`(async () => {
    const el = document.querySelector('.g2-focus-overlay');
    for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
    return { stable: el === document.querySelector('.g2-focus-overlay'),
      pointer: getComputedStyle(el).pointerEvents, image: getComputedStyle(el).backgroundImage,
      mask: getComputedStyle(el).maskImage };
  })()`);
  assert.equal(overlay.stable, true);
  assert.equal(overlay.pointer, 'none');
  assert.match(overlay.image, /data:image\/svg/);
  assert.match(overlay.mask, /data:image\/svg/);
  await evaluate("document.querySelector('#g2-focus-parent').style.transform = 'rotate(17deg)'; document.querySelector('#g2-focus-test').style.transform = 'skewX(8deg)'");
  await delay(400);
  const transformed = await evaluate(`(() => {
    const target = document.querySelector('#g2-focus-test').getBoundingClientRect();
    const overlay = document.querySelector('.g2-focus-overlay').getBoundingClientRect();
    return { dx: Math.abs(target.left + target.width / 2 - overlay.left - overlay.width / 2),
      dy: Math.abs(target.top + target.height / 2 - overlay.top - overlay.height / 2),
      transform: getComputedStyle(document.querySelector('.g2-focus-overlay')).transform };
  })()`);
  assert(transformed.dx < 1 && transformed.dy < 1, 'Transformed focus contour must track the target');
  assert.notEqual(transformed.transform, 'none');
  await evaluate("document.querySelector('#g2-focus-parent')?.remove()");
  await until("!document.querySelector('.g2-focus-overlay')");
  await evaluate(`(() => {
    const el = document.createElement('button'); el.id = 'g2-scroll-frame-test'; el.className = 'scroll-to-bottom';
    document.body.append(el);
  })()`);
  await until("!!document.querySelector('#g2-scroll-frame-test[data-g2-frame]')");
  const backdrop = await evaluate(`(() => {
    const el = document.querySelector('#g2-scroll-frame-test');
    return [getComputedStyle(el).backdropFilter, getComputedStyle(el, '::after').backdropFilter];
  })()`);
  assert.equal(backdrop[0], 'none');
  assert.match(backdrop[1], /blur/);
  await evaluate("document.querySelector('#g2-scroll-frame-test')?.remove()");
  const button = await evaluate(`(() => {
    const el = document.querySelector('.sidebar-create');
    const r = el.getBoundingClientRect();
    const center = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const corner = document.elementFromPoint(r.left + 1, r.top + 1);
    return { shadow: getComputedStyle(el, '::before').backgroundImage,
      surface: getComputedStyle(el, '::after').clipPath,
      center: el.contains(center), corner: el.contains(corner) };
  })()`);
  assert.match(button.shadow, /data:image\/svg/);
  assert.match(button.surface, /^path\(/);
  assert.equal(button.center, true);
  assert.equal(button.corner, false);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab' });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab' });
  await evaluate("document.querySelector('.sidebar-create')?.focus()");
  await until("!!document.querySelector('.sidebar-create[data-g2-outline]')");
  const focus = await evaluate(`(() => {
    const s = getComputedStyle(document.querySelector('.sidebar-create'), '::before');
    return s.backgroundImage;
  })()`);
  assert.match(focus, /data:image\/svg/);
  await evaluate('document.activeElement?.blur()');
  await evaluate("document.querySelector('.inspector')?.classList.add('is-open')");
  await until("!!document.querySelector('.inspector.is-open[data-g2-corner]')");
  const inspector = await evaluate(`(() => {
    const frame = document.querySelector('.g2-inspector-frame');
    const card = frame.querySelector('.inspector');
    return { filter: getComputedStyle(frame).filter, clip: getComputedStyle(card).clipPath,
      shadow: getComputedStyle(card).boxShadow };
  })()`);
  assert.match(inspector.filter, /g2-shadow-md-/);
  assert.match(inspector.clip, /^path\(/);
  assert.equal(inspector.shadow, 'none');
  await evaluate("[...document.querySelectorAll('button')].find(b => b.textContent.includes('创建 Bot'))?.click()");
  await until("!!document.querySelector('.g2-modal-frame .modal-card[data-g2-corner]')");
  const modal = await evaluate(`(() => {
    const frame = document.querySelector('.g2-modal-frame');
    const card = frame.querySelector('.modal-card');
    return { filter: getComputedStyle(frame).filter, clip: getComputedStyle(card).clipPath,
      shadow: getComputedStyle(card).boxShadow };
  })()`);
  assert.match(modal.filter, /g2-shadow-/);
  assert.match(modal.clip, /^path\(/);
  assert.equal(modal.shadow, 'none');
  if (process.env.G2_AUDIT) {
    const clipped = new Set();
    const audit = async () => {
      await delay(150);
      const items = await evaluate(`[...document.querySelectorAll('[data-g2-corner]')]
        .filter(el => { const s = getComputedStyle(el); return s.boxShadow !== 'none' && s.clipPath !== 'none'; })
        .map(el => el.tagName + '.' + el.className)`);
      items.forEach(item => clipped.add(item));
    };
    const inspectShadows = async () => {
      const items = await evaluate(`(() => {
        const elements = [...document.querySelectorAll('[data-g2-corner]')];
        return elements.flatMap(el => {
          if (el.hasAttribute('data-g2-frame')) return [];
          el.removeAttribute('data-g2-corner');
          const s = getComputedStyle(el);
          const shadow = s.boxShadow;
          const result = shadow !== 'none' ? [{ element: el.tagName + '.' + el.className,
            shadow, overflow: s.overflow, display: s.display, background: s.backgroundImage,
            focused: el === document.activeElement, ring: el.hasAttribute('data-g2-ring'),
            overlay: el.hasAttribute('data-g2-external-focus'),
            before: getComputedStyle(el, '::before').content, after: getComputedStyle(el, '::after').content }] : [];
          el.setAttribute('data-g2-corner', '');
          return result;
        });
      })()`);
      items.forEach(item => shadowSources.add(JSON.stringify(item)));
    };
    const shadowSources = new Set();
    const selectSizeChanges = new Set();
    const inspectSelectSizes = async () => {
      const changes = await evaluate(`(() => {
        const selects = [...document.querySelectorAll('select')].filter(el => el.offsetWidth && el.offsetHeight);
        const sizes = selects.map(el => [el.offsetWidth, el.offsetHeight]);
        const details = selects.map(el => { const s = getComputedStyle(el); return [el.className, s.appearance, s.padding]; });
        const style = document.createElement('style');
        style.textContent = 'select { appearance: auto !important } .settings-content .field select { appearance: none !important }' +
          '.settings-inline-select { padding-block: var(--space-2) !important; padding-inline-end: var(--space-7) !important }';
        document.head.append(style);
        const result = selects.flatMap((el, i) => sizes[i][0] !== el.offsetWidth || sizes[i][1] !== el.offsetHeight
          ? [{ label: el.getAttribute('aria-label') || el.className || el.value, details: details[i], before: sizes[i], after: [el.offsetWidth, el.offsetHeight] }] : []);
        style.remove(); return result;
      })()`);
      changes.forEach(item => selectSizeChanges.add(JSON.stringify(item)));
    };
    await inspectShadows();
    await evaluate("document.querySelector('.modal-card input')?.focus()");
    await delay(150);
    await inspectShadows();
    await evaluate("document.querySelector('.modal-close')?.click()");
    await until("!document.querySelector('.modal-card')");
    await evaluate("[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '更多')?.click()");
    await until("!!document.querySelector('.sidebar-more-actions')");
    await inspectShadows();
    await evaluate("[...document.querySelectorAll('button')].find(b => b.textContent.includes('全部功能'))?.click()");
    await until("!!document.querySelector('.settings-modal')");
    for (let section = 0; section < 6; section++) {
      await evaluate(`document.querySelectorAll('.settings-nav-item')[${section}]?.click()`);
      await audit();
      await inspectShadows();
      await inspectSelectSizes();
      const tabs = await evaluate("document.querySelectorAll('.settings-page-tabs button').length");
      for (let tab = 0; tab < tabs; tab++) {
        await evaluate(`document.querySelectorAll('.settings-page-tabs button')[${tab}]?.click()`);
        await audit();
        await inspectShadows();
        await inspectSelectSizes();
      }
    }
    await evaluate("document.querySelector('.modal-close')?.click()");
    await until("!document.querySelector('.modal-card')");
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    await delay(400);
    await inspectShadows();
    await evaluate("document.querySelector('[aria-label=\"打开 Bot 选择器\"]')?.click()");
    await delay(400);
    await inspectShadows();
    await evaluate("[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '更多')?.click()");
    await delay(400);
    await inspectShadows();
    console.log('Clipped shadows:', [...clipped]);
    console.log('Unframed shadow sources:', [...shadowSources]);
    console.log('Select size changes:', [...selectSizeChanges]);
  }
  console.log('G2 fallback: inspector and modal contour and shadow checks passed');
  ws.close();
} finally {
  child.kill();
  server.close();
  // Only remove the directory created by this script.
  const base = resolve(tmpdir()) + sep;
  if (resolve(profile).startsWith(base + 'qork-g2-check-')) {
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* browser may still hold files */ }
  }
}

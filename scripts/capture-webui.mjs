// Capture the development demo with Chromium's debugging protocol.
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const executable = process.env.CHROMIUM_PATH;
if (!executable) throw new Error("Set CHROMIUM_PATH to a Chromium executable");
const profile = await mkdtemp(join(tmpdir(), "qorkbot-capture-"));
const browser = spawn(executable, ["--headless=new", "--remote-debugging-port=9339", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { windowsHide: true, stdio: "ignore" });
const delay = ms => new Promise(r => setTimeout(r, ms));
try {
  let page;
  for (let i = 0; i < 80 && !page; i++) {
    try { page = (await (await fetch("http://127.0.0.1:9339/json/list")).json()).find(p => p.type === "page"); } catch {}
    if (!page) await delay(250);
  }
  if (!page) throw new Error("Browser did not start");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, fail) => { socket.onopen = ok; socket.onerror = fail; });
  let serial = 0;
  const pending = new Map();
  socket.onmessage = event => {
    const msg = JSON.parse(event.data);
    if (!msg.id) return;
    const job = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) job.reject(new Error(msg.error.message)); else job.resolve(msg.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params }));
  });
  await send("Page.enable");
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  const dir = resolve(process.env.WEBUI_CAPTURE_DIR ?? ".artifacts/webui");
  await mkdir(dir, { recursive: true });
  for (const width of [320, 390, 768, 1440]) {
    const height = 900;
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await send("Page.navigate", { url: (process.env.WEBUI_URL ?? "http://127.0.0.1:4319") + "/bots/scout" });
    await delay(1800);
    const state = await send("Runtime.evaluate", { expression: "JSON.stringify({width:document.documentElement.scrollWidth, viewport:innerWidth, text:document.body.innerText.slice(0,120)})", returnByValue: true });
    console.log(width, state.result.value);
    const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    await writeFile(join(dir, `conversation-${width}.png`), Buffer.from(shot.data, "base64"));
  }
  socket.close();
} finally { browser.kill(); }

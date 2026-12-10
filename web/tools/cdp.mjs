// A minimal Chrome DevTools Protocol driver for Edge and Chrome, with no npm
// dependencies (Node 22 has a global WebSocket). Used by the UI test
// (test/run-browser-test.mjs --suite ui) and by tools/screenshots.mjs.
//
//   const b = await launchBrowser({ exe, profile });
//   const page = await b.newPage({ width: 1280, height: 900, colorScheme: 'light' });
//   await page.goto(url);
//   await page.waitFor('document.body.dataset.state === "ready"');
//   const value = await page.evaluate('1 + 1');
//   await page.screenshot('out.png', { fullPage: true });
//   b.close();

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const BROWSERS = {
  edge: [
    process.env.EDGE_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/microsoft-edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
  chrome: [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ],
};
export const findBrowser = (name) => BROWSERS[name]?.find((p) => p && existsSync(p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Same quiet flags as the layer test: no sync, updates, telemetry or extras.
const QUIET = [
  '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
  '--disable-sync', '--disable-extensions', '--disable-default-apps', '--disable-domain-reliability', '--no-pings',
  '--disable-client-side-phishing-detection', '--disable-breakpad', '--metrics-recording-only',
  '--disable-features=Translate,OptimizationHints,MediaRouter,AutofillServerCommunication',
  '--hide-scrollbars', '--force-color-profile=srgb', '--font-render-hinting=none',
];

/** `showScrollbars`: leave out --hide-scrollbars, to see the page with classic scrollbars (the tests hide them). */
export async function launchBrowser({ exe, profile, headless = true, showScrollbars = false }) {
  killByProfile(profile); // a browser left over from an interrupted run
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  mkdirSync(profile, { recursive: true });
  const proc = spawn(exe, [...(headless ? ['--headless=new'] : []), '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${profile}`, ...QUIET.filter((f) => !(showScrollbars && f === '--hide-scrollbars')), 'about:blank'], { stdio: 'ignore' });
  const portFile = join(profile, 'DevToolsActivePort');
  let port, path;
  for (let i = 0; i < 300 && !path; i++) {
    // the browser may still hold the file open while writing it (EBUSY on Windows): try again
    try { if (existsSync(portFile)) [port, path] = readFileSync(portFile, 'utf8').trim().split(/\r?\n/); } catch { path = undefined; }
    if (!path) await sleep(100);
  }
  if (!path) { kill(proc, profile); throw new Error('the browser did not open a DevTools port'); }
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('DevTools connection failed')); });
  const conn = new Connection(ws);
  return {
    conn,
    newPage: (o) => newPage(conn, o),
    async close() {
      try { await conn.send('Browser.close'); } catch { /* already gone */ }
      ws.close();
      await sleep(300);
      kill(proc, profile);
      await sleep(500);
      try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* the browser may still hold files */ }
    },
  };
}

function kill(proc, profile) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  else proc.kill('SIGKILL');
  if (profile) killByProfile(profile);
}

/**
 * Stops every browser process using `profile`. Edge and Chrome sometimes hand
 * over to a new process, so killing the PID that was spawned can leave the
 * real browser running and holding the profile folder.
 */
export function killByProfile(profile) {
  if (process.platform !== 'win32') { spawnSync('pkill', ['-f', profile], { stdio: 'ignore' }); return; }
  const p = profile.replace(/'/g, "''");
  spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='msedge.exe' or Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${p}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { stdio: 'ignore' });
}

class Connection {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else {
        for (const fn of this.listeners) fn(msg);
      }
    };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

/**
 * Opens a tab. Collects console errors, uncaught exceptions and error log
 * entries from the page and from its workers in `page.errors`.
 */
async function newPage(conn, { width = 1280, height = 900, dsf = 1, mobile = false, colorScheme = 'light', reducedMotion } = {}) {
  const { targetId } = await conn.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await conn.send('Target.attachToTarget', { targetId, flatten: true });
  const sessions = new Set([sessionId]);
  const errors = [];
  const requests = []; // every URL the page and its workers asked for
  conn.on((m) => {
    if (m.method === 'Target.attachedToTarget' && sessions.has(m.sessionId)) {
      const child = m.params.sessionId;
      sessions.add(child);
      conn.send('Runtime.enable', {}, child).catch(() => {});
      conn.send('Network.enable', {}, child).catch(() => {});
      conn.send('Runtime.runIfWaitingForDebugger', {}, child).catch(() => {});
      return;
    }
    if (!sessions.has(m.sessionId)) return;
    if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url);
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errors.push(`exception: ${d.exception?.description ?? d.text}`);
    } else if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'assert')) {
      errors.push(`console.${m.params.type}: ${m.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
    } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
      errors.push(`log (${m.params.entry.source}): ${m.params.entry.text} ${m.params.entry.url ?? ''}`.trim());
    }
  });
  const s = (method, params) => conn.send(method, params, sessionId);
  await s('Page.enable');
  await s('Runtime.enable');
  await s('Log.enable');
  await s('Network.enable');
  await s('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  const page = {
    sessionId, errors, requests, send: s,
    async setViewport({ width: w, height: hgt, dsf: d = 1, mobile: mob = false }) {
      await s('Emulation.setDeviceMetricsOverride', { width: w, height: hgt, deviceScaleFactor: d, mobile: mob, screenWidth: w, screenHeight: hgt });
    },
    async setColorScheme(scheme, motion) {
      const features = [{ name: 'prefers-color-scheme', value: scheme }];
      if (motion) features.push({ name: 'prefers-reduced-motion', value: motion });
      await s('Emulation.setEmulatedMedia', { features });
    },
    async goto(url) { await s('Page.navigate', { url }); },
    async evaluate(expression, { timeout = 120000 } = {}) {
      const r = await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    async waitFor(expression, { timeout = 120000, interval = 100 } = {}) {
      const end = Date.now() + timeout;
      for (;;) {
        try { if (await page.evaluate(`!!(${expression})`)) return; } catch { /* page still loading */ }
        if (Date.now() > end) throw new Error(`timed out waiting for ${expression}`);
        await sleep(interval);
      }
    },
    async screenshot(file, { fullPage = false, selector = null, pad = 8 } = {}) {
      let clip;
      if (selector) {
        const r = await page.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height }; })()`);
        clip = { x: Math.max(0, r.x - pad), y: Math.max(0, r.y - pad), width: r.width + 2 * pad, height: r.height + 2 * pad, scale: 1 };
        const shot = await s('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip });
        writeFileSync(file, Buffer.from(shot.data, 'base64'));
        return;
      }
      if (fullPage) {
        const m = await s('Page.getLayoutMetrics');
        const size = m.cssContentSize ?? m.contentSize;
        clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 };
      }
      const r = await s('Page.captureScreenshot', { format: 'png', captureBeyondViewport: fullPage, ...(clip ? { clip } : {}) });
      writeFileSync(file, Buffer.from(r.data, 'base64'));
    },
  };
  await page.setViewport({ width, height, dsf, mobile });
  await page.setColorScheme(colorScheme, reducedMotion);
  return page;
}

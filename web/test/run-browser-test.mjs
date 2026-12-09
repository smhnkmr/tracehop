#!/usr/bin/env node
// Runs test/browser-test.html in a real headless browser and prints the result.
//
//   node test/run-browser-test.mjs                  # Microsoft Edge (default)
//   node test/run-browser-test.mjs --browser chrome
//   node test/run-browser-test.mjs --browser all    # Edge, then Chrome
//   node test/run-browser-test.mjs --wasm-type application/octet-stream --quick
//   node test/run-browser-test.mjs --quick --batch 500   # load with another batch size
//   node test/run-browser-test.mjs --suite layer|ui|real|all
//
// Suites (default: layer, then ui; --quick runs layer only):
//   layer  test/browser-test.html: the database layer (src/db.js) on the synthetic snapshot
//   ui     index.html?data=synthetic driven through the DevTools protocol by
//          test/ui-checks.js, checked against the planted scenarios, plus no
//          console errors and no horizontal scroll at phone width; then live
//          lookup (test/live-checks.js) against the fixture API that
//          tools/serve.mjs serves on a second origin (?liveApi=), the
//          outside-request checks, and a shared link in a second tab
//   real   index.html on data/snapshot.json (after npm run copy-snapshot):
//          header against the file, the three examples, flagged and hub states
//
// No npm dependencies: it starts tools/serve.mjs in-process, serves web/ under the
// sub-path /relate-exposure-graph/ (as GitHub Pages serves a project site, with no
// special headers), launches the browser with a throwaway profile, and waits for
// the page to POST its report to /__report. Exit code 0 only if every check passed.
// The full report is written to test-data/browser-test-report-<browser>.json
// (ui-test-report-<browser>.json and ui-real-report-<browser>.json for the UI suites).

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startServer, startFixtureApi, WEB_ROOT } from '../tools/serve.mjs';
import { launchBrowser, killByProfile } from '../tools/cdp.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]?.startsWith('--') || all[i + 1] === undefined ? true : all[i + 1]]] : acc), []));
const BASE = '/relate-exposure-graph/';
const TIMEOUT_MS = Number(args.timeout ?? 300000);

const BROWSERS = {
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
const findBrowser = (name) => BROWSERS[name].find((p) => p && existsSync(p));

async function runOne(name) {
  const exe = findBrowser(name);
  if (!exe) { console.log(`[${name}] not found; skipped`); return null; }
  let resolveReport;
  const reportPromise = new Promise((r) => { resolveReport = r; });
  const extra = async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (req.method !== 'POST' || !path.endsWith('/__log') && !path.endsWith('/__report')) return false;
    let body = '';
    for await (const chunk of req) body += chunk;
    res.writeHead(204); res.end();
    if (path.endsWith('/__log')) console.log(`[${name}] ${body}`);
    else resolveReport(JSON.parse(body));
    return true;
  };
  const { server, url } = await startServer({ port: 0, base: BASE, extra, wasmType: args['wasm-type'] ?? 'application/wasm' });
  const query = new URLSearchParams();
  if (args.quick) query.set('quick', '1');
  if (args.batch) query.set('batch', String(args.batch));
  const pageUrl = `${url}test/browser-test.html${query.size ? '?' + query : ''}`;
  const profile = join(WEB_ROOT, 'test-data', `.profile-${name}`);
  killByProfile(profile); // a browser left over from an earlier run would hold the folder
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  mkdirSync(profile, { recursive: true });
  const flags = [
    '--headless=new', '--disable-gpu', `--user-data-dir=${profile}`,
    // keep the throwaway browser quiet on the network: no sync, updates, telemetry or extras
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--disable-extensions', '--disable-default-apps', '--disable-domain-reliability', '--no-pings',
    '--disable-client-side-phishing-detection', '--disable-breakpad', '--metrics-recording-only',
    '--disable-features=Translate,OptimizationHints,MediaRouter,AutofillServerCommunication',
    pageUrl,
  ];
  console.log(`[${name}] ${exe}\n[${name}] ${pageUrl}  (wasm served as ${args['wasm-type'] ?? 'application/wasm'})`);
  const t0 = Date.now();
  const proc = spawn(exe, flags, { stdio: 'ignore' });
  const timer = new Promise((r) => setTimeout(() => r({ error: `no report within ${TIMEOUT_MS} ms`, failed: 1, passed: 0, checks: [] }), TIMEOUT_MS));
  const report = await Promise.race([reportPromise, timer]);
  report.browser = name;
  report.wallMs = Date.now() - t0;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  else proc.kill('SIGKILL');
  killByProfile(profile); // the browser may have handed over to a process with another PID
  server.close();
  await new Promise((r) => setTimeout(r, 1000));
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* the browser may still hold files */ }
  writeFileSync(join(WEB_ROOT, 'test-data', `browser-test-report-${name}${args.quick ? '-quick' : ''}${args.batch ? '-batch' + args.batch : ''}.json`), JSON.stringify(report, null, 2));
  console.log(`[${name}] ${report.userAgent ?? ''}`);
  if (report.error) console.log(`[${name}] ERROR ${report.error}`);
  for (const c of report.checks.filter((c) => !c.ok)) console.log(`[${name}] FAILED: ${c.name} ${c.detail}`);
  console.log(`[${name}] ${report.passed} passed, ${report.failed} failed, ${report.wallMs} ms`);
  console.log(`[${name}] timings ${JSON.stringify(report.timings)}`);
  if (report.load) console.log(`[${name}] load ${JSON.stringify(report.load)}`);
  if (report.facts) console.log(`[${name}] facts ${JSON.stringify(report.facts)}`);
  return report;
}

/**
 * The page itself (index.html), driven through the DevTools protocol. The checks
 * run inside the page (test/ui-checks.js); this side collects console errors
 * from the page and its worker, and checks phone width for horizontal scroll.
 */
async function runUi(name, mode) {
  const exe = findBrowser(name);
  if (!exe) { console.log(`[${name} ui] not found; skipped`); return null; }
  const tag = `[${name} ui${mode === 'real' ? ' real' : ''}]`;
  if (mode === 'real' && !existsSync(join(WEB_ROOT, 'data', 'snapshot.json'))) {
    console.log(`${tag} data/snapshot.json not found; run npm run copy-snapshot first`);
    return { failed: 1, passed: 0, checks: [], error: 'no real snapshot' };
  }
  const { server, url } = await startServer({ port: 0, base: BASE });
  // The stand-in Blockscout API, on its own origin. The synthetic page is told
  // about it from the start (?liveApi=), so "no request until a button is
  // pressed" is checked with live lookup fully configured.
  const api = mode === 'real' ? null : await startFixtureApi();
  const t0 = Date.now();
  const browser = await launchBrowser({ exe, profile: join(WEB_ROOT, 'test-data', `.profile-ui-${name}`) });
  const report = { browser: name, mode, checks: [], facts: {} };
  const expectedNetworkLog = (e) => api && e.startsWith('log (network)') && e.includes(`${api.url}/api/`); // the 404, 429 and dropped connection the fixtures serve on purpose
  try {
    const page = await browser.newPage({ width: 1280, height: 900 });
    const pageUrl = `${url}index.html${mode === 'real' ? '' : `?data=synthetic&liveApi=${encodeURIComponent(api.url)}`}`;
    console.log(`${tag} ${exe}\n${tag} ${pageUrl}`);
    await page.goto(pageUrl);
    await page.waitFor('document.readyState === "complete"', { timeout: 60000 });
    const r = await page.evaluate(`import(${JSON.stringify(`${url}test/ui-checks.js`)}).then((m) => m.runUiChecks({ mode: ${JSON.stringify(mode)} }))`, { timeout: TIMEOUT_MS });
    report.checks.push(...r.checks);
    report.facts = r.facts;
    // Phone width: no horizontal page scroll with a result, the neighbours panel and a console table open.
    await page.setViewport({ width: 360, height: 780, dsf: 2, mobile: true });
    await new Promise((res) => setTimeout(res, 400));
    const overflow = await page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth');
    report.checks.push({ name: 'no horizontal page scroll at 360 px wide (result, neighbours and a console table open)', ok: overflow <= 0, detail: `${overflow}px` });
    await new Promise((res) => setTimeout(res, 300));
    const origin = new URL(url).origin;
    const foreign = page.requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:') && u !== 'about:blank');
    report.facts.requests = page.requests.length;
    report.checks.push({ name: `no requests to other sites (${page.requests.length} requests, all to the page's own origin)`, ok: page.requests.length > 0 && foreign.length === 0, detail: foreign.slice(0, 5).join(' | ') });

    if (api) {
      // ---- live lookup, driven by clicks on the page's own buttons
      const before = page.requests.length;
      const lr = await page.evaluate(`import(${JSON.stringify(`${url}test/live-checks.js`)}).then((m) => m.runLiveChecks({ apiBase: ${JSON.stringify(api.url)} }))`, { timeout: TIMEOUT_MS });
      report.checks.push(...lr.checks);
      report.facts.live = lr.facts;
      await new Promise((res) => setTimeout(res, 300));
      const overflow2 = await page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth');
      report.checks.push({ name: 'live: no horizontal page scroll at 360 px wide with live results drawn', ok: overflow2 <= 0, detail: `${overflow2}px` });
      const after = page.requests.slice(before).filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:') && u !== 'about:blank');
      const stray = after.filter((u) => !u.startsWith(`${api.url}/`));
      report.facts.liveOutsideRequests = after.length;
      report.checks.push({ name: `live: every request outside the page's origin went to the configured API base (${after.length} requests to ${api.url})`, ok: after.length > 0 && stray.length === 0, detail: stray.slice(0, 5).join(' | ') });
      report.facts.fixtureApiRequests = api.log.length;

      // ---- a shared link names an address that needs a lookup: button shown, nothing sent
      const fx = JSON.parse(readFileSync(join(WEB_ROOT, 'test-data', 'live-fixtures.json'), 'utf8')).expect;
      const n0 = api.log.length;
      const page2 = await browser.newPage({ width: 1280, height: 900 });
      await page2.goto(`${pageUrl}#address=${fx.NEWLINK.hash}&direction=either&hops=4&ordered=0`);
      await page2.waitFor('document.body && document.body.dataset.state === "ready"', { timeout: 180000 });
      await page2.waitFor('document.querySelector("#results .result") && document.querySelector("#results .result").dataset.status === "not-found"', { timeout: 30000 });
      const shown = await page2.evaluate('!!document.querySelector("#results [data-action=\\"live-lookup\\"]")');
      await new Promise((res) => setTimeout(res, 1500));
      const foreign2 = page2.requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:') && u !== 'about:blank');
      report.checks.push({ name: 'live: a shared link to an address not in the snapshot shows the lookup button and sends nothing by itself', ok: shown && api.log.length === n0 && foreign2.length === 0, detail: `button ${shown}, ${api.log.length - n0} API requests, ${foreign2.length} outside requests` });
      report.checks.push({ name: 'live: the shared-link tab logged no errors', ok: page2.errors.length === 0, detail: page2.errors.slice(0, 3).join(' | ') });
      await page2.send('Page.close').catch(() => {});
    }

    const unexpected = page.errors.filter((e) => !expectedNetworkLog(e));
    report.consoleErrors = [...page.errors];
    if (api) report.facts.expectedNetworkErrors = page.errors.filter(expectedNetworkLog);
    report.checks.push({ name: `no console errors, uncaught exceptions or error log entries (page and worker)${api ? '; the fixture API\'s deliberate 404, 429 and dropped connection are logged by the browser and listed in facts' : ''}`, ok: unexpected.length === 0, detail: unexpected.slice(0, 5).join(' | ') });
  } catch (err) {
    report.error = String(err?.stack ?? err);
  } finally {
    await browser.close();
    server.close();
    api?.server.close();
  }
  report.wallMs = Date.now() - t0;
  report.passed = report.checks.filter((c) => c.ok).length;
  report.failed = report.checks.length - report.passed + (report.error ? 1 : 0);
  writeFileSync(join(WEB_ROOT, 'test-data', `${mode === 'real' ? 'ui-real' : 'ui-test'}-report-${name}.json`), JSON.stringify(report, null, 2));
  for (const c of report.checks) console.log(`${tag} ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${!c.ok && c.detail ? '  ' + c.detail : ''}`);
  if (report.error) console.log(`${tag} ERROR ${report.error}`);
  console.log(`${tag} ${report.passed} passed, ${report.failed} failed, ${report.wallMs} ms`);
  if (report.facts) console.log(`${tag} facts ${JSON.stringify(report.facts)}`);
  return report;
}

const which = args.browser === 'all' ? ['edge', 'chrome'] : [args.browser && args.browser !== true ? args.browser : 'edge'];
const suiteArg = args.suite && args.suite !== true ? args.suite : args.quick ? 'layer' : 'default';
const suites = { default: ['layer', 'ui'], all: ['layer', 'ui', 'real'] }[suiteArg] ?? [suiteArg];
let failed = 0;
for (const b of which) {
  for (const s of suites) {
    const r = s === 'layer' ? await runOne(b) : await runUi(b, s === 'real' ? 'real' : 'synthetic');
    if (!r || r.failed) failed++;
  }
}
process.exit(failed ? 1 : 0);

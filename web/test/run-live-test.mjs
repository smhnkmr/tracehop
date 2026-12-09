#!/usr/bin/env node
// One REAL live lookup against https://eth.blockscout.com, in a real headless
// browser, on the real snapshot (data/snapshot.json). Not part of `npm test`:
//   npm run test:live
//   node test/run-live-test.mjs --address 0x… --browser chrome
//
// It opens index.html as a visitor would, searches an address the crawler
// never expanded, checks that nothing has been sent anywhere, presses
// "Look up this address on Blockscout", waits for the result, and checks that
// the page reached a sensible state: a result (or a plain explanation of why
// the lookup stopped), the address read and marked live, the header updated,
// and every outside request sent to eth.blockscout.com for that one address.
// The report goes to test-data/live-real-report-<browser>.json.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startServer, WEB_ROOT } from '../tools/serve.mjs';
import { launchBrowser, findBrowser } from '../tools/cdp.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]?.startsWith('--') || all[i + 1] === undefined ? true : all[i + 1]]] : acc), []));
const browserName = args.browser && args.browser !== true ? args.browser : 'edge';
// An address in the real snapshot whose own transfers the crawler never read:
// hop 2, an ordinary address (not a hub, not on the list), 11 flows in the snapshot.
const ADDRESS = (args.address && args.address !== true ? args.address : '0xa26e9795af46d9d85762f016664b8d4fe4189a03').toLowerCase();
const API = 'https://eth.blockscout.com';

const snapFile = join(WEB_ROOT, 'data', 'snapshot.json');
if (!existsSync(snapFile)) { console.error('data/snapshot.json not found; run npm run copy-snapshot first'); process.exit(1); }
const snap = JSON.parse(readFileSync(snapFile, 'utf8'));
const rec = snap.addresses.find((a) => a.hash === ADDRESS);
const exe = findBrowser(browserName);
if (!exe) { console.error(`${browserName} not found`); process.exit(1); }

const checks = [];
const facts = { address: ADDRESS, inSnapshot: !!rec, snapshotRecord: rec ?? null };
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`); };

const { server, url } = await startServer({ port: 0, base: '/relate-exposure-graph/' });
const origin = new URL(url).origin;
const b = await launchBrowser({ exe, profile: join(WEB_ROOT, 'test-data', `.profile-live-${browserName}`) });
const outside = (page) => page.requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:') && u !== 'about:blank');
try {
  const page = await b.newPage({ width: 1280, height: 900 });
  await page.goto(`${url}index.html`);
  await page.waitFor('document.body && ["ready", "failed"].includes(document.body.dataset.state)', { timeout: 180000 });
  check('the page loads the real snapshot', await page.evaluate('document.body.dataset.state === "ready" && document.getElementById("banner-synthetic").hidden'));
  const header0 = await page.evaluate('({ addresses: document.querySelector("[data-stat=addresses]").textContent, flows: document.querySelector("[data-stat=flows]").textContent })');

  const before = await page.evaluate('document.querySelector("#inspector").dataset.run');
  await page.evaluate(`(() => { const q = document.querySelector('#q'); q.value = ${JSON.stringify(ADDRESS)}; document.querySelector('#search-btn').click(); })()`);
  await page.waitFor(`document.querySelector("#inspector").dataset.run !== ${JSON.stringify(before)} && !document.querySelector("#inspector").hasAttribute("aria-busy")`);
  const first = await page.evaluate(`(() => { const r = document.querySelector('#inspector .insp-view'); const b = r.querySelector('[data-action="live-lookup"]'); const why = b && document.getElementById(b.getAttribute('aria-describedby'));
    return { view: r.dataset.view, heading: r.querySelector('h2').textContent, button: b?.textContent ?? null, why: why?.textContent ?? null, statuses: Object.fromEntries([...r.querySelectorAll('.dir')].map((d) => [d.dataset.dir, d.dataset.status])) }; })()`);
  facts.before = first;
  check('before the press: the page offers the lookup and says it sends the address to eth.blockscout.com and nothing else', first.button === 'Look up this address on Blockscout' && /eth\.blockscout\.com/.test(first.why) && /nothing else/.test(first.why), first.why);
  check('before the press: no request to any other site', outside(page).length === 0, outside(page).join(' | '));

  const n0 = page.requests.length;
  const t0 = Date.now();
  await page.evaluate('document.querySelector(\'#inspector [data-action="live-lookup"]\').click()');
  await page.waitFor('document.querySelector("#inspector").dataset.view === "live-running"', { timeout: 10000 });
  await page.waitFor('(() => { const v = document.querySelector("#inspector").dataset.view; return v && v !== "live-running" && !document.querySelector("#inspector").hasAttribute("aria-busy"); })()', { timeout: 180000 });
  facts.ms = Date.now() - t0;
  const res = await page.evaluate(`(() => { const r = document.querySelector('#inspector .insp-view');
    return { view: r.dataset.view, kind: r.dataset.kind ?? null, heading: r.querySelector('h2').textContent,
      statuses: Object.fromEntries([...r.querySelectorAll('.dir')].map((d) => [d.dataset.dir, d.querySelector('.dir-status').textContent])),
      routes: [...r.querySelectorAll('.route')].map((p) => ({ hops: +p.dataset.hops, nodes: p.dataset.nodes.split(' ') })),
      notices: [...r.querySelectorAll('[data-notice]')].map((n) => n.dataset.notice),
      live: r.querySelector('[data-notice="live"]')?.textContent ?? null,
      summary: r.querySelector('.verdict, .insp-lead')?.textContent ?? null,
      further: r.querySelector('[data-live-further]') ? [...r.querySelectorAll('.live-candidates li')].map((l) => l.dataset.hash) : null,
      text: r.textContent.replace(/\\s+/g, ' ').slice(0, 2000),
      header: document.querySelector('#loaded').textContent.replace(/\\s+/g, ' ').trim() }; })()`);
  facts.result = res;
  const reqs = page.requests.slice(n0).filter((u) => !u.startsWith(origin));
  facts.requests = reqs.length;
  facts.urls = reqs;
  const node = await page.evaluate(`import(${JSON.stringify(`${url}src/db.js`)}).then(async (db) => { const f = await db.findAddress(${JSON.stringify(ADDRESS)}); const s = await db.stats(); return { address: f.address, sent: f.sentFlows, received: f.receivedFlows, stats: { addresses: s.addresses, flows: s.flows, liveAdded: s.liveAdded, liveFlowsAdded: s.liveFlowsAdded, liveFlowsReplaced: s.liveFlowsReplaced } }; })`);
  facts.after = node;
  facts.headerBefore = header0;

  const ok = res.view === 'answer';
  check(`the lookup ended in an answer ("${res.heading}") in ${(facts.ms / 1000).toFixed(1)} s`, ok || res.view === 'live-error', `${res.view}${res.kind ? ' ' + res.kind : ''}`);
  check(`every outside request (${reqs.length}) went to ${API}/api/v2/addresses/${ADDRESS}…`, reqs.length > 0 && reqs.every((u) => u.startsWith(`${API}/api/v2/addresses/${ADDRESS}`)), reqs.filter((u) => !u.startsWith(`${API}/api/v2/addresses/${ADDRESS}`)).join(' | '));
  check('no more than 12 requests (2 + 4 ETH pages + 3 tokens x 2 pages)', reqs.length <= 12, reqs.length);
  if (ok) {
    check('the address is now read: expanded, marked live, with its fetch time', node.address?.expanded === true && node.address.live === true && node.address.liveLookedUp === true && /^\d{4}-\d{2}-\d{2}T/.test(node.address.liveAt), node.address);
    check('the answer carries the live notice', res.notices.includes('live') && /Read by live lookup at \d{2}:\d{2}/.test(res.live ?? ''), res.live);
    check('the snapshot facts now include what was added', /Live lookup read 1 address from eth\.blockscout\.com/.test(res.header), res.header);
  } else {
    check('the stop is explained, and says nothing was added', /Nothing was added to the graph/.test(res.text), res.summary);
    check('the graph is unchanged', node.stats.liveAdded === 0 && node.stats.liveFlowsAdded === 0, node.stats);
  }
  const errs = page.errors;
  facts.consoleErrors = errs;
  check('no console errors', errs.length === 0, errs.slice(0, 3).join(' | '));
} catch (err) {
  check('the run completed', false, String(err?.stack ?? err));
} finally {
  await b.close();
  server.close();
}
const failed = checks.filter((c) => !c.ok).length;
writeFileSync(join(WEB_ROOT, 'test-data', `live-real-report-${browserName}.json`), JSON.stringify({ checks, facts }, null, 2));
console.log(`facts ${JSON.stringify({ address: facts.address, requests: facts.requests, ms: facts.ms, view: facts.result?.view, heading: facts.result?.heading, statuses: facts.result?.statuses, after: facts.after?.stats })}`);
console.log(`${checks.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

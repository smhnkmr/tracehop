#!/usr/bin/env node
// Screenshots of index.html in headless Edge (or Chrome), at desktop and phone
// width, light (the page has no dark scheme). Writes PNGs to web/screenshots/.
//
//   node tools/screenshots.mjs                      # real snapshot (data/snapshot.json)
//   node tools/screenshots.mjs --synthetic          # synthetic test data instead
//   node tools/screenshots.mjs --address 0x…        # trace this address (default below)
//   node tools/screenshots.mjs --only desktop       # one view
//   node tools/screenshots.mjs --live-fixture       # a live lookup against the local
//                                                   # fixture API, on synthetic data:
//                                                   # live-fixture-<view>.png. Nothing
//                                                   # is sent to any other site.
//
// Files, per view (desktop, phone):
//   <view>-start.png     before a search: the examples and what the snapshot holds
//   <view>-answer.png    the answer for the address (the first screen)
//   <view>-sent.png      the same address with Sent to shown (a leg whose dates do not fit)
//   <view>-address.png   an address on a route selected, with its counterparties
//   <view>-flow.png      the leg whose dates do not fit, selected
//   <view>-query.png     the query bar open
//   <view>-about.png     About the data
//   <view>-not-found.png an address that is not in the snapshot (the lookup offered, not pressed)
//   phone-answer-full.png  the whole phone page with the answer

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startServer, startFixtureApi, makeRelay, WEB_ROOT } from './serve.mjs';
import { launchBrowser, findBrowser } from './cdp.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]?.startsWith('--') || all[i + 1] === undefined ? true : all[i + 1]]] : acc), []));
const browser = args.browser && args.browser !== true ? args.browser : 'edge';
const outDir = join(WEB_ROOT, args.out && args.out !== true ? args.out : 'screenshots');
// received four hops (dates fit), sent two hops (dates do not fit), shared two linked
const ADDRESS = args.address && args.address !== true ? args.address : '0x1195775cb9c7f8981d86f9b5d93ac5ff5d03bd22';
const OUTSIDE = '0x8ad55d86d79ceb8e37132beb8191e641e67fd1a0'; // not in the real snapshot
const NEW1 = '0xcafe000000000000000000000000000000000001'; // the fixture API's first address

const VIEWS = [
  { name: 'desktop', width: 1366, height: 900, dsf: 1 },
  { name: 'phone', width: 390, height: 844, dsf: 2, mobile: true },
].filter((v) => !args.only || args.only === true || String(args.only).split(',').includes(v.name));

const exe = findBrowser(browser);
if (!exe) { console.error(`${browser} not found`); process.exit(1); }
mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// the investigator's relay switched off, as on a copy served without it: the page shows no
// Ask Claude column (tools/investigator-screenshots.mjs takes the shots with it)
const relay = await makeRelay({ env: {} });
const { server, url } = await startServer({ port: 0, base: '/relate-exposure-graph/', relay: relay.handler });
const api = args['live-fixture'] ? await startFixtureApi() : null;
const b = await launchBrowser({ exe, profile: join(WEB_ROOT, 'test-data', `.profile-shots-${browser}`) });
let failed = 0;

/** Waits until the side panel shows something new and the page is idle. */
const settled = (before) => `document.querySelector("#inspector").dataset.run !== ${JSON.stringify(before)} && !document.querySelector("#inspector").hasAttribute("aria-busy")
  && (document.querySelector("#canvas").dataset.view !== "graph" || ["ready", "error"].includes(document.querySelector("#canvas").dataset.graph))`;

async function act(page, js) {
  const before = await page.evaluate('document.querySelector("#inspector").dataset.run');
  await page.evaluate(js);
  await page.waitFor(settled(before), { timeout: 60000 });
  await sleep(500);
}
const trace = (page, hash) => act(page, `(() => { const q = document.querySelector('#q'); q.value = ${JSON.stringify(hash)}; document.querySelector('#search-btn').click(); })()`);
const clickOnCanvas = (page, id) => act(page, `import('./ui/graph.js').then((g) => { const p = g.graphPoint(${JSON.stringify(id)}); const c = document.querySelector('#canvas .cv-cy canvas:last-of-type');
  const o = { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, button: 0, view: window };
  c.dispatchEvent(new MouseEvent('mousedown', { ...o, buttons: 1 })); c.dispatchEvent(new MouseEvent('mouseup', { ...o, buttons: 0 })); })`);

async function shot(page, v, name, opts = {}) {
  await page.evaluate('document.activeElement?.blur?.()');
  await sleep(250);
  await page.screenshot(join(outDir, `${name}.png`), opts);
  const overflow = await page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth');
  const overlaps = await page.evaluate('import("./ui/graph.js").then((g) => g.graphState()?.overlaps ?? [])');
  console.log(`${name}.png: horizontal overflow ${overflow}px, label overlaps ${overlaps.length}${overlaps.length ? ': ' + overlaps.join('; ') : ''}`);
  if (overflow > 0 || overlaps.length) failed++;
}

try {
  for (const v of VIEWS) {
    const page = await b.newPage({ width: v.width, height: v.height, dsf: v.dsf, mobile: v.mobile, colorScheme: 'light' });
    if (api) {
      await page.goto(`${url}index.html?data=synthetic&liveApi=${encodeURIComponent(api.url)}`);
      await page.waitFor('document.body && document.body.dataset.state === "ready"', { timeout: 180000 });
      await trace(page, NEW1);
      const before = await page.evaluate('document.querySelector("#inspector").dataset.run');
      await page.evaluate('document.querySelector(\'#inspector [data-action="live-lookup"]\').click()');
      await page.waitFor('document.querySelector("#inspector").dataset.view === "live-running"', { timeout: 10000 });
      await page.waitFor(`document.querySelector("#inspector").dataset.view !== "live-running" && ${settled(before)}`, { timeout: 120000 });
      await sleep(600);
      await shot(page, v, `live-fixture-${v.name}`);
    } else {
      await page.goto(`${url}index.html${args.synthetic ? '?data=synthetic' : ''}`);
      await page.waitFor('document.body && document.body.dataset.state === "ready"', { timeout: 180000 });
      await sleep(400);
      await shot(page, v, `${v.name}-start`);
      await trace(page, ADDRESS);
      await shot(page, v, `${v.name}-answer`);
      if (v.name === 'phone') {
        await shot(page, v, 'phone-answer-full', { fullPage: true });
        await page.evaluate('window.scrollTo({ top: 0, behavior: "instant" })');
      }
      // Sent to, when the address has a route there
      const hasSent = await page.evaluate('!!document.querySelector("#inspector .dir[data-dir=sent][data-status]:not([data-status=none])")');
      if (hasSent) {
        await act(page, 'document.querySelector("#inspector .dir[data-dir=sent]").click()');
        await page.evaluate('document.querySelector("#canvas").scrollIntoView({ block: "start", behavior: "instant" })');
        await shot(page, v, `${v.name}-sent`);
        // the leg whose dates do not fit, or else the first leg
        const leg = await page.evaluate('(() => { const l = document.querySelector("#inspector .leg[data-late]") ?? document.querySelector("#inspector .leg"); return l ? `${l.dataset.from}>${l.dataset.to}` : null; })()');
        if (leg) {
          await clickOnCanvas(page, leg);
          await shot(page, v, `${v.name}-flow`);
          // an address on that leg, with its counterparties
          await clickOnCanvas(page, leg.split('>')[0]);
          await page.waitFor('document.querySelector("#inspector .cps")', { timeout: 20000 });
          await sleep(300);
          await shot(page, v, `${v.name}-address`);
        }
        await act(page, 'document.querySelector("[data-action=back]").click()');
      }
      await page.evaluate('window.scrollTo({ top: 0, behavior: "instant" })');
      await page.evaluate('document.querySelector("#q-toggle").click()');
      await page.evaluate('document.querySelector("#query").scrollIntoView({ block: "start", behavior: "instant" })');
      await sleep(500);
      await shot(page, v, `${v.name}-query`);
      await page.evaluate('document.querySelector("#q-toggle").click(); window.scrollTo({ top: 0, behavior: "instant" })');
      await page.evaluate('document.querySelector("#about-btn").click()');
      await sleep(400);
      await shot(page, v, `${v.name}-about`);
      await page.evaluate('document.querySelector("#about-close").click()');
      if (!args.synthetic) {
        await trace(page, OUTSIDE);
        await shot(page, v, `${v.name}-not-found`);
      }
    }
    for (const e of page.errors) console.log(`  ${v.name} console: ${e}`);
    if (page.errors.length) failed++;
    await page.send('Page.close').catch(() => {});
  }
} finally {
  await b.close();
  server.close();
  api?.server.close();
}
console.log(`screenshots in ${outDir}`);
process.exit(failed ? 1 : 0);

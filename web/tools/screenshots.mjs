#!/usr/bin/env node
// Takes screenshots of index.html in headless Edge (or Chrome) at desktop and
// phone width, in light and dark, with a multi-hop result open and the
// neighbours of one address shown. Writes PNGs to web/screenshots/.
//
//   node tools/screenshots.mjs                     # synthetic data, the "hops away" example
//   node tools/screenshots.mjs --address 0x…       # search this address instead
//   node tools/screenshots.mjs --real              # use data/snapshot.json if present
//   node tools/screenshots.mjs --browser chrome --only phone-dark
//   node tools/screenshots.mjs --real --address 0x… --live --only desktop-light,phone-light
//
// Each view gives <name>-top.png (the first screen), <name>-full.png (the whole
// page) and <name>-route.png (the first path diagram, close up).
// --live presses "Look up this address on Blockscout" after the search (a REAL
// request to eth.blockscout.com unless the page has ?liveApi=), waits for the
// round to finish, and names the files live-<name>-….

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startServer, WEB_ROOT } from './serve.mjs';
import { launchBrowser, findBrowser } from './cdp.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]?.startsWith('--') || all[i + 1] === undefined ? true : all[i + 1]]] : acc), []));
const browser = args.browser && args.browser !== true ? args.browser : 'edge';
const outDir = join(WEB_ROOT, args.out && args.out !== true ? args.out : 'screenshots');

const VIEWS = [
  { name: 'desktop-light', width: 1366, height: 900, dsf: 1, scheme: 'light' },
  { name: 'desktop-dark', width: 1366, height: 900, dsf: 1, scheme: 'dark' },
  { name: 'phone-light', width: 390, height: 844, dsf: 2, mobile: true, scheme: 'light' },
  { name: 'phone-dark', width: 390, height: 844, dsf: 2, mobile: true, scheme: 'dark' },
].filter((v) => !args.only || args.only === true || String(args.only).split(',').includes(v.name));

const exe = findBrowser(browser);
if (!exe) { console.error(`${browser} not found`); process.exit(1); }
mkdirSync(outDir, { recursive: true });

const { server, url } = await startServer({ port: 0, base: '/relate-exposure-graph/' });
const b = await launchBrowser({ exe, profile: join(WEB_ROOT, 'test-data', `.profile-shots-${browser}`) });
let failed = 0;
try {
  for (const v of VIEWS) {
    const page = await b.newPage({ width: v.width, height: v.height, dsf: v.dsf, mobile: v.mobile, colorScheme: v.scheme });
    const query = args.real ? '' : '?data=synthetic';
    await page.goto(`${url}index.html${query}`);
    await page.waitFor('document.body && document.body.dataset.state === "ready"', { timeout: 180000 });
    const before = await page.evaluate('document.querySelector("#results").dataset.run');
    if (args.address && args.address !== true) {
      await page.evaluate(`(() => { const q = document.querySelector('#q'); q.value = ${JSON.stringify(args.address)}; document.querySelector('#search-btn').click(); })()`);
    } else {
      await page.evaluate('document.querySelector(\'[data-example="multi-hop"]\').click()');
    }
    await page.waitFor(`document.querySelector("#results").dataset.run !== ${JSON.stringify(before)} && !document.querySelector("#results").hasAttribute("aria-busy")`);
    if (args.live) {
      const t0 = Date.now();
      await page.evaluate('document.querySelector(\'#results [data-action="live-lookup"]\').click()');
      await page.waitFor('document.querySelector("#results .result")?.dataset.status === "live-running"', { timeout: 10000 });
      await page.waitFor('(() => { const r = document.querySelector("#results .result"); return r && r.dataset.status !== "live-running" && !document.querySelector("#results").hasAttribute("aria-busy"); })()', { timeout: 180000 });
      const r = await page.evaluate('({ status: document.querySelector("#results .result").dataset.status, heading: document.querySelector("#results h2").textContent })');
      console.log(`${v.name}: live lookup ${r.status} "${r.heading}" in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    }
    const hasPath = await page.evaluate('!!document.querySelector(".path")');
    if (!args['no-neighbours'] && hasPath) {
      await page.evaluate('document.querySelector(\'.path .station[data-kind="mid"] [data-neighbours], .path .station[data-kind="end"] [data-neighbours]\').click()');
      await page.waitFor('document.querySelector("#neighbours .nbr[data-status]")');
    }
    await new Promise((r) => setTimeout(r, 1200)); // let the route finish drawing and any scrolling end
    await page.evaluate('window.scrollTo({ top: 0, behavior: "instant" })');
    await new Promise((r) => setTimeout(r, 150));
    const prefix = args.live ? 'live-' : '';
    await page.screenshot(join(outDir, `${prefix}${v.name}-top.png`));
    await page.screenshot(join(outDir, `${prefix}${v.name}-full.png`), { fullPage: true });
    if (hasPath) await page.screenshot(join(outDir, `${prefix}${v.name}-route.png`), { selector: '.path' });
    else await page.screenshot(join(outDir, `${prefix}${v.name}-result.png`), { selector: '#results .result' });
    const overflow = await page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth');
    console.log(`${v.name}: saved; horizontal overflow ${overflow}px; console errors ${page.errors.length}`);
    for (const e of page.errors) console.log(`  ${e}`);
    if (overflow > 0 || page.errors.length) failed++;
    await page.send('Page.close').catch(() => {});
  }
} finally {
  await b.close();
  server.close();
}
console.log(`screenshots in ${outDir}`);
process.exit(failed ? 1 : 0);

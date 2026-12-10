#!/usr/bin/env node
// Screenshots of the canvas (ui/graph.js) in headless Edge or Chrome, at
// desktop and phone width, for a list of addresses. Writes
// graph-<first 4>-<last 4 hex digits>[-<answer>][-expanded]-<view>.png (the
// canvas with its tip and legend). Every name starts with graph-, so it never
// overwrites the other screenshots there.
//
//   node tools/graph-screenshots.mjs                              # the real addresses below, default answer
//   node tools/graph-screenshots.mjs --address 0x…,0x…            # these instead
//   node tools/graph-screenshots.mjs --direction sent             # show this answer (received, sent, shared)
//   node tools/graph-screenshots.mjs --synthetic --address 0xfeed…17
//   node tools/graph-screenshots.mjs --expand                     # also add the first counterparty not yet
//                                                                 # drawn of the second address of the first route
//   node tools/graph-screenshots.mjs --only phone --out C:\tmp\shots
// Prints, per image, the label overlaps the page's test hook reports, the
// horizontal overflow and any console errors.

import { mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { startServer, WEB_ROOT } from './serve.mjs';
import { launchBrowser, findBrowser } from './cdp.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]?.startsWith('--') || all[i + 1] === undefined ? true : all[i + 1]]] : acc), []));
const browser = args.browser && args.browser !== true ? args.browser : 'edge';
const out = args.out && args.out !== true ? (isAbsolute(args.out) ? args.out : join(WEB_ROOT, args.out)) : join(WEB_ROOT, 'screenshots');
const REAL = [
  '0x4f47bc496083c727c5fbe3ce9cdf2b0f6496270c', // on the sanctions list; two four-hop shared routes, mixed directions
  '0x18b0093664d1eb4b4f795f42053b038bfee89634', // sent one hop, received two hops
  '0x1195775cb9c7f8981d86f9b5d93ac5ff5d03bd22', // received four hops, sent two hops whose dates do not fit, shared two linked
  '0x94182a29f2c3d28435b32c3898fba7f498ff13a4', // a control address: no route, its counterparties instead
];
const addresses = args.address && args.address !== true ? String(args.address).split(',') : REAL;
const direction = args.direction && args.direction !== true ? args.direction : null;
const VIEWS = [
  { name: 'desktop', width: 1366, height: 900, dsf: 1 },
  { name: 'phone', width: 390, height: 844, dsf: 2, mobile: true },
].filter((v) => !args.only || args.only === true || String(args.only).split(',').includes(v.name));

const exe = findBrowser(browser);
if (!exe) { console.error(`${browser} not found`); process.exit(1); }
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settled = (before) => `document.querySelector("#inspector").dataset.run !== ${JSON.stringify(before)} && !document.querySelector("#inspector").hasAttribute("aria-busy")
  && (document.querySelector("#canvas").dataset.view !== "graph" || ["ready", "error"].includes(document.querySelector("#canvas").dataset.graph))`;

const { server, url } = await startServer({ port: 0, base: '/relate-exposure-graph/' });
const b = await launchBrowser({ exe, profile: join(WEB_ROOT, 'test-data', `.profile-graph-shots-${browser}`) });
let failed = 0;
try {
  for (const v of VIEWS) {
    const page = await b.newPage({ width: v.width, height: v.height, dsf: v.dsf, mobile: v.mobile, colorScheme: 'light' });
    await page.goto(`${url}index.html${args.synthetic ? '?data=synthetic' : ''}`);
    await page.waitFor('document.body && document.body.dataset.state === "ready"', { timeout: 180000 });
    for (const address of addresses) {
      let before = await page.evaluate('document.querySelector("#inspector").dataset.run');
      await page.evaluate(`(() => { const q = document.querySelector('#q'); q.value = ${JSON.stringify(address)}; document.querySelector('#search-btn').click(); })()`);
      await page.waitFor(settled(before), { timeout: 60000 });
      if (direction && await page.evaluate(`document.querySelector('#inspector .insp-view').dataset.dir !== ${JSON.stringify(direction)}`)) {
        before = await page.evaluate('document.querySelector("#inspector").dataset.run');
        await page.evaluate(`document.querySelector('#inspector .dir[data-dir=${direction}]').click()`);
        await page.waitFor(settled(before), { timeout: 30000 });
      }
      const name = `graph-${address.slice(2, 6)}-${address.slice(-4)}${direction ? `-${direction}` : ''}`;
      if (args.expand) {
        const ok = await page.evaluate(`(async () => {
          const g = await import(${JSON.stringify(`${url}ui/graph.js`)});
          const s = g.graphState();
          const target = s.nodes.find((n) => n.kind === 'path' && !n.start && n.role !== 'flagged') ?? s.nodes.find((n) => !n.start);
          if (!target) return false;
          const p = g.graphPoint(target.hash);
          const c = document.querySelector('#canvas .cv-cy canvas:last-of-type');
          const ev = (type) => c.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, button: 0, buttons: type === 'mousedown' ? 1 : 0, view: window }));
          ev('mousedown'); ev('mouseup');
          for (let i = 0; i < 200 && !document.querySelector('#inspector .cps'); i++) await new Promise((r) => setTimeout(r, 50));
          const pick = document.querySelector('#inspector .cp:not([data-drawn]) .cp-pick');
          if (!pick) return false;
          const draws = document.querySelector('#canvas').dataset.draws;
          pick.click();
          for (let i = 0; i < 100 && document.querySelector('#canvas').dataset.draws === draws; i++) await new Promise((r) => setTimeout(r, 50));
          return true;
        })()`);
        if (!ok) console.log(`${name}: could not expand`);
      }
      await sleep(500);
      await page.evaluate('document.querySelector("#canvas").scrollIntoView({ block: "start", behavior: "instant" })');
      await sleep(250);
      const file = `${name}${args.expand ? '-expanded' : ''}-${v.name}.png`;
      await page.screenshot(join(out, file), { selector: '#canvas', pad: 0 });
      const info = await page.evaluate(`import(${JSON.stringify(`${url}ui/graph.js`)}).then((g) => { const s = g.graphState(); return { nodes: s.nodes.length, edges: s.edges.length, dir: s.dir, mode: s.mode, overlaps: s.overlaps, zoom: s.zoom, size: s.size, orientation: s.orientation }; })`);
      const overflow = await page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth');
      console.log(`${file}: ${info.mode}, ${info.dir}, ${info.nodes} addresses, ${info.edges} arrows, ${info.orientation}, zoom ${info.zoom.toFixed(2)}, canvas ${info.size.w}x${info.size.h}, overflow ${overflow}px, overlaps ${info.overlaps.length}${info.overlaps.length ? ': ' + info.overlaps.join('; ') : ''}`);
      if (overflow > 0 || info.overlaps.length) failed++;
      await page.evaluate('window.scrollTo({ top: 0, behavior: "instant" })');
    }
    for (const e of page.errors) console.log(`  ${v.name} console: ${e}`);
    if (page.errors.length) failed++;
    await page.send('Page.close').catch(() => {});
  }
} finally {
  await b.close();
  server.close();
}
console.log(`graph screenshots in ${out}`);
process.exit(failed ? 1 : 0);

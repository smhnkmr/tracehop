#!/usr/bin/env node
// Screenshots of the result graph (ui/graph.js) in headless Edge or Chrome, at
// desktop and phone width, in light and dark, for a list of addresses.
// Writes graph-<first 4>-<last 4 hex digits>-<view>.png (the graph section
// close up) and, with --top, …-top.png (the first screen of the result). Every
// name starts with graph-, so it never overwrites the other screenshots there.
//
//   node tools/graph-screenshots.mjs --real                       # the three real addresses below
//   node tools/graph-screenshots.mjs --real --address 0x…,0x…     # these instead
//   node tools/graph-screenshots.mjs --address 0xfeed…17          # synthetic data
//   node tools/graph-screenshots.mjs --real --expand              # also press "Show its counterparties"
//                                                                 # on the second address of the first path
//   node tools/graph-screenshots.mjs --real --only phone-dark --out C:\tmp\shots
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
  '0x4f47bc496083c727c5fbe3ce9cdf2b0f6496270c', // on the sanctions list; four hops, mixed directions
  '0x18b0093664d1eb4b4f795f42053b038bfee89634', // one hop either way, two paths
  '0x1195775cb9c7f8981d86f9b5d93ac5ff5d03bd22', // two hops either way, a shared address
];
const addresses = args.address && args.address !== true ? String(args.address).split(',') : REAL;
const direction = args.direction && args.direction !== true ? args.direction : 'either';
const VIEWS = [
  { name: 'desktop-light', width: 1366, height: 900, dsf: 1, scheme: 'light' },
  { name: 'desktop-dark', width: 1366, height: 900, dsf: 1, scheme: 'dark' },
  { name: 'phone-light', width: 390, height: 844, dsf: 2, mobile: true, scheme: 'light' },
  { name: 'phone-dark', width: 390, height: 844, dsf: 2, mobile: true, scheme: 'dark' },
].filter((v) => !args.only || args.only === true || String(args.only).split(',').includes(v.name));

const exe = findBrowser(browser);
if (!exe) { console.error(`${browser} not found`); process.exit(1); }
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { server, url } = await startServer({ port: 0, base: '/relate-exposure-graph/' });
const b = await launchBrowser({ exe, profile: join(WEB_ROOT, 'test-data', `.profile-graph-shots-${browser}`) });
let failed = 0;
try {
  for (const v of VIEWS) {
    const page = await b.newPage({ width: v.width, height: v.height, dsf: v.dsf, mobile: v.mobile, colorScheme: v.scheme });
    await page.goto(`${url}index.html${args.real ? '' : '?data=synthetic'}`);
    await page.waitFor('document.body && document.body.dataset.state === "ready"', { timeout: 180000 });
    for (const address of addresses) {
      const before = await page.evaluate('document.querySelector("#results").dataset.run');
      await page.evaluate(`(() => {
        for (const r of document.querySelectorAll('#search-form input[name="direction"]')) if (r.value === ${JSON.stringify(direction)} && !r.checked) r.click();
        const q = document.querySelector('#q'); q.value = ${JSON.stringify(address)}; document.querySelector('#search-btn').click();
      })()`);
      await page.waitFor(`document.querySelector("#results").dataset.run !== ${JSON.stringify(before)} && !document.querySelector("#results").hasAttribute("aria-busy")`);
      await page.waitFor('document.querySelector("#results .gx")?.dataset.graph === "ready"', { timeout: 30000 });
      const name = `graph-${address.slice(2, 6)}-${address.slice(-4)}${direction !== 'either' ? `-${direction}` : ''}`;
      if (args.expand) {
        const ok = await page.evaluate(`(async () => {
          const g = await import(${JSON.stringify(`${url}ui/graph.js`)});
          const s = g.graphState();
          const target = s.nodes.find((n) => n.kind === 'path' && !n.start && n.role !== 'flagged') ?? s.nodes.find((n) => !n.start);
          if (!target) return false;
          const p = g.graphPoint(target.hash);
          const c = document.querySelector('#results .gx-cy');
          const ev = (type, t) => t.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, button: 0, buttons: type === 'mousedown' ? 1 : 0, view: window }));
          ev('mousedown', c.querySelector('canvas:last-of-type') ?? c); ev('mouseup', c.querySelector('canvas:last-of-type') ?? c);
          await new Promise((r) => setTimeout(r, 100));
          const btn = document.querySelector('#results .gx-card [data-gx="counterparties"]');
          if (!btn) return false;
          const draws = document.querySelector('#results .gx').dataset.draws;
          btn.click();
          for (let i = 0; i < 100 && document.querySelector('#results .gx').dataset.draws === draws; i++) await new Promise((r) => setTimeout(r, 50));
          return true;
        })()`);
        if (!ok) console.log(`${name}: could not expand`);
      }
      await sleep(400);
      await page.evaluate('document.querySelector("#results .gx").scrollIntoView({ block: "start", behavior: "instant" })');
      await sleep(250);
      const file = `${name}${args.expand ? '-expanded' : ''}-${v.name}.png`;
      await page.screenshot(join(out, file), { selector: '#results .gx' });
      if (args.top) {
        await page.evaluate('document.querySelector("#results").scrollIntoView({ block: "start", behavior: "instant" })');
        await sleep(200);
        await page.screenshot(join(out, file.replace('.png', '-top.png')));
      }
      const info = await page.evaluate(`import(${JSON.stringify(`${url}ui/graph.js`)}).then((g) => { const s = g.graphState(); return { nodes: s.nodes.length, edges: s.edges.length, overlaps: s.overlaps, zoom: s.zoom, size: s.size, orientation: s.orientation, extent: s.extent }; })`);
      const overflow = await page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth');
      console.log(`${file}: ${info.nodes} addresses, ${info.edges} arrows, ${info.orientation}, zoom ${info.zoom.toFixed(2)}, canvas ${info.size.w}x${info.size.h}, overflow ${overflow}px, overlaps ${info.overlaps.length}${info.overlaps.length ? ': ' + info.overlaps.join('; ') : ''}`);
      if (overflow > 0 || info.overlaps.length) failed++;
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

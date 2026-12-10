#!/usr/bin/env node
// Screenshots of the "Ask Claude" panel (ui/investigator.js) in headless Edge or
// Chrome, written to web/screenshots/investigator-*.png.
//
//   node tools/investigator-screenshots.mjs              # synthetic data, scripted model
//   node tools/investigator-screenshots.mjs --real-model # real snapshot, the real Claude API
//       [--address 0x…] [--question "…"] [--browser edge|chrome] [--width 1366 --height 768]
//
// The default mode needs no key and sends nothing anywhere: the relay
// (api/investigate.js) runs on the scripted model (tools/fake-model.mjs,
// test-data/investigator-scripts.json), on the synthetic snapshot. Its questions
// carry the "Scripted: …" text that picks a scenario, and the panel shows them.
//
// --real-model uses data/snapshot.json and the relay on the real API: it needs
// ANTHROPIC_API_KEY, spends real tokens (one investigation, a few cents) and
// writes investigator-real-*.png instead, so the scripted shots stay. If Claude
// asks for a live lookup, that address is sent to eth.blockscout.com. It cannot
// force a finding that fails its check, so it takes no "not confirmed" shot.
//
// Files (default mode; --real-model: investigator-real-…):
//   investigator-start.png          before a search: the panel introduces itself
//   investigator-idle.png           an answer, the panel ready for a question
//   investigator-findings.png       a finished run with its checked findings
//   investigator-not-confirmed.png  a run where two findings fail their checks
//   investigator-phone.png          phone width (390 x 844): the panel, opened from its row under the canvas, after a run

import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startServer, makeRelay, WEB_ROOT } from './serve.mjs';
import { launchBrowser, findBrowser } from './cdp.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]?.startsWith('--') || all[i + 1] === undefined ? true : all[i + 1]]] : acc), []));
const real = !!args['real-model'];
const browserName = args.browser && args.browser !== true ? args.browser : 'edge';
const exe = findBrowser(browserName);
if (!exe) { console.error(`${browserName} not found`); process.exit(1); }
if (real && !process.env.ANTHROPIC_API_KEY) { console.error('--real-model needs ANTHROPIC_API_KEY.'); process.exit(2); }
if (real && !existsSync(join(WEB_ROOT, 'data', 'snapshot.json'))) { console.error('data/snapshot.json not found: run npm run copy-snapshot first.'); process.exit(2); }

const outDir = join(WEB_ROOT, args.out && args.out !== true ? args.out : 'screenshots');
mkdirSync(outDir, { recursive: true });
const prefix = real ? 'investigator-real' : 'investigator';
const DESK = { width: Number(args.width ?? 1366), height: Number(args.height ?? 768) };
const PHONE = { width: 390, height: 844, dsf: 2, mobile: true };
// the scripted scenarios' addresses (test-data/investigator-scripts.json)
const P2 = '0xfeed000000000000000000000000000000000003';
const P4 = '0xfeed000000000000000000000000000000000009';
const QUESTION = args.question && args.question !== true ? args.question : 'Where could money to this address have come from, and do the dates fit?';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// the panel scrolled so that its last step (the check) is at the top, the findings under it
const TO_FINDINGS = '(() => { const a = document.querySelector("#ask"); const s = [...a.querySelectorAll(".inv-step")].at(-1); a.scrollTop = s ? s.offsetTop - 14 : 0; })()';

const relay = await makeRelay(real ? { env: { ...process.env, INVESTIGATOR_ENABLED: '1' } } : { fake: join(WEB_ROOT, 'test-data', 'investigator-scripts.json') });
const { server, url } = await startServer({ port: 0, base: '/relate-exposure-graph/', relay: relay.handler });
const b = await launchBrowser({ exe, profile: join(WEB_ROOT, 'test-data', `.profile-inv-shots-${browserName}`) });
const pageUrl = `${url}index.html${real ? '' : '?data=synthetic'}`;
const helper = `${url}test/investigator-checks.js`;
let failed = 0;

async function open(view) {
  const page = await b.newPage({ ...view, colorScheme: 'light' });
  await page.goto(pageUrl);
  await page.waitFor('document.body && document.body.dataset.state === "ready" && document.body.dataset.relay !== "pending"', { timeout: 180000 });
  const call = (fn, ...a) => page.evaluate(`import(${JSON.stringify(helper)}).then((m) => m.${fn}(${a.map((x) => JSON.stringify(x)).join(', ')}))`, { timeout: 600000 });
  return { page, call };
}

async function shot(page, name) {
  await page.evaluate('document.activeElement?.blur?.()');
  await sleep(400);
  await page.screenshot(join(outDir, `${name}.png`));
  const overflow = await page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth');
  const relayOn = await page.evaluate('document.body.dataset.relay');
  console.log(`${name}.png: relay ${relayOn}, horizontal overflow ${overflow}px`);
  if (overflow > 0 || relayOn !== 'available') failed++;
}

try {
  const { page, call } = await open(DESK);
  const address = real ? (args.address && args.address !== true ? args.address : await page.evaluate('document.querySelector("#examples [data-hash]")?.dataset.hash ?? null')) : P2;
  if (!address) throw new Error('no example address on the page; pass --address');
  await shot(page, `${prefix}-start`);
  await call('search', address, 4);
  await call('ready');
  await shot(page, `${prefix}-idle`);
  await call('ask', real ? QUESTION : `Scripted: normal. ${QUESTION}`);
  const r = await call('settle');
  console.log(`  run: ${r.state}${r.end ? ` (${r.end})` : ''}, ${r.steps.length} steps, findings ${r.findings.map((f) => f.status).join(', ') || 'none'}`);
  await page.evaluate(TO_FINDINGS);
  await shot(page, `${prefix}-findings`);
  if (!real) {
    await call('search', P4, 4);
    await call('ask', 'Scripted: wrong. Is this address linked to the sanctions list within four hops?');
    const w = await call('settle');
    console.log(`  run: ${w.state}, findings ${w.findings.map((f) => f.status).join(', ')}`);
    await page.evaluate(TO_FINDINGS);
    await shot(page, `${prefix}-not-confirmed`);
  }
  for (const e of page.errors) console.log(`  console: ${e}`);
  if (page.errors.length) failed++;
  await page.send('Page.close').catch(() => {});

  // phone: the panel under the canvas, after a run
  const p = await open(PHONE);
  await p.call('search', address, 4);
  await p.call('show'); // on a phone it starts closed, as a row
  await p.call('ask', real ? QUESTION : `Scripted: normal. ${QUESTION}`);
  await p.call('settle');
  await p.page.evaluate('(() => { const r = document.querySelector("#ask").getBoundingClientRect(); window.scrollTo({ top: r.top + scrollY - 400, behavior: "instant" }); })()');
  await shot(p.page, `${prefix}-phone`);
  for (const e of p.page.errors) console.log(`  phone console: ${e}`);
  if (p.page.errors.length) failed++;
  await p.page.send('Page.close').catch(() => {});
} catch (err) {
  console.error(`screenshots failed: ${err?.message ?? err}`);
  failed++;
} finally {
  await b.close();
  server.close();
}
console.log(`screenshots in ${outDir}`);
process.exit(failed ? 1 : 0);

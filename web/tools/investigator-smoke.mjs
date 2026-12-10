#!/usr/bin/env node
// One real investigation, end to end, with a real API key: starts the local
// server with the relay on the real Claude API, opens the page headless on the
// real snapshot, asks one question about one address through the page's own
// question field, and prints the steps, the findings with their check results,
// the token usage and any errors. It spends real tokens (a few cents).
//
//   ANTHROPIC_API_KEY=... node tools/investigator-smoke.mjs
//       [--address 0x…] [--hops 4] [--question "…"] [--browser edge|chrome] [--timeout 300]
//
// Without --address it uses the page's first example address. It needs
// data/snapshot.json (npm run copy-snapshot). TRACEHOP_MODEL is honoured.
// The page runs with the normal live lookup settings, so if the model asks for
// a lookup, that address is sent to eth.blockscout.com.
// --fake-model <scripts.json> runs the same script against the scripted model
// instead (no key, no network to Anthropic), to check this script itself; the
// scripted turns name synthetic addresses, so their findings will not check out.

import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { startServer, makeRelay, WEB_ROOT } from './serve.mjs';
import { launchBrowser, findBrowser } from './cdp.mjs';
import { DEFAULT_MODEL } from '../src/investigator-spec.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
const fake = args['fake-model'] ? resolve(args['fake-model']) : null;
if (!fake && !process.env.ANTHROPIC_API_KEY) { console.error('Set ANTHROPIC_API_KEY first.'); process.exit(2); }
if (!existsSync(join(WEB_ROOT, 'data', 'snapshot.json'))) { console.error('data/snapshot.json not found: run npm run copy-snapshot first.'); process.exit(2); }
const exe = findBrowser(args.browser ?? 'edge');
if (!exe) { console.error(`No ${args.browser ?? 'edge'} browser found.`); process.exit(2); }
const question = args.question ?? 'Where could money to this address have come from, and do the dates fit?';
const timeoutMs = Number(args.timeout ?? 300) * 1000;

const relay = await makeRelay(fake ? { fake } : { env: { ...process.env, INVESTIGATOR_ENABLED: '1' } });
const { server, url } = await startServer({ port: 0, base: '/', relay: relay.handler });
const browser = await launchBrowser({ exe, profile: join(WEB_ROOT, 'test-data', '.profile-smoke') });
const t0 = Date.now();
let code = 0;
try {
  const page = await browser.newPage({ width: 1280, height: 900 });
  await page.goto(`${url}index.html`);
  await page.waitFor('document.body && document.body.dataset.state === "ready"', { timeout: 180000 });
  const address = args.address ?? await page.evaluate('document.querySelector("#examples [data-hash]")?.dataset.hash ?? null');
  if (!address) throw new Error('no example address on the page; pass --address');
  const helper = `${url}test/investigator-checks.js`;
  const call = (fn, ...a) => page.evaluate(`import(${JSON.stringify(helper)}).then((m) => m.${fn}(${a.map((x) => JSON.stringify(x)).join(', ')}))`, { timeout: timeoutMs });
  console.log(`model ${fake ? 'scripted (fake)' : process.env.TRACEHOP_MODEL || DEFAULT_MODEL}; address ${address}; hops ${args.hops ?? 4}`);
  console.log(`question: ${question}\n`);
  await call('search', address, Number(args.hops ?? 4));
  const r0 = await call('ready');
  if (!r0.field) throw new Error(`the investigator is not available: ${r0.alertText}`);
  await call('ask', question);
  const r = await call('settle', timeoutMs);
  console.log('steps:');
  for (const s of r.steps) console.log(`  [${s.status}] ${s.text.replace(/\s+/g, ' ')}`);
  console.log(`\nended: ${r.state}${r.end ? ` (${r.end})` : ''}`);
  if (r.alertText) console.log(`notice: ${r.alertText}`);
  if (r.findings.length) {
    console.log('\nfindings:');
    for (const f of r.findings) {
      console.log(`  [${f.status}] (${f.claim}) ${f.text.replace(/\s+/g, ' ')}`);
      for (const c of f.checks) console.log(`      ${c.ok ? 'ok  ' : 'FAIL'} ${c.text}`);
    }
  }
  if (r.summary) console.log(`\nsummary: ${r.summary}`);
  console.log(`\nusage: ${r.usage ?? 'none'}`);
  console.log(`page errors: ${page.errors.length ? page.errors.join(' | ') : 'none'}`);
  console.log(`wall time: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (r.state !== 'done' || page.errors.length) code = 1;
} catch (err) {
  console.error(`smoke run failed: ${err?.message ?? err}`);
  code = 1;
} finally {
  await browser.close();
  server.close();
}
process.exit(code);

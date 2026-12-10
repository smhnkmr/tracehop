// The investigator in the real page, with the scripted model: run by
// test/run-browser-test.mjs (synthetic suite) after the live lookup checks.
// Each scenario of test-data/investigator-scripts.json is asked through the
// page's own question field; the page runs every tool against Relate, and the
// relay (api/investigate.js, mounted by tools/serve.mjs) streams the scripted
// turns. No key, no network beyond the two local servers: the page's own and
// the stand-in Blockscout API.
//
// It opens a fresh tab, so the graph it starts from has had no live lookup.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startServer, makeRelay, WEB_ROOT } from '../tools/serve.mjs';
import { DEFAULT_MODEL, EFFORT, MAX_TURNS } from '../src/investigator-spec.js';
import { PRIVACY } from '../ui/investigator.js';

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {{browser, url: string, base: string, apiUrl: string, apiLog: object[], relayLog: object[]}} o
 *   url: the page's server (base included); apiUrl/apiLog: the stand-in Blockscout API; relayLog: the scripted model's log
 * @returns {Promise<{checks: object[], facts: object}>}
 */
export async function runInvestigatorChecks({ browser, url, base, apiUrl, apiLog, relayLog }) {
  const checks = [];
  const facts = {};
  const check = (name, ok, detail = '') => checks.push({ name: `investigator: ${name}`, ok: !!ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
  const S = JSON.parse(readFileSync(join(WEB_ROOT, 'test-data', 'investigator-scripts.json'), 'utf8')).addresses;
  const helper = `${url}test/investigator-checks.js`;
  const origin = new URL(url).origin;
  const page = await browser.newPage({ width: 1280, height: 900 });
  const pageUrl = `${url}index.html?data=synthetic&liveApi=${encodeURIComponent(apiUrl)}`;
  const call = (fn, ...args) => page.evaluate(`import(${JSON.stringify(helper)}).then((m) => m.${fn}(${args.map((a) => JSON.stringify(a)).join(', ')}))`, { timeout: 120000 });
  const logOf = (name) => relayLog.filter((e) => e.scenario === name);
  const step = async (name, fn) => { try { await fn(); } catch (err) { check(name, false, `threw: ${err?.message ?? err}`); } };

  try {
    await page.goto(pageUrl);
    await page.waitFor('document.body && document.body.dataset.state === "ready"', { timeout: 180000 });

    // ---- a normal run, with parallel tool calls
    await step('a normal run', async () => {
      await call('search', S.P2, 4);
      const r0 = await call('ready');
      check('under an answer, "Ask about this address" shows the privacy text exactly, a question field and 2 or 3 suggested questions', r0.privacy === PRIVACY && r0.field && r0.suggestions >= 2 && r0.suggestions <= 3
        && PRIVACY === 'Your question and the graph rows the model reads are sent through this site\'s relay to Anthropic\'s Claude. The database and every query run in this browser.', r0);
      await call('ask', 'Scripted: normal. Where did the money come from?');
      const r = await call('settle');
      const tools = r.steps.map((s) => `${s.tool}:${s.status}`);
      check('normal run: the steps appear in order, each done with its rows (trace, describe, flows, Cypher, then the check)',
        tools.join() === 'trace:done,describe_address:done,flows_between:done,read_cypher:done,submit_findings:done' && r.steps[0].rows === 1 && r.steps[2].rows >= 1, tools);
      check('normal run: the query bar follows the steps, and "How this was answered" lists the investigator\'s statements',
        r.barKey === 'investigator' && /MATCH/.test(r.bar) && (r.how.match(/Investigator:/g) ?? []).length >= 5 && /Check:/.test(r.how), { bar: r.bar.slice(0, 80), key: r.barKey });
      const st = r.findings.map((f) => f.status);
      check('normal run: four checkable findings confirmed, one interpretation shown apart as not checked, the summary shown with them, no warning',
        st.join() === 'confirmed,confirmed,confirmed,confirmed,unchecked' && r.findings.map((f) => f.claim).join() === 'route,flow,attribute,absence,interpretation'
        && !r.alerts.includes('not-confirmed') && r.summary && /Interpretation, not checked/.test(r.findings[4].text) && r.findings.every((f) => f.button === 'BUTTON'), { st, alerts: r.alerts });
      const said = await call('heard', 'Findings: 4 confirmed, 0 not confirmed, 1 not checked');
      check('normal run: progress and the result are announced to screen readers', !!said, said);
      const hl = await call('clickFinding', 0);
      const want = [`${S.F2}>${S.M2}`, `${S.M2}>${S.P2}`];
      check('normal run: selecting the route finding highlights its arrows on the canvas and shows its check in the query bar',
        want.every((e) => hl.linkedEdges.includes(e)) && hl.barKey === 'investigator' && /SENT/.test(hl.bar), hl);
      const log = logOf('normal');
      check('normal run: three requests, each with the pinned model, effort, strict and eager tools, cached system prompt, fallbacks and tool_choice auto',
        log.length === 3 && log.every((e) => e.model === DEFAULT_MODEL && e.effort === EFFORT && e.maxTokens <= 8000 && e.strict && e.eager && e.systemCached && e.fallbacks === 'default' && e.toolChoice === 'auto' && e.betas?.includes('server-side-fallback-2026-07-01')), log);
      check('normal run: parallel tool calls are answered together in one user message, and every assistant turn is sent back unchanged (thinking included)',
        log[1]?.lastUser.map((b) => b.id).join() === 'toolu_n0a,toolu_n0b' && log[2]?.lastUser.map((b) => b.id).join() === 'toolu_n1a,toolu_n1b'
        && log.every((e) => e.replayOk && e.lastUser.every((b) => !b.isError)), log.map((e) => e.lastUser));
      check('normal run: token usage is shown, with the prompt cache reads', /3 requests to Claude/.test(r.usage ?? '') && /read from the prompt cache/.test(r.usage ?? ''), r.usage);
      // phone width with findings open
      await page.setViewport({ width: 360, height: 780, dsf: 2, mobile: true });
      await pause(500);
      const narrow = await call('read');
      check('normal run: no horizontal page scroll at 360 px wide with the steps and findings shown', narrow.overflow <= 0, `${narrow.overflow}px`);
      await page.setViewport({ width: 1280, height: 900 });
      await pause(300);
    });

    // ---- wrong claims are flagged, not shown as fact; a bad tool input is an error result
    await step('wrong claims', async () => {
      await call('search', S.P4, 4);
      await call('ask', 'Scripted: wrong. Is it linked?');
      const r = await call('settle');
      const st = r.findings.map((f) => f.status);
      const hub = r.findings[0];
      check('wrong claims: a route through a hub and a wrong amount are marked "not confirmed", and the page says so at the top',
        st.join() === 'not_confirmed,not_confirmed,confirmed,unchecked' && r.alerts[0] === 'not-confirmed' && /2 of 3 checkable findings could not be confirmed/.test(r.alertText)
        && /Claude claimed, but the graph does not show/.test(hub.text) && hub.checks.some((c) => !c.ok && /hub/.test(c.text)) && r.findings[1].checks.some((c) => !c.ok && /amount is 5 ETH, not 50/.test(c.text)), { st, alerts: r.alerts, hub: hub.checks });
      const log = logOf('wrong');
      check('wrong claims: a tool call whose input breaks its schema is not run, and goes back as an error result in the same message as the good one',
        r.steps[1]?.status === 'error' && r.steps[0]?.status === 'done' && log[1]?.lastUser.map((b) => `${b.id}:${b.isError}`).join() === 'toolu_w0a:false,toolu_w0b:true', { steps: r.steps.map((s) => s.status), last: log[1]?.lastUser });
    });

    // ---- the lookup budget, against the stand-in Blockscout API
    await step('lookup budget', async () => {
      const n0 = apiLog.length;
      await call('search', S.E, 4);
      await call('ask', 'Scripted: lookup budget. Look it up.');
      const r = await call('settle');
      const sent = apiLog.slice(n0);
      const asked = (h) => sent.filter((e) => e.hash === h.toLowerCase()).length;
      const ls = r.steps.filter((s) => s.tool === 'lookup_address');
      check('lookup budget: the first two lookups reach the stand-in API, the third is refused by the page without a request',
        ls.length === 3 && ls[0].status === 'done' && ls[2].status === 'error' && /budget .*used up \(2 of 2\)/.test(ls[2].text) && asked(S.E) > 0 && asked(S.X) > 0 && asked(S.Y) === 0 && r.state === 'done',
        { steps: ls.map((s) => s.text), E: asked(S.E), X: asked(S.X), Y: asked(S.Y) });
      check('lookup budget: after a lookup added data, the page offers to trace again with it', r.retrace, r);
      facts.lookupRequests = sent.length;
    });

    // ---- stop, and a hop-limit change, cancel a run
    await step('stop', async () => {
      await call('search', S.P2, 4);
      await call('ask', 'Scripted: stop. Wait.');
      await call('steps', 1);
      await pause(300);
      call('stop');
      const r = await call('settle', 10000);
      const n = logOf('stop').length;
      await pause(800);
      check('stop: the Stop button ends the run at once, says so, and sends nothing more', r.state === 'stopped' && r.end === 'stopped' && r.alerts.includes('stopped') && logOf('stop').length === n && n === 2, { state: r.state, end: r.end, n });
    });
    await step('hop change', async () => {
      await call('search', S.P2, 4);
      await call('ask', 'Scripted: stop. Again.');
      await call('steps', 1);
      const n = logOf('stop').length;
      const r = await call('changeHops', 3);
      await pause(800);
      check('a hop-limit change cancels a running investigation: the new answer has a fresh, idle question field and the old run sends nothing more',
        r.state === 'idle' && r.field && r.steps.length === 0 && logOf('stop').length === n, { state: r.state, n, after: logOf('stop').length });
    });

    // ---- refusal, step limit, fallback
    await step('refusal', async () => {
      await call('search', S.P2, 4);
      await call('ask', 'Scripted: refusal.');
      const r = await call('settle');
      check('refusal: a refused turn ends the run with a plain message and no findings', r.state === 'error' && r.end === 'refused' && r.findings.length === 0 && /declined/.test(r.alertText), r);
    });
    await step('step limit', async () => {
      await call('search', S.P2, 4);
      await call('ask', 'Scripted: step limit.');
      const r = await call('settle');
      check(`step limit: the page stops after ${MAX_TURNS} turns and says so`, r.state === 'error' && r.end === 'step_limit' && logOf('steps').length === MAX_TURNS && r.steps.length === MAX_TURNS, { end: r.end, turns: logOf('steps').length });
    });
    await step('fallback', async () => {
      await call('search', S.P2, 4);
      await call('ask', 'Scripted: fallback.');
      const r = await call('settle');
      const log = logOf('fallback');
      check('fallback: tool calls before a fallback block are not run or sent back; the rest of the turn is, and the run finishes',
        r.steps.map((s) => s.tool).join() === 'describe_address,submit_findings' && r.findings[0]?.status === 'confirmed' && log[1]?.replayOk && log[1]?.lastUser.map((b) => b.id).join() === 'toolu_fb', { steps: r.steps.map((s) => s.tool), last: log[1] });
    });

    const outside = page.requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:') && u !== 'about:blank');
    check('every request outside the page\'s origin went to the stand-in Blockscout API (the relay is on the page\'s own origin)', outside.every((u) => u.startsWith(`${apiUrl}/`)), outside.filter((u) => !u.startsWith(`${apiUrl}/`)).slice(0, 3));
    const expected = (e) => e.startsWith('log (network)') && e.includes(`${apiUrl}/api/`);
    check('no console errors in the investigator tab (the stand-in API\'s deliberate 404s aside)', page.errors.filter((e) => !expected(e)).length === 0, page.errors.filter((e) => !expected(e)).slice(0, 3).join(' | '));
  } finally {
    await page.send('Page.close').catch(() => {});
  }

  // ---- the relay switched off: a calm note, no field, nothing logged as an error
  const off = await makeRelay({ env: {} });
  const { server, url: offUrl } = await startServer({ port: 0, base, relay: off.handler });
  const page2 = await browser.newPage({ width: 1280, height: 900 });
  try {
    await page2.goto(`${offUrl}index.html?data=synthetic`);
    await page2.waitFor('document.body && document.body.dataset.state === "ready"', { timeout: 180000 });
    const h2 = `${offUrl}test/investigator-checks.js`;
    await page2.evaluate(`import(${JSON.stringify(h2)}).then((m) => m.search(${JSON.stringify(S.P2)}, 4))`);
    const r = await page2.evaluate(`import(${JSON.stringify(h2)}).then((m) => m.ready())`);
    check('relay off: the panel says the investigator is not available, shows no question field, and the page logs no error', r.state === 'unavailable' && !r.field && r.alerts.includes('unavailable') && page2.errors.length === 0, { r, errors: page2.errors });
  } catch (err) {
    check('relay off', false, `threw: ${err?.message ?? err}`);
  } finally {
    await page2.send('Page.close').catch(() => {});
    server.close();
  }
  facts.relayRequests = relayLog.length;
  return { checks, facts };
}

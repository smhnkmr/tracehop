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
import { PRIVACY, INTRO, SUMMARY_NOTE, RETRY_NOTE } from '../ui/investigator.js';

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
    await page.waitFor('document.body && document.body.dataset.state === "ready" && document.body.dataset.relay !== "pending"', { timeout: 180000 });

    // ---- the column: on the first screen, left of the canvas, apart from the side panel
    await step('layout', async () => {
      await page.setViewport({ width: 1280, height: 720 });
      await pause(500);
      const i0 = await call('intro');
      const l0 = await call('layout');
      check('start screen (1280 x 720): "Ask Claude" is a column on the left, introduces itself in three sentences, and has no usable field and no clickable suggestions',
        i0.visible && i0.state === 'intro' && i0.text === INTRO.join(' ') && i0.fieldDisabled && !i0.activeField && i0.clickable === 0 && i0.examples === 3 && !i0.inspectorPanel
        && l0.mode === 'open' && l0.ask.left === 0 && Math.abs(l0.ask.width - 340) <= 1 && l0.title === 'Ask Claude' && l0.about === '', { i0, l0 });
      const missing = await call('searchMissing', '0x00000000000000000000000000000000000000aa');
      check('an address not in the snapshot: the panel shows its introduction again, with no usable field', missing.state === 'intro' && missing.fieldDisabled && !missing.activeField && missing.clickable === 0 && missing.about === '', missing);
      await call('search', S.P2, 4);
      await call('ready');
      const l = await call('layout');
      const want = l.vw - 340 - 372;
      check('an answer at 1280 x 720: the title, the sentence about what leaves the browser, the question field, Ask and every suggested question are inside the window without scrolling',
        Object.values(l.inView).every(Boolean) && !l.pageScrolls && l.scrollY === 0 && l.askScrollTop === 0 && /^0xfeed…0003, up to 4 hops$/.test(l.about), { inView: l.inView, about: l.about, pageScrolls: l.pageScrolls });
      check('an answer at 1280 x 720: three columns, Ask Claude 340 px, the canvas between it and the 372 px side panel, the graph drawn inside the canvas',
        l.columns.split(' ').length === 3 && l.ask.left === 0 && Math.abs(l.ask.width - 340) <= 1 && Math.abs(l.canvas.left - l.ask.right) <= 1 && Math.abs(l.canvas.width - want) <= 2 && Math.abs(l.insp.width - 372) <= 1 && Math.abs(l.insp.right - l.vw) <= 1
        && l.graph && l.graph.extent.x1 >= -1 && l.graph.extent.x2 <= l.graph.size.w + 1 && l.graph.extent.y1 >= -1 && l.graph.extent.y2 <= l.graph.size.h + 1 && Math.abs(l.graph.size.w - want) <= 2, { columns: l.columns, ask: l.ask, canvas: l.canvas, insp: l.insp, graph: l.graph });
      const hid = await call('hide');
      check('Hide removes the column: the canvas takes its width, the graph is fitted to it again, and focus moves to the "Ask Claude" button in the canvas corner',
        hid.mode === 'closed' && hid.askHidden && !hid.showHidden && hid.canvas.left === 0 && Math.abs(hid.canvas.width - (hid.vw - 372)) <= 1 && Math.abs(hid.graph.size.w - (hid.vw - 372)) <= 2
        && hid.focus === 'ask-show' && hid.show.left >= hid.canvas.left && hid.show.top >= hid.canvas.top && hid.show.right < hid.canvas.left + 200 && hid.graph.extent.x2 <= hid.graph.size.w + 1, hid);
      const shown = await call('show');
      check('"Ask Claude" brings the column back as it was, and focus goes to the question field', shown.mode === 'open' && !shown.askHidden && shown.showHidden && Math.abs(shown.canvas.width - want) <= 2 && shown.focus === 'inv-q', { mode: shown.mode, canvas: shown.canvas, focus: shown.focus });
      // a middle width: over the canvas, closed until asked for; the choice above (open) is remembered for the session
      await page.setViewport({ width: 1024, height: 768 });
      await pause(500);
      const mid = await call('layout');
      check('1024 x 768: the remembered choice (open) puts the panel over the canvas, which keeps its width; no sideways scroll',
        mid.mode === 'open' && mid.ask.left === 0 && mid.canvas.left === 0 && Math.abs(mid.canvas.width - (mid.vw - 372)) <= 1 && mid.overflow <= 0 && mid.columns.split(' ').length === 2, { ask: mid.ask, canvas: mid.canvas, columns: mid.columns });
      await page.setViewport({ width: 1920, height: 1080 });
      await pause(500);
      const big = await call('layout');
      check('1920 x 1080: three columns, the canvas gets the rest', big.columns.split(' ').length === 3 && Math.abs(big.canvas.width - (1920 - 340 - 372)) <= 2 && Object.values(big.inView).every(Boolean), { columns: big.columns, canvas: big.canvas });
      await page.setViewport({ width: 1280, height: 900 });
      await pause(300);
    });

    // ---- a normal run, with parallel tool calls
    await step('a normal run', async () => {
      await call('search', S.P2, 4);
      const r0 = await call('ready');
      check('under an answer, "Ask Claude" shows the privacy text exactly, a question field and 2 or 3 suggested questions, and the side panel has none of it', r0.privacy === PRIVACY && r0.field && r0.suggestions >= 2 && r0.suggestions <= 3 && r0.shown && !r0.inInspector
        && PRIVACY === 'Your question and the graph rows the model reads are sent through this site\'s relay to Anthropic\'s Claude. The database and every query run in this browser.', r0);
      await call('ask', 'Scripted: normal. Where did the money come from?');
      const r = await call('settle');
      const tools = r.steps.map((s) => `${s.tool}:${s.status}`);
      check('normal run: the steps appear in order, each done with its rows (trace, describe, flows, Cypher, then the check)',
        tools.join() === 'trace:done,describe_address:done,flows_between:done,read_cypher:done,submit_findings:done' && r.steps[0].rows === 1 && r.steps[2].rows >= 1, tools);
      check('normal run: the query bar follows the steps, and "How this was answered" lists the investigator\'s statements',
        r.barKey === 'investigator' && /MATCH/.test(r.bar) && (r.how.match(/Investigator:/g) ?? []).length >= 5 && /Check:/.test(r.how), { bar: r.bar.slice(0, 80), key: r.barKey });
      const st = r.findings.map((f) => f.status);
      check('normal run: four checkable findings confirmed, one interpretation shown apart as not checked, the summary shown with them under "Claude\'s summary" and a line saying the page does not check it, no warning',
        st.join() === 'confirmed,confirmed,confirmed,confirmed,unchecked' && r.findings.map((f) => f.claim).join() === 'route,flow,attribute,absence,interpretation'
        && !r.alerts.includes('not-confirmed') && r.summary && r.summaryNote === SUMMARY_NOTE && SUMMARY_NOTE === 'Written by Claude from the findings above. The page does not check this text.' && /Interpretation, not checked/.test(r.findings[4].text) && r.findings.every((f) => f.button === 'BUTTON'), { st, alerts: r.alerts });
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
      // the reader explores: the finished investigation stays, and its findings still highlight
      const ex = await call('explore');
      check('selecting an address, then a flow, in the side panel leaves the finished investigation in place, findings and all',
        ex.address.view === 'address' && ex.address.state === 'done' && ex.address.findings.length === 5 && ex.address.shown && ex.flow.state === 'done' && ex.flow.findings.length === 5, { address: ex.address.view, flow: ex.flow.view, state: ex.flow.state, n: ex.flow.findings.length });
      const hl2 = await call('clickFinding', 0);
      check('after exploring, selecting the route finding still highlights its arrows', want.every((e) => hl2.linkedEdges.includes(e)), hl2);
      // phone width with findings open
      await page.setViewport({ width: 360, height: 780, dsf: 2, mobile: true });
      await pause(500);
      const narrow = await call('read');
      check('normal run: no horizontal page scroll at 360 px wide with the steps and findings shown', narrow.overflow <= 0, `${narrow.overflow}px`);
      const ph = await call('layout');
      check('360 px wide: the panel sits under the canvas and above the side panel, full width', ph.ask && ph.ask.top >= ph.canvas.bottom - 1 && ph.ask.bottom <= ph.insp.top + 1 && ph.ask.width === 360 && ph.overflow <= 0, { canvas: ph.canvas, ask: ph.ask, insp: ph.insp });
      await page.setViewport({ width: 1280, height: 900 });
      await pause(300);
    });

    // ---- full addresses in the model's text are shown short and fit the 340 px column
    await step('long addresses', async () => {
      await call('search', S.P2, 4);
      await call('ask', `Scripted: long addresses. How is ${S.P2} linked?`);
      const r = await call('settle');
      const f = await call('fit');
      const full = /^0x[0-9a-f]{40}$/;
      check('full addresses in a finding, the summary and "You asked" are shown short (0xfeed…0003) in the mono font, with the full address as the title and in a copy',
        r.state === 'done' && f.inSentence === 3 && f.inSummary === 3 && f.inQuestion === 1 && f.shown.length >= 7 && f.middleHidden && f.shown.every((t) => /^0x[0-9a-f]{4}…[0-9a-f]{4}$/.test(t))
        && f.titles.every((t) => full.test(t)) && f.copied === f.titles[0] && f.mono, { state: r.state, ...f, out: f.out.length, scrolls: f.scrolls.length });
      check('with three full addresses in one finding, nothing in the Ask column is wider than the column, and nothing in it scrolls sideways',
        Math.abs(f.width - 340) <= 1 && f.out.length === 0 && f.scrolls.length === 0, { out: f.out.slice(0, 5), scrolls: f.scrolls.slice(0, 5) });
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

    // ---- a dropped connection is tried once more; a second drop ends the run
    await call('listen');
    for (const [name, question, how] of [['dropped', 'Scripted: dropped once.', 'the stream from the relay ends before the final message'], ['upstream', 'Scripted: upstream drop.', 'the relay reports that its connection to Claude dropped']]) {
      await step(`retry ${name}`, async () => {
        await call('search', S.P2, 4);
        await call('ask', question);
        const r = await call('settle');
        const log = logOf(name);
        const heard = await call('said');
        check(`retry: when ${how}, the page says "${RETRY_NOTE}", sends the same request once more, runs each tool once, and finishes`,
          r.state === 'done' && r.retryNotes.length === 1 && r.retryNotes[0] === RETRY_NOTE && heard.includes(RETRY_NOTE) && log.length === 3 && log[0].dropped && !log[1].dropped && log[0].turn === 0 && log[1].turn === 0
          && r.steps.map((s) => s.tool).join() === 'describe_address,submit_findings' && r.findings[0]?.status === 'confirmed' && !r.alerts.length && /2 requests to Claude/.test(r.usage ?? ''),
          { state: r.state, notes: r.retryNotes, turns: log.map((e) => `${e.turn}${e.dropped ? ' dropped' : ''}`), steps: r.steps.map((s) => s.tool), alerts: r.alerts, usage: r.usage });
      });
    }
    await step('retry twice', async () => {
      await call('search', S.P2, 4);
      await call('ask', 'Scripted: dropped twice.');
      const r = await call('settle');
      const log = logOf('dropped twice');
      check('retry: when the connection drops again on the second try, the run ends with the lost-connection message, after exactly two requests and no tool run',
        r.state === 'error' && r.end === 'network' && r.retryNotes.length === 1 && /connection to the relay was lost/.test(r.alertText) && log.length === 2 && log.every((e) => e.dropped && e.turn === 0) && r.steps.length === 0,
        { state: r.state, end: r.end, notes: r.retryNotes, n: log.length, steps: r.steps.length });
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

  // ---- phone (390 x 844), a fresh session: the panel starts closed, as one row under the canvas
  const page3 = await browser.newPage({ width: 390, height: 844, dsf: 2, mobile: true });
  try {
    await page3.goto(pageUrl);
    await page3.waitFor('document.body && document.body.dataset.state === "ready" && document.body.dataset.relay !== "pending"', { timeout: 180000 });
    const call3 = (fn, ...args) => page3.evaluate(`import(${JSON.stringify(helper)}).then((m) => m.${fn}(${args.map((a) => JSON.stringify(a)).join(', ')}))`, { timeout: 120000 });
    await call3('search', S.P2, 4);
    await call3('ready');
    const p = await call3('stackedRow');
    check('phone, fresh session: Ask Claude starts closed, as one full-width row between the canvas and the side panel, so the answer starts higher up',
      p.mode === 'closed' && p.askHidden && !p.showHidden && p.show.width === 390 && p.show.height <= 60 && p.show.top >= p.canvas.bottom - 1 && p.show.bottom <= p.insp.top + 1
      && /Ask Claude/.test(p.rowText) && /Open/.test(p.rowText) && p.verdictTop < 1000 && p.overflow <= 0 && p.stored === null, { show: p.show, canvas: p.canvas, insp: p.insp, verdictTop: p.verdictTop, text: p.rowText });
    check('phone: the row\'s button says what it controls ("Ask Claude: open the panel"), points at the panel and is not expanded',
      p.label === 'Ask Claude: open the panel' && p.controls === 'ask' && p.expanded === 'false', { label: p.label, controls: p.controls, expanded: p.expanded });
    await call3('focusShow');
    await page3.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await page3.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await pause(400);
    const o = await call3('stackedRow');
    const f = await call3('focused');
    check('phone: Enter on the row opens the panel as before, under the canvas, focus goes to the question field, and the choice is remembered for the session',
      o.mode === 'open' && !o.askHidden && o.showHidden && o.ask.top >= o.canvas.bottom - 1 && o.ask.bottom <= o.insp.top + 1 && o.ask.width === 390 && f === 'inv-q' && o.stored === 'open', { mode: o.mode, ask: o.ask, focus: f, stored: o.stored });
    await call3('search', S.P4, 4);
    const again = await call3('stackedRow');
    check('phone: after it was opened, the next answer keeps it open (the session\'s choice wins)', again.mode === 'open' && !again.askHidden, again.mode);
    const hid = await call3('hide');
    check('phone: Hide closes it back to the row and puts focus on its button', hid.mode === 'closed' && hid.askHidden && !hid.showHidden && hid.focus === 'ask-show', { mode: hid.mode, focus: hid.focus });
    check('no console errors in the phone tab', page3.errors.length === 0, page3.errors.slice(0, 3).join(' | '));
  } catch (err) {
    check('phone, fresh session', false, `threw: ${err?.message ?? err}`);
  } finally {
    await page3.send('Page.close').catch(() => {});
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
    await page2.evaluate(`import(${JSON.stringify(h2)}).then((m) => m.ready())`);
    const l = await page2.evaluate(`import(${JSON.stringify(h2)}).then((m) => m.layout())`);
    check('relay off: no left column and no "Ask Claude" button; the canvas and the 372 px side panel have the two-column geometry, and the page logs no error',
      l.relay === 'unavailable' && l.mode === 'off' && l.askHidden && l.showHidden && l.columns.split(' ').length === 2 && l.canvas.left === 0 && Math.abs(l.insp.width - 372) <= 1 && Math.abs(l.canvas.width + l.insp.width - l.vw) <= 1 && page2.errors.length === 0,
      { l, errors: page2.errors });
  } catch (err) {
    check('relay off', false, `threw: ${err?.message ?? err}`);
  } finally {
    await page2.send('Page.close').catch(() => {});
    server.close();
  }
  facts.relayRequests = relayLog.length;
  return { checks, facts };
}

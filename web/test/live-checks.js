// Live lookup checks for index.html, run inside the real page by
// test/run-browser-test.mjs (synthetic suite) after test/ui-checks.js:
//   import('./test/live-checks.js').then((m) => m.runLiveChecks({ apiBase }))
// The page was opened with ?liveApi=<apiBase>, a second local origin where
// tools/serve.mjs serves the fixtures of test-data/live-fixtures.json. Every
// lookup here is started by clicking the page's own button, and every request
// is read back from that server's log (/__log): what reached it, and when.

import * as db from '../src/db.js'; // the page's own client: same module URL, same instance
import { lastRequestStarts } from '../src/live-lookup.js'; // the same instance too

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 30000, interval = 25, what = 'condition' } = {}) {
  const end = performance.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(interval);
  }
}
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** What the side panel shows. */
function readPanel() {
  const v = $('#inspector .insp-view');
  if (!v) return { view: null, routes: [] };
  return {
    el: v,
    view: v.dataset.view,
    kind: v.dataset.kind,
    dir: v.dataset.dir,
    hash: v.dataset.hash,
    heading: $('h2', v)?.textContent ?? '',
    verdict: $('.verdict', v)?.textContent ?? '',
    text: v.textContent.replace(/\s+/g, ' '),
    notices: $$('[data-notice]', v).map((n) => n.dataset.notice),
    statuses: Object.fromEntries($$('.dir', v).map((b) => [b.dataset.dir, b.dataset.status])),
    routes: $$('.route', v).map((r) => ({ hops: Number(r.dataset.hops), nodes: r.dataset.nodes.split(' ') })),
  };
}

const idle = () => !$('#inspector').hasAttribute('aria-busy') && ($('#canvas').dataset.view !== 'graph' || ['ready', 'error'].includes($('#canvas').dataset.graph));

async function search(text) {
  const q = $('#q');
  q.value = text;
  q.dispatchEvent(new Event('input', { bubbles: true }));
  const before = $('#inspector').dataset.run;
  $('#search-btn').click();
  await waitFor(() => $('#inspector').dataset.run !== before && idle(), { what: `the answer for ${text}` });
  return readPanel();
}

/** Shows one of the three answers and returns the panel. */
async function show(dir) {
  const b = $(`#dir-bar [data-dir="${dir}"]`);
  if (b.getAttribute('aria-pressed') === 'true') return readPanel();
  const before = $('#inspector').dataset.run;
  b.click();
  await waitFor(() => $('#inspector').dataset.run !== before, { what: `the ${dir} answer` });
  return readPanel();
}

/** The first route of any of the three answers that equals `nodes`, or null. */
async function findRoute(nodes) {
  for (const d of ['received', 'sent', 'shared']) {
    const r = await show(d);
    if (r.routes.some((p) => eq(p.nodes, nodes))) return { dir: d, r };
  }
  return null;
}

/** Clicks a live button and waits for the round to end (an answer, or a stop). */
async function pressAndWait(button, what, timeout = 60000) {
  button.click();
  await waitFor(() => $('#inspector').dataset.view === 'live-running', { what: `${what}: progress panel`, timeout: 5000 });
  await waitFor(() => {
    const s = $('#inspector').dataset.view;
    return s && s !== 'live-running' && idle();
  }, { what: `${what}: end of the round`, timeout });
  return readPanel();
}

/** Selects an address by clicking it on the canvas, and waits for its counterparties. */
async function selectOnCanvas(hash) {
  const g = await import('../ui/graph.js');
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const p = g.graphPoint(hash);
  const target = $('#canvas .cv-cy canvas:last-of-type');
  const o = { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, button: 0, view: window };
  target.dispatchEvent(new MouseEvent('mousedown', { ...o, buttons: 1 }));
  target.dispatchEvent(new MouseEvent('mouseup', { ...o, buttons: 0 }));
  await waitFor(() => $('#inspector').dataset.view === 'address' && $('#inspector .cps'), { what: `the side panel for ${hash}` });
}

export async function runLiveChecks({ apiBase }) {
  const checks = [];
  const facts = {};
  const check = (name, ok, detail = '') => { checks.push({ name: `live: ${name}`, ok: !!ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }); };
  const step = async (name, fn) => { try { await fn(); } catch (e) { check(name, false, `threw: ${e?.message ?? e}`); } };

  const fx = (await fetch('test-data/live-fixtures.json').then((r) => r.json())).expect;
  const host = new URL(apiBase).host;
  const log = async () => (await fetch(`${apiBase}/__log`, { cache: 'no-store' })).json();
  const since = async (n) => (await log()).slice(n);
  const num = (k) => Number(($(`[data-stat="${k}"]`)?.textContent ?? '').replace(/[^0-9]/g, ''));
  const counts = () => ({ addresses: num('addresses'), flows: num('flows') });
  const q = async (statement, params = null) => (await db.query(statement, params)).rows;
  const gaps = (entries) => entries.slice(1).map((e, i) => Math.round(e.t - entries[i].t));
  // The page's promise, measured where it is kept: the start of each request, on the page's monotonic clock.
  const startGaps = () => { const s = lastRequestStarts(); return s.slice(1).map((t, i) => t - s[i]); };
  const fixed = (list) => list.map((x) => x.toFixed(1));
  const graph = async () => (await import('../ui/graph.js')).graphState();

  // ---------------------------------------------------------------- before any press
  await step('nothing before a press', async () => {
    const l = await log();
    check('with live lookup configured, the earlier checks (no button pressed) sent nothing to the API', l.length === 0, `${l.length} requests`);
  });

  // ---------------------------------------------------------------- NEW1: a new address, a route appears
  await step('NEW1', async () => {
    const e = fx.NEW1;
    const before = counts();
    const r = await search(e.hash);
    const btn = $('[data-action="live-lookup"]', r.el);
    const why = btn && document.getElementById(btn.getAttribute('aria-describedby'));
    check('an address not in the snapshot offers "Look up this address on Blockscout", with what it sends beside it',
      r.view === 'not-found' && btn?.textContent === 'Look up this address on Blockscout' && /sends this one address to/.test(why?.textContent) && why.textContent.includes(host) && /nothing else/.test(why.textContent) && /At most 12 requests/.test(why.textContent), why?.textContent);
    check('showing the button sends nothing', (await log()).length === 0);
    const n0 = (await log()).length;
    btn.click();
    await waitFor(() => $('#inspector').dataset.view === 'live-running', { what: 'progress panel', timeout: 5000 });
    const panel = $('#inspector .insp-view');
    await waitFor(() => /[1-9]\d* requests? so far/.test($('.live-count', panel)?.textContent ?? ''), { what: 'request count', timeout: 5000 });
    await waitFor(() => /waiting \d+\.\d s/.test($('.live-count', panel)?.textContent ?? ''), { what: 'rate-limit wait shown', timeout: 8000 });
    check('progress shows the steps, the requests so far, and the wait the rate-limit headers asked for',
      $$('.live-steps li', panel).length === 4 && /Profile and activity counts/.test(panel.textContent) && /no more than two a second/.test(panel.textContent), $('.live-count', panel).textContent);
    await waitFor(() => { const s = $('#inspector').dataset.view; return s && s !== 'live-running' && idle(); }, { what: 'NEW1 answer', timeout: 60000 });
    const res = readPanel();
    const reqs = await since(n0);
    facts.new1 = { requests: reqs.length, gaps: gaps(reqs), statuses: res.statuses, dir: res.dir };
    check('the lookup made the address part of the graph, and the side panel answers for it', res.view === 'answer' && Object.values(res.statuses).some((s) => s !== 'none'), res.statuses);
    check(`the lookup made ${e.requests} requests, in the crawler's order, all GET and all for this address`,
      reqs.length === e.requests && reqs.every((x) => x.method === 'GET' && x.hash === e.hash)
      && eq(reqs.map((x) => `${x.endpoint}${x.token ? ':' + x.token.slice(0, 6) : ''}:${x.page}`), ['profile:1', 'counters:1', 'transactions:1', 'tokens:0xdac1:1', 'tokens:0xdac1:2', 'tokens:0xa0b8:1', 'tokens:0x6b17:1']), reqs.map((x) => x.path));
    check('it stopped reading ETH at the page that reached the dust threshold, and USDT at the page cap', !reqs.some((x) => e.notRequested.some((p) => x.path.includes(p))));
    const g = gaps(reqs);
    const sg = startGaps();
    check('the page started its requests at least 500 ms apart (two a second at most), on its own clock', sg.length === reqs.length - 1 && sg.every((x) => x >= 500), fixed(sg));
    // At the fixture server a gap can look shorter than the page's: one request can take
    // longer than the next to arrive. 400 ms leaves room for that and still catches no pacing.
    check('the fixture server saw them at least 400 ms apart', g.every((x) => x >= 400), g);
    check('after x-ratelimit-remaining 2, it waited x-ratelimit-reset (1.2 s) + 0.3 s before the next request', g[1] >= 1450, g);
    const tag = $('#inspector .chips .tag-live');
    check('the looked-up address is marked "Read by live lookup at hh:mm"', tag?.dataset.live === 'read' && /Read by live lookup at \d{2}:\d{2}/.test(tag.textContent), tag?.textContent);
    check('the answer has a live notice, with the requests made and what was added', res.notices.includes('live') && /Read by live lookup at/.test(res.text) && /7 requests in/.test(res.text) && /added 3 addresses and 4 flows/.test(res.text) && /more transfers than a lookup reads/.test(res.text), res.text.slice(0, 400));
    const found = await findRoute(e.path);
    const liveFlows = $$('#inspector .leg-flow[data-live="added"]');
    check('the route NEW1 > P1 > F1 (2 hops) is one of the answers, and its live flows are marked "added by live lookup at hh:mm"', !!found && liveFlows.length >= 1 && liveFlows.every((f) => /added by live lookup at \d{2}:\d{2}/.test(f.textContent)), found?.dir);
    facts.new1.routeIn = found?.dir;
    const after = counts();
    check('the snapshot facts change: +3 addresses, +4 flows, and say what live lookup added', after.addresses === before.addresses + 3 && after.flows === before.flows + 4 && num('live-addresses') === 3 && num('live-flows') === 4 && /until you reload/.test($('[data-stat="live"]').textContent), { before, after });
    // the canvas is drawn again from the new answer, with the live marks
    const gs = await graph();
    const gNew = gs.nodes.find((n) => n.hash === e.hash);
    const gLive = gs.edges.filter((x) => x.live);
    check('the canvas is drawn again after the lookup: the looked-up address is the searched one, marked as read by live lookup, and the arrows of its live flows are marked live',
      gNew?.start && gNew.live === 'read' && gLive.length >= 1 && gLive.every((x) => x.from === e.hash || x.to === e.hash)
      && gs.legend.includes('live') && gs.nodes.filter((n) => n.live).every((n) => n.hash === e.hash || n.live === 'added'), { node: gNew, liveArrows: gLive.length });
    const how = $$('#inspector .answered .statement pre').map((p) => p.textContent);
    check('"How the live data was added" shows the MERGE statements that ran', how.some((s) => /MERGE \(a:Address \{hash: c\.hash\}\)/.test(s)) && how.some((s) => /MERGE \(a\)-\[s:SENT \{id: r\.id\}\]->\(b\)/.test(s)), how.length);
    // excluded transfers left nothing behind
    const absent = [];
    for (const h of e.absent) if ((await q('MATCH (a:Address {hash: $h}) RETURN count(a) AS n', { h }))[0].n) absent.push(h);
    check('failed, self, contract-creation, dust, spam-token and under-100 stablecoin transfers added no address', absent.length === 0, absent);
    const fl = await q('MATCH ()-[s:SENT]->() WHERE s.id IN $ids RETURN s.id AS id, s.amount AS amount, s.count AS count, s.live AS live', { ids: Object.keys(e.flows) });
    check('the flows in Relate have the amounts and counts the crawler would compute', fl.length === 4 && fl.every((f) => f.live && Math.abs(f.amount - e.flows[f.id].amount) < 1e-9 && f.count === e.flows[f.id].count), fl);
    // label policy: the fixture API served names and tags for these; neither the graph nor the page keeps them
    const hid = [];
    for (const h of e.hiddenFor) hid.push((await q('MATCH (a:Address {hash: $h}) RETURN a.tags AS tags, a.label AS label', { h }))[0]);
    check('label policy: the looked-up address and two counterparties were served a name and tags (LAUNDERING, a personal name, an ENS name), and Relate stores an empty tags list and a null label for each', hid.length === 3 && hid.every((x) => x && eq(x.tags, []) && x.label === null), hid);
    const everything = document.body.innerText + ' ' + document.body.textContent;
    check('label policy: none of those names or tags is anywhere in the page after the lookup', e.hiddenText.every((t) => !everything.includes(t)), e.hiddenText.filter((t) => everything.includes(t)));
  });

  // ---------------------------------------------------------------- the rest of the page, on the enlarged graph
  await step('page on the enlarged graph', async () => {
    const e = fx.NEW1;
    await search(e.hash);
    await selectOnCanvas(e.hash);
    const cps = $$('#inspector .cp').map((c) => c.dataset.hash);
    check('the side panel of the looked-up address lists its live counterparties, with live marks on the new ones and on every flow',
      cps.length === 3 && cps.includes(fx.P1) && $$('#inspector .cp-flows li[data-live="added"]').length === 4 && $$('#inspector .cp-flows li').length === 4
      && $$('#inspector .cps .tag-live').length === 2 && $('#inspector .chips .tag-live')?.dataset.live === 'read' && /Added by live lookup at/.test($('#inspector .cps').textContent), cps);
    const nbText = document.body.innerText + ' ' + document.body.textContent;
    check('label policy: that side panel shows no name and no tag of what the fixture API served', e.hiddenText.every((t) => !nbText.includes(t)) && $$('#inspector .name').length === 0, e.hiddenText.filter((t) => nbText.includes(t)));
    const gs = await graph();
    const onRoute = gs.nodes.filter((n) => e.path.includes(n.hash));
    check('nothing else is marked live: the snapshot addresses on its route carry no live mark', onRoute.length === 3 && onRoute.every((n) => (n.hash === e.hash ? n.live === 'read' : !n.live)), onRoute.map((n) => n.live));
    const before = $('#inspector').dataset.run;
    $('[data-example="longest"]').click();
    await waitFor(() => $('#inspector').dataset.run !== before && idle(), { what: 'example' });
    check('the examples still work', readPanel().view === 'answer' && readPanel().hash !== e.hash);
    $('#cy').value = 'MATCH (a:Address) WHERE a.live\nRETURN a.hash AS hash, labels(a) AS labels, a.liveAt AS liveAt\nORDER BY hash';
    $('#cy-params').value = '';
    $('#console').dataset.state = '';
    $('#cy-run').click();
    await waitFor(() => ['done', 'error'].includes($('#console').dataset.state), { what: 'console' });
    check('the query console sees the live nodes', $('#console').dataset.state === 'done' && Number($('#console').dataset.rows) === 3, $('#cy-status').textContent);
  });

  // ---------------------------------------------------------------- E: in the snapshot, never expanded
  await step('E', async () => {
    const e = fx.E;
    const r = await search(e.hash);
    const offer = $('[data-live-offer]', r.el);
    check('an address in the snapshot that was never expanded also offers the lookup, and says why', !!offer && /did not read this address's own transfers/.test(offer.textContent) && !!$('[data-action="live-lookup"]', offer));
    const n0 = (await log()).length;
    const before = counts();
    const res = await pressAndWait($('[data-action="live-lookup"]', offer), 'E');
    const reqs = await since(n0);
    check(`E: ${e.requests} requests`, reqs.length === e.requests && reqs.every((x) => x.hash === e.hash), reqs.length);
    const ids = await q('MATCH ()-[s:SENT]->() WHERE s.id IN $ids RETURN s.id AS id, count(*) AS n, collect(s {.amount, .count, .live, .liveReplaced})[0] AS s', { ids: [e.kept.id, e.replaced.id, e.added.id] });
    const by = Object.fromEntries(ids.map((x) => [x.id, x]));
    check('E: no flow is duplicated: each id once', ids.length === 3 && ids.every((x) => x.n === 1), ids);
    check('E: the snapshot flow with as many transfers is kept as it was; the one with more is replaced (merge_flow)',
      by[e.kept.id]?.s.amount === e.kept.amount && !by[e.kept.id]?.s.live && by[e.replaced.id]?.s.count === e.replaced.count && by[e.replaced.id]?.s.liveReplaced === true, by);
    const labels = (await q('MATCH (a:Address {hash: $h}) RETURN labels(a) AS l, a.hub AS hub, a.hubReason AS reason, a.expanded AS expanded', { h: e.hash }))[0];
    check('E: its counters make it a hub: :Transit became :Hub, and it was still read (expanded)', eq([...labels.l].sort(), ['Address', 'Hub']) && labels.hub && labels.reason === 'high-activity' && labels.expanded, labels);
    check('E: the answer says it is a hub and that it was read because it was asked for', res.notices.includes('hub') && res.notices.includes('live') && /read because you asked for it/.test(res.text) && !$('[data-live-offer]', res.el), res.notices);
    const after = counts();
    check('E: the snapshot facts change by what was new (+1 address, +1 flow)', after.addresses === before.addresses + 1 && after.flows === before.flows + 1, { before, after });
    facts.e = { updatedFlowsShown: $$('#inspector .leg-flow[data-live="updated"]').length, view: res.view };
  });

  // ---------------------------------------------------------------- NEW2: no route, then one step further
  await step('NEW2', async () => {
    const e = fx.NEW2;
    let r = await search(e.hash);
    let n0 = (await log()).length;
    r = await pressAndWait($('[data-action="live-lookup"]', r.el), 'NEW2');
    const round1 = await since(n0);
    check('NEW2: first round, 3 requests, then no route in any direction', round1.length === e.requests && Object.values(r.statuses).every((s) => s === 'none') && r.verdict === 'No route to a sanctioned address within 4 hops in this snapshot.', `${round1.length} ${r.verdict}`);
    const g2 = await graph();
    check('NEW2: with no route, the canvas shows it and its largest counterparties, the ones the lookup added marked "added by live lookup"',
      g2.mode === 'around' && g2.nodes.find((n) => n.start)?.live === 'read' && g2.nodes.filter((n) => n.live === 'added').length >= 1 && g2.edges.length >= 1 && g2.edges.every((x) => x.live) && g2.legend.includes('live') && g2.overlaps.length === 0, { nodes: g2.nodes.length, added: g2.nodes.filter((n) => n.live === 'added').length });
    const further = $('[data-live-further]', r.el);
    const cands = $$('.live-candidates li', further).map((li) => li.dataset.hash);
    const fbtn = $('[data-action="live-further"]', further);
    const why = fbtn && document.getElementById(fbtn.getAttribute('aria-describedby'));
    check('"Go one step further" is offered, naming the 5 largest counterparties that are not hubs and not read', eq(cands, e.candidates) && e.notCandidates.every((h) => !cands.includes(h)), cands);
    check('…and states the number of requests before you confirm', fbtn?.textContent === `Go one step further: up to ${e.furtherMax} requests` && Number(further.dataset.requests) === e.furtherMax && /these five addresses to/.test(why?.textContent) && why.textContent.includes(host), fbtn?.textContent);
    const dropped = [];
    for (const h of e.dropped) if ((await q('MATCH (a:Address {hash: $h}) RETURN count(a) AS n', { h }))[0].n) dropped.push(h);
    check('only the 15 largest counterparties were kept (the 4 smallest are not in the graph)', dropped.length === 0, dropped);
    n0 = (await log()).length;
    r = await pressAndWait(fbtn, 'one step further', 90000);
    const reqs = await since(n0);
    facts.further = { requests: reqs.length, gaps: gaps(reqs), hashes: [...new Set(reqs.map((x) => x.hash))] };
    check('the answer says it went one step further, and does not offer it again', r.notices.includes('live-further') && !$('[data-live-further]', r.el) && /Went one step further at \d{2}:\d{2}/.test(r.text) && /turned out to be a hub/.test(r.text), r.notices);
    const found = await findRoute(e.path);
    check('after one step further: a route of 3 hops, NEW2 > N2b > P1 > F1, is one of the answers', !!found, found?.dir);
    check(`one step further made ${e.furtherRequests} requests, only for the 5 candidates; the hub among them stopped after its counters`,
      reqs.length === e.furtherRequests && reqs.every((x) => e.candidates.includes(x.hash)) && reqs.filter((x) => x.hash === e.hubCandidate).length === 2, facts.further);
    const sg = startGaps();
    check('one step further was paced too: started at least 500 ms apart on the page\'s clock, and at least 400 ms apart at the server (see above)',
      sg.length === reqs.length - 1 && sg.every((x) => x >= 500) && gaps(reqs).every((x) => x >= 400), { page: fixed(sg), server: gaps(reqs) });
    const hub = (await q('MATCH (a:Address {hash: $h}) RETURN labels(a) AS l, a.expanded AS expanded, a.liveLookedUp AS looked', { h: e.hubCandidate }))[0];
    check('the candidate that turned out to be a hub is now :Hub, looked up, not expanded', eq([...hub.l].sort(), ['Address', 'Hub']) && !hub.expanded && hub.looked, hub);
  });

  // ---------------------------------------------------------------- failures: nothing half-written
  const failing = async (key, { view, kind, text, wait }) => {
    const e = fx[key];
    const before = counts();
    const s0 = await db.stats();
    let r = await search(e.hash);
    const n0 = (await log()).length;
    r = await pressAndWait($('[data-action="live-lookup"]', r.el), key, 60000);
    if (wait) await sleep(wait);
    const reqs = await since(n0);
    const s1 = await db.stats();
    const after = counts();
    return { e, r, reqs, unchanged: s1.addresses === s0.addresses && s1.flows === s0.flows && after.addresses === before.addresses && after.flows === before.flows, ok: r.view === view && (!kind || r.kind === kind) && text.test(r.text) };
  };
  await step('404', async () => {
    const x = await failing('NEW404', { view: 'live-empty', text: /Blockscout has no record of this address/ });
    check('a 404 address: "Blockscout has no record of this address", 3 requests, graph and snapshot facts unchanged', x.ok && x.reqs.length === x.e.requests && x.unchanged && (await search(x.e.hash)).view === 'not-found', `${x.r.heading} ${x.reqs.length}`);
  });
  await step('nothing to add', async () => {
    const x = await failing('NEWZERO', { view: 'live-empty', text: /none of its ETH or stablecoin transfers meets the snapshot's thresholds/ });
    check('an address whose transfers are all under the thresholds: "Nothing to add", graph unchanged', x.ok && x.reqs.length === x.e.requests && x.unchanged, x.r.heading);
  });
  await step('429', async () => {
    const x = await failing('NEW429', { view: 'live-error', kind: 'rate-limited', text: /too many requests.*HTTP 429/, wait: 1200 });
    check('a 429 part-way: stops at once (4 requests, no retry), says so in plain words, nothing added',
      x.ok && x.reqs.length === x.e.requests && x.reqs.at(-1).status === 429 && x.unchanged && /Nothing was added to the graph/.test(x.r.text) && /try again later/.test(x.r.text) && /about 2 minutes/.test(x.r.text), `${x.reqs.length} ${x.r.text.slice(0, 300)}`);
    const again = await search(x.e.hash);
    check('…the address is still not in the graph (none of its 50 fetched transfers went in), and the lookup can be tried again', again.view === 'not-found' && !!$('[data-action="live-lookup"]', again.el));
  });
  await step('network', async () => {
    const x = await failing('NEWNET', { view: 'live-error', kind: 'network', text: /could not be reached/ });
    // The page makes 2 requests; when the server drops a reused keep-alive
    // connection, the browser's network stack may resend that GET once by
    // itself, so the server can log the dropped URL twice.
    const urls = new Set(x.reqs.map((r) => r.path));
    facts.networkFailureServerHits = x.reqs.length;
    check('a network failure: stops after 2 requests, says so, nothing added', x.ok && urls.size === x.e.requests && /After 2 requests/.test(x.r.text) && x.unchanged && /Nothing was added/.test(x.r.text), `${x.reqs.length} hits, ${urls.size} URLs: ${x.r.text.slice(0, 160)}`);
  });
  await step('stop', async () => {
    const e = fx.NEWSTOP;
    const before = counts();
    const r = await search(e.hash);
    const n0 = (await log()).length;
    $('[data-action="live-lookup"]', r.el).click();
    await waitFor(async () => (await since(n0)).length === 2, { what: 'two requests', timeout: 10000 });
    await waitFor(() => /waiting/.test($('.live-count')?.textContent ?? ''), { what: 'the wait', timeout: 5000 });
    $('[data-action="live-stop"]').click();
    await waitFor(() => $('#inspector').dataset.view === 'live-error', { what: 'stopped', timeout: 5000 });
    await sleep(1000);
    const res = readPanel();
    check('"Stop the lookup": it stops, says nothing was added, and sends nothing more', res.kind === 'aborted' && /You stopped it after 2 requests/.test(res.text) && (await since(n0)).length === 2 && eq(counts(), before), res.text.slice(0, 200));
  });

  // ---------------------------------------------------------------- engine restart: live additions are replayed
  await step('restart', async () => {
    const before = counts();
    const s0 = await db.stats();
    const replays = db.client.liveLog.length;
    const hang = db.client.call('__hang', { ms: 6000 }, { timeoutMs: 300 }).catch((e) => e);
    await waitFor(() => !$('#engine-status').hidden && /restarting/.test($('#engine-status-text').textContent), { timeout: 10000, what: 'restart banner' });
    await hang;
    await waitFor(() => /loaded again/.test($('#engine-status-text').textContent), { timeout: 90000, what: 'reloaded banner' });
    const banner = $('#engine-status-text').textContent;
    await waitFor(() => num('addresses') === before.addresses, { timeout: 5000, what: 'snapshot facts after restart' }).catch(() => {});
    const s1 = await db.stats();
    check(`after a forced engine restart the ${replays} live rounds are replayed and the page says so`, db.client.restarts >= 2 && db.client.lastRestart?.liveReplayed === replays && /live additions added back/.test(banner), banner);
    check('…the graph and the snapshot facts are what they were before the restart', s1.addresses === s0.addresses && s1.flows === s0.flows && s1.hubs === s0.hubs && eq(counts(), before), { s0: [s0.addresses, s0.flows], s1: [s1.addresses, s1.flows], before, after: counts() });
    await search(fx.NEW1.hash);
    const r1 = await findRoute(fx.NEW1.path);
    const start1 = (await graph()).nodes.find((n) => n.start);
    await search(fx.NEW2.hash);
    const r2 = await findRoute(fx.NEW2.path);
    const eLabels = (await q('MATCH (a:Address {hash: $h}) RETURN labels(a) AS l', { h: fx.E.hash }))[0].l;
    check('…routes through live data are found again (NEW1 2 hops, NEW2 3 hops), with their live marks; E is still a :Hub',
      !!r1 && !!r2 && start1?.live === 'read' && eq([...eLabels].sort(), ['Address', 'Hub']), [r1?.dir, r2?.dir, eLabels]);
  });

  // ---------------------------------------------------------------- wording, with every live state drawn at least once
  await step('wording', async () => {
    const own = document.body.cloneNode(true);
    for (const el of own.querySelectorAll('[hidden], script, .name, .data-label, .suggestion-label, td, pre, code, textarea')) el.remove();
    const banned = own.textContent.match(/\b(risk scores?|risk ratings?|ratings?|tainted|dirty|criminal|suspicious)\b/gi);
    check('no banned wording in the page\'s own text after the live lookups', !banned, banned?.join(', ') ?? '');
    check('"About the data" explains live lookup in plain words', /reads only that address's own largest transfers/.test($('#about-live')?.textContent ?? '') && /same thresholds as the snapshot/.test($('#about-live').textContent) && /this session only/.test($('#about-live').textContent) && /Snapshot facts above change/.test($('#about-live').textContent));
  });

  return { checks, facts };
}

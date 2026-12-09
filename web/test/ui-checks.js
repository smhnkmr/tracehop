// UI checks for index.html, run inside the real page by test/run-browser-test.mjs
// (--suite ui) through the DevTools protocol:
//   import('./test/ui-checks.js').then((m) => m.runUiChecks({ mode: 'synthetic' }))
// They drive the page the way a person would (type, click, read the DOM) and
// compare what is shown with test-data/synthetic-expected.json. Console errors
// are collected by the runner, not here.
//
// mode 'synthetic': the full set, against the planted scenarios.
// mode 'real': the page loaded data/snapshot.json; checks the header against
//   the file itself and runs each example button.

import * as db from '../src/db.js'; // the page's own client: same module URL, same instance

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 20000, interval = 20, what = 'condition' } = {}) {
  const end = performance.now() + timeout;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(interval);
  }
}

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const nodesEq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function readResult() {
  const r = $('#results .result');
  if (!r) return { status: null, paths: [] };
  return {
    status: r.dataset.status,
    heading: $('h2', r)?.textContent ?? '',
    text: r.textContent,
    notices: $$('[data-notice]', r).map((n) => n.dataset.notice),
    paths: $$('.path', r).map((p) => ({
      hops: Number(p.dataset.hops),
      nodes: $$('.station', p).map((s) => s.dataset.hash),
      hopItems: $$('.hop', p).length,
      flowsPerHop: $$('.hop', p).map((h) => $$('.flow', h).length),
      timeOrdered: p.dataset.timeOrdered,
      timeOrderText: $('.time-order', p)?.textContent ?? '',
    })),
    compare: Object.fromEntries($$('.compare-btn', r).map((b) => [b.dataset.direction, Number(b.dataset.hops)])),
    cypher: $$('.answered pre.code', r).map((p) => p.textContent),
  };
}

/** Waits until a new result has been rendered and the page is idle. */
async function nextResult(before, what) {
  await waitFor(() => $('#results').dataset.run !== before && !$('#results').hasAttribute('aria-busy'), { what: `result of ${what}` });
  return readResult();
}

async function setOptions({ direction = 'either', hops = 4, ordered = false } = {}) {
  const radio = $(`#search-form input[name="direction"][value="${direction}"]`);
  if (!radio.checked) radio.click(); // a real click: fires change, the page enables or disables the time-order box
  const sel = $('#hops');
  if (sel.value !== String(hops)) { sel.value = String(hops); sel.dispatchEvent(new Event('change', { bubbles: true })); }
  const box = $('#ordered');
  if (box.checked !== ordered && !box.disabled) box.click();
}

async function search(text, opts) {
  await setOptions(opts);
  const q = $('#q');
  q.value = text;
  q.dispatchEvent(new Event('input', { bubbles: true }));
  const before = $('#results').dataset.run;
  $('#search-btn').click();
  return nextResult(before, text);
}

async function click(el, what) {
  const before = $('#results').dataset.run;
  el.click();
  return nextResult(before, what);
}

// ------------------------------------------------------------------ graph helpers
// ui/graph.js is the page's own module (same URL, same instance): graphState()
// returns what the canvas draws as plain data, graphPoint(id) where it is.

const G = () => import('../ui/graph.js');

/** Waits until the current result's graph has drawn (at least `minDraws` times). */
async function graphDrawn(minDraws = 1) {
  const g = await G();
  await waitFor(() => {
    const el = $('#results .gx');
    return el && ['ready', 'error'].includes(el.dataset.graph) && Number(el.dataset.draws) >= minDraws;
  }, { what: 'the graph to draw' });
  return g.graphState();
}

/** A real click on the canvas, at the element's position: mousedown and mouseup, as Cytoscape reads them. */
async function canvasClick(id) {
  const g = await G();
  // let any scroll event reach Cytoscape first: it caches where its canvas is on screen
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const p = g.graphPoint(id);
  if (!p) throw new Error(`nothing drawn with id ${id}`);
  const target = $('#results .gx-cy canvas:last-of-type') ?? $('#results .gx-cy');
  const o = { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, button: 0, view: window };
  target.dispatchEvent(new MouseEvent('mousedown', { ...o, buttons: 1 }));
  target.dispatchEvent(new MouseEvent('mouseup', { ...o, buttons: 0 }));
  await sleep(30);
  return g.graphState();
}

/** Presses a button in the graph section and waits for the drawing to change. */
async function graphPress(btn) {
  const draws = Number($('#results .gx').dataset.draws);
  btn.click();
  return graphDrawn(draws + 1);
}

/** The union of returned paths: every address, and every (from, to) pair with the flow ids on it. */
function unionOf(paths) {
  const nodes = new Set();
  const arrows = new Map();
  for (const p of paths) {
    for (const n of p.nodes) nodes.add(n.hash);
    for (const s of p.steps) {
      for (const f of s.flows) {
        const k = `${f.from}>${f.to}`;
        if (!arrows.has(k)) arrows.set(k, { ids: new Set(), usd: 0 });
        const a = arrows.get(k);
        if (!a.ids.has(f.id)) { a.ids.add(f.id); a.usd += f.usd; }
      }
    }
  }
  return { nodes: [...nodes].sort(), arrows };
}

/**
 * Compares the drawing with the paths Relate returns for the same search (the
 * page's own client, same options): addresses, arrows, flows per arrow, and
 * the direction of every flow. Returns a list of problems (empty when equal).
 */
function graphMismatch(s, res) {
  const want = unionOf(res.paths);
  const bad = [];
  const drawnNodes = s.nodes.map((n) => n.hash).sort();
  if (JSON.stringify(drawnNodes) !== JSON.stringify(want.nodes)) bad.push(`addresses: drawn ${drawnNodes.length}, returned ${want.nodes.length}`);
  if (new Set(drawnNodes).size !== drawnNodes.length) bad.push('an address is drawn twice');
  const drawnArrows = s.edges.map((e) => `${e.from}>${e.to}`).sort();
  if (JSON.stringify(drawnArrows) !== JSON.stringify([...want.arrows.keys()].sort())) bad.push(`arrows: drawn ${drawnArrows.join(',').replace(/0x(\w{4})\w+(\w{4})/g, '$1..$2')} vs returned ${[...want.arrows.keys()].join(',').replace(/0x(\w{4})\w+(\w{4})/g, '$1..$2')}`);
  for (const e of s.edges) {
    const w = want.arrows.get(`${e.from}>${e.to}`);
    if (!w) continue;
    if (JSON.stringify([...e.flows].sort()) !== JSON.stringify([...w.ids].sort())) bad.push(`flows on ${e.from.slice(0, 6)}>${e.to.slice(0, 6)}`);
    if (!e.flows.every((id) => id.startsWith(`${e.from}-${e.to}-`))) bad.push(`direction of ${e.from.slice(0, 6)}>${e.to.slice(0, 6)}`);
    if (Math.abs(e.usd - w.usd) > 0.01) bad.push(`USD on ${e.from.slice(0, 6)}>${e.to.slice(0, 6)}`);
    if (e.kind !== 'path') bad.push(`arrow ${e.from.slice(0, 6)}>${e.to.slice(0, 6)} is drawn as ${e.kind}`);
  }
  if (s.nodes.some((n) => n.kind !== 'path')) bad.push('an address outside the paths is drawn');
  return bad;
}

// The graph on the real snapshot, for four addresses picked for their shapes.
const REAL = {
  flagged: '0x4f47bc496083c727c5fbe3ce9cdf2b0f6496270c', // on the list; four-hop paths with mixed directions
  oneHop: '0x18b0093664d1eb4b4f795f42053b038bfee89634', // one hop either way, two paths
  twoHop: '0x1195775cb9c7f8981d86f9b5d93ac5ff5d03bd22', // two hops either way (a shared address), four hops received from
  control: '0x94182a29f2c3d28435b32c3898fba7f498ff13a4', // a control address, no path
};

async function realGraphChecks({ check, step, facts }) {
  const g = await G();
  const along = (s, n) => (s.orientation === 'top-to-bottom' ? n.y : n.x);
  const pos = (s) => Object.fromEntries(s.nodes.map((n) => [n.hash, along(s, n)]));
  const shapes = {};
  await step('real: graph content', async () => {
    const cases = [
      ['flagged', REAL.flagged, {}], ['oneHop', REAL.oneHop, {}], ['twoHop', REAL.twoHop, {}], ['twoHopReceived', REAL.twoHop, { direction: 'received' }],
    ];
    const bad = [], overlaps = [];
    for (const [key, hash, o] of cases) {
      const r = await search(hash, o);
      const s = await graphDrawn();
      const res = await db.pathsToFlagged(hash, { direction: o.direction ?? 'either', maxHops: 4, k: 3 });
      const m = graphMismatch(s, res);
      if (m.length) bad.push(`${key}: ${m.join('; ')}`);
      if (s.overlaps.length) overlaps.push(`${key}: ${s.overlaps.slice(0, 3).join('; ')}`);
      shapes[key] = { r, s, res };
    }
    facts.graphReal = Object.fromEntries(Object.entries(shapes).map(([k, x]) => [k, { paths: x.res.paths.map((p) => p.hops), addresses: x.s.nodes.length, arrows: x.s.edges.length, zoom: Math.round(x.s.zoom * 100) / 100, canvas: x.s.size }]));
    check('real: for the four searches the drawn addresses and arrows equal the union of the paths Relate returned, with every arrow pointing the way its money moved', bad.length === 0, bad.slice(0, 4).join(' | '));
    check('real: no label overlaps another label or an address marker in these drawings', overlaps.length === 0, overlaps.slice(0, 3).join(' | '));

    const f = shapes.flagged;
    if (f) {
      const p = pos(f.s);
      const toward = f.s.edges.filter((e) => p[e.to] < p[e.from]).length, away = f.s.edges.filter((e) => p[e.to] > p[e.from]).length;
      check('real: 0x4f47…270c, on the list itself: drawn as the searched address and a red square, two four-hop paths (9 addresses, 8 arrows), with arrows pointing both toward and away from it',
        f.res.paths.length === 2 && f.res.paths.every((x) => x.hops === 4) && f.s.nodes.length === 9 && f.s.edges.length === 8
        && f.s.nodes.find((n) => n.start)?.role === 'flagged' && toward > 0 && away > 0, { toward, away });
    }
    const o = shapes.oneHop;
    if (o) {
      const p = pos(o.s);
      const ends = o.s.nodes.filter((n) => n.role === 'flagged');
      check('real: 0x18b0…9634: two paths, one hop and two hops (4 addresses, 3 arrows); both addresses on the list at the far end',
        nodesEq(o.res.paths.map((x) => x.hops), [1, 2]) && o.s.nodes.length === 4 && o.s.edges.length === 3 && ends.length === 2 && ends.every((n) => p[n.hash] === Math.max(...Object.values(p))), o.res.paths.map((x) => x.hops));
    }
    const t = shapes.twoHop;
    if (t) {
      const shared = t.res.paths[0].nodes.slice(1, -1).map((n) => n.hash).filter((h) => t.res.paths[1]?.nodes.some((n) => n.hash === h));
      const two = t.s.edges.filter((e) => e.from === REAL.twoHop || e.to === REAL.twoHop);
      check('real: 0x1195…bd22 either way: two paths through one shared address, drawn once; money moved both ways on the first hop, so two arrows',
        nodesEq(t.res.paths.map((x) => x.hops), [2, 4]) && shared.length === 1 && t.s.nodes.filter((n) => n.hash === shared[0]).length === 1 && t.s.nodes.length === 6
        && two.length === 2 && two.every((e) => e.from === shared[0] || e.to === shared[0]) && two[0].from === two[1].to, { shared: shared.map((h) => h.slice(0, 8)), arrows: two.length });
    }
    const rc = shapes.twoHopReceived;
    if (rc) {
      const p = pos(rc.s);
      check('real: 0x1195…bd22 received from: one four-hop path, every arrow pointing toward the searched address',
        rc.res.paths.length === 1 && rc.res.paths[0].hops === 4 && rc.s.nodes.length === 5 && rc.s.edges.length === 4 && rc.s.edges.every((e) => p[e.to] < p[e.from]), rc.s.edges.length);
    }
  });

  await step('real: graph interaction', async () => {
    const r = await search(REAL.flagged);
    let s = await graphDrawn();
    const p0 = r.paths[0].nodes;
    const third = s.edges.find((e) => e.refs.some(([p, hop]) => p === 0 && hop === 2));
    const id = `${third?.from}>${third?.to}`;
    s = await canvasClick(id);
    const linked = $$('#results .hop.is-linked');
    check('real: clicking an arrow highlights the matching hop (path 1, hop 3) in the list', linked.length === 1 && linked[0] === $('#results .path[data-path-index="0"] .hop[data-hop="3"]') && s.edges.find((e) => `${e.from}>${e.to}` === id)?.selected, linked.length);
    window.scrollTo({ top: 0, behavior: 'instant' });
    const before = s.nodes.length;
    s = await canvasClick(p0[1]);
    s = await graphPress($('#results .gx-card [data-gx="counterparties"]'));
    const ctx = s.nodes.filter((n) => n.kind === 'context');
    check('real: "Show its counterparties" on an address of the path adds its largest counterparties as context, without overlapping labels',
      ctx.length > 0 && ctx.every((n) => n.contextOf === p0[1]) && s.nodes.length === before + ctx.length && s.overlaps.length === 0, { added: ctx.length, overlaps: s.overlaps.slice(0, 2) });
    s = await graphPress($('#results .gx [data-gx="reset"]'));
    check('real: "Reset view" takes them away again', s.nodes.length === before, s.nodes.length);

    await search(REAL.oneHop);
    s = await graphDrawn();
    s = await graphPress($('#results .gx [data-show="1"]'));
    check('real: 0x18b0…9634, "Path 2" alone: 3 addresses, 2 arrows', s.nodes.length === 3 && s.edges.length === 2 && /^Graph of path 2 of 2/.test(s.summary), s.summary);

    const nr = await search(REAL.control);
    s = await graphDrawn();
    const nb = await db.neighbourhood(REAL.control, { limit: 8 });
    check('real: the control address 0x9418…13a4 has no path, and the graph shows it with its eight largest counterparties',
      nr.status === 'none' && s.mode === 'around' && s.nodes.length === 1 + nb.counterparties.length && nb.counterparties.length === 8
      && nodesEq(s.nodes.map((n) => n.hash).sort(), [REAL.control, ...nb.counterparties.map((c) => c.address.hash)].sort()) && s.overlaps.length === 0, s.summary);
  });
}

export async function runUiChecks({ mode = 'synthetic' } = {}) {
  const checks = [];
  const facts = {};
  const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }); };
  const step = async (name, fn) => { try { await fn(); } catch (e) { check(name, false, `threw: ${e?.message ?? e}`); } };
  const t0 = performance.now();

  await waitFor(() => ['ready', 'failed'].includes(document.body.dataset.state), { timeout: 180000, what: 'the page to load' });
  facts.loadedMs = Math.round(performance.now() - t0);
  check('page loads the snapshot and reaches "ready"', document.body.dataset.state === 'ready', $('#load-error')?.textContent ?? '');
  if (document.body.dataset.state !== 'ready') return { checks, facts };

  const snapshotUrl = mode === 'real' ? 'data/snapshot.json' : 'test-data/synthetic-snapshot.json';
  const snapshot = await fetch(snapshotUrl).then((r) => r.json());
  const stat = (k) => $(`[data-stat="${k}"]`);
  const num = (k) => Number((stat(k)?.textContent ?? '').replace(/[^0-9]/g, ''));

  // ---------------------------------------------------------------- header
  await step('header', async () => {
    const want = { addresses: snapshot.addresses.length, flows: snapshot.flows.length, flagged: snapshot.addresses.filter((a) => a.flagged).length };
    const got = { addresses: num('addresses'), flows: num('flows'), flagged: num('flagged') };
    check('header counts (addresses, flows, flagged) match the snapshot file', JSON.stringify(got) === JSON.stringify(want), { got, want });
    const sd = stat('snapshot-date'), ld = stat('list-date');
    check('header shows the snapshot date and the sanctions list date from meta',
      sd?.getAttribute('datetime') === snapshot.meta.generatedAt && ld?.getAttribute('datetime') === snapshot.meta.sanctions.listUpdatedAt
      && sd.textContent.includes(snapshot.meta.generatedAt.slice(0, 4)) && ld.textContent.includes(snapshot.meta.sanctions.listUpdatedAt.slice(0, 4)),
      `${sd?.textContent} / ${ld?.textContent}`);
    const banner = !$('#banner-synthetic').hidden;
    check(mode === 'real' ? 'no synthetic-data banner on the real snapshot' : 'synthetic-data banner is visible', mode === 'real' ? !banner : banner);
    facts.header = $('#loaded').textContent.replace(/\s+/g, ' ').trim();
  });

  // ---------------------------------------------------------------- examples
  await step('examples', async () => {
    const one = $('[data-example="one-hop"]'), multi = $('[data-example="multi-hop"]'), ctl = $('[data-example="control"]');
    check('three example buttons were picked from the loaded graph', !!(one && multi && ctl), $$('[data-example]').map((b) => b.dataset.example).join(', '));
    facts.examples = {};
    if (one) {
      await setOptions({ direction: 'sent', hops: 2 }); // the example must reset these
      const r = await click(one, 'one-hop example');
      facts.examples.oneHop = { hash: one.dataset.hash, hops: r.paths.map((p) => p.hops), compare: r.compare };
      check('example "one hop": a path of one hop, starting at the example address',
        r.status === 'paths' && r.paths[0]?.hops === 1 && r.paths[0].nodes[0] === one.dataset.hash
        && $('#search-form').elements.direction.value === 'either' && $('#hops').value === '4', r.paths.map((p) => p.hops));
    }
    if (multi) {
      const r = await click(multi, 'multi-hop example');
      facts.examples.multiHop = { hash: multi.dataset.hash, hops: r.paths.map((p) => p.hops), compare: r.compare };
      check('example "hops away": nearest path has the advertised hop count (2 or more)',
        r.status === 'paths' && r.paths[0]?.hops >= 2 && r.paths[0].hops === Number(multi.dataset.hops) && r.paths[0].nodes.length === r.paths[0].hops + 1, r.paths.map((p) => p.hops));
    }
    if (ctl) {
      const r = await click(ctl, 'control example');
      facts.examples.control = { hash: ctl.dataset.hash, status: r.status, compare: r.compare };
      check('example "control": no path, and the page says "No path in this snapshot"', r.status === 'none' && /No path in this snapshot/.test(r.heading) && r.notices.includes('control'), r.heading);
    }
  });

  // ---------------------------------------------------------------- wording
  await step('wording', async () => {
    const text = document.body.innerText;
    // Our own words only: third-party explorer labels, table cells and code are data.
    const own = document.body.cloneNode(true);
    for (const el of own.querySelectorAll('[hidden], script, .name, .data-label, .path-target-label, .suggestion-label, td, pre, code, textarea')) el.remove();
    const banned = own.textContent.match(/\b(risk scores?|risk ratings?|ratings?|tainted|dirty|criminal|suspicious)\b/gi);
    check('no banned wording in the page\'s own text (no score, rating, "tainted", "dirty", "criminal", "suspicious")', !banned, banned?.join(', ') ?? '');
    check('the page says a path is not proof, and nearness is not evidence of wrongdoing',
      /could have moved along that route, not that they did/.test(text) && /not evidence of wrongdoing/.test(text));
    check('the list is called the US Treasury (OFAC) sanctions list', /US Treasury \(OFAC\) sanctions list/.test(text));
    check('"What this does and does not show" is rendered from meta.limitations',
      $('#about-title')?.tagName === 'H2' && $$('.limits li').length === (snapshot.meta.limitations ?? []).length && $$('.limits li').length > 0, `${$$('.limits li').length} items`);
  });

  if (mode === 'real') {
    await step('real: flagged and hub states', async () => {
      // a flagged address with no flows, and a flagged hub, chosen from the file
      const deg = new Map();
      for (const f of snapshot.flows) { deg.set(f.from, (deg.get(f.from) ?? 0) + 1); deg.set(f.to, (deg.get(f.to) ?? 0) + 1); }
      const lonely = snapshot.addresses.find((a) => a.flagged && !deg.get(a.hash));
      if (lonely) {
        const r = await search(lonely.hash);
        check('real: a flagged address with no flows says so', r.notices.includes('flagged') && r.notices.includes('no-flows') && r.status === 'none', r.notices);
      }
      const hub = snapshot.addresses.find((a) => a.hub && !a.flagged && deg.get(a.hash) > 3);
      if (hub) {
        const r = await search(hub.hash);
        check('real: a hub shows the hub notice', r.notices.includes('hub'), r.notices);
      }
    });
    await step('real: method text and numbers', async () => {
      const byReason = {};
      for (const a of snapshot.addresses) if (a.hub) byReason[a.hubReason] = (byReason[a.hubReason] ?? 0) + 1;
      const about = $('#about').textContent;
      const fmt = (n) => n.toLocaleString('en-US');
      check('real: the method text gives the hub counts by reason, counted by Relate',
        about.includes(`${fmt(byReason['exchange-label'] ?? 0)} labelled exchanges`) && about.includes(`${fmt(byReason.contract ?? 0)} contracts`) && about.includes(`${fmt(byReason['high-activity'] ?? 0)} very active`), byReason);
      // The largest flow in the file, as its sender's neighbours panel shows it
      // (opened from the result header, which every result has).
      const big = snapshot.flows.reduce((m, f) => (f.usd > m.usd ? f : m));
      await search(big.from);
      $('#results .result-head [data-neighbours]').click();
      await waitFor(() => $('#neighbours .nbr[data-hash]')?.dataset.hash === big.from, { what: 'neighbours of the largest sender' });
      const want = `Sent ${new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(big.amount)} ${big.asset}`;
      facts.largestFlow = { from: big.from, amount: big.amount, asset: big.asset, usd: big.usd, shown: want };
      check(`real: the largest flow is written out in full ("${want}")`, $('#neighbours').textContent.includes(want));
      // and the small end, the crawl's own thresholds
      const F = await import('../ui/format.js');
      const small = [F.amount(snapshot.meta.rules.minEth, 'ETH'), F.amount(snapshot.meta.rules.minStable, 'USDT'), F.amount(60123.456, 'ETH'), F.usd(0.4)];
      check('real: amounts at the thresholds and at size read plainly', JSON.stringify(small) === JSON.stringify(['0.05 ETH', '100 USDT', '60,123.46 ETH', 'under $1']), small);
    });
    await step('real: no third-party tags and no accusation words in what is shown', async () => {
      // the label policy (SNAPSHOT_FORMAT.md): the file itself, then what a few results draw from it
      const RULE3 = ['launder', 'compromis', 'hack', 'exploit', 'scam', 'phish', 'stolen', 'theft', 'thief', 'heist', 'drain', 'fraud', 'attacker', 'rug', 'sanction', 'ofac', 'blocked'];
      const ownWords = new Set(['sanction', 'ofac', 'blocked']); // the page's own text says "sanctions list" and "OFAC"
      const hubLabels = new Set(snapshot.addresses.filter((a) => a.hub && a.label).map((a) => a.label));
      check('real: the snapshot file has no tags, and a label only on hubs', snapshot.addresses.every((a) => Array.isArray(a.tags) && a.tags.length === 0 && (a.label === null || a.hub)), '');
      check('real: no label in the file contains a word of the policy or ends with .eth', snapshot.addresses.every((a) => a.label === null || (!RULE3.some((w) => a.label.toLowerCase().includes(w)) && !a.label.toLowerCase().trim().endsWith('.eth'))), '');
      const deg = new Map();
      for (const f of snapshot.flows) { deg.set(f.from, (deg.get(f.from) ?? 0) + 1); deg.set(f.to, (deg.get(f.to) ?? 0) + 1); }
      const picks = [
        snapshot.addresses.find((a) => a.hop === 2 && !a.hub && !a.flagged && deg.get(a.hash) > 2),
        snapshot.addresses.find((a) => a.hop === 1 && !a.hub && !a.flagged && deg.get(a.hash) > 2),
        snapshot.addresses.find((a) => a.flagged && deg.get(a.hash) > 2),
        snapshot.addresses.find((a) => a.hub && !a.flagged && deg.get(a.hash) > 3),
      ].filter(Boolean);
      const seen = { pages: 0, names: [], hits: [] };
      for (const a of picks) {
        const r = await search(a.hash);
        const nb = $('#results .result-head [data-neighbours]');
        if (nb) { nb.click(); await waitFor(() => $('#neighbours .nbr[data-hash]')?.dataset.hash === a.hash, { what: `neighbours of ${a.hash}` }); }
        const page = document.body.innerText.toLowerCase().replaceAll('hackathon', ''); // the page's own footer says "hackathon entry"
        for (const w of RULE3) if (!ownWords.has(w) && page.includes(w)) seen.hits.push(`${w} in page for ${a.hash.slice(0, 10)}`);
        for (const el of $$('.name, .data-label, .path-target-label, .suggestion-label')) {
          const t = el.textContent.trim();
          seen.names.push(t);
          if (RULE3.some((w) => t.toLowerCase().includes(w)) || t.toLowerCase().endsWith('.eth')) seen.hits.push(`name "${t}"`);
        }
        seen.pages++;
        if (r.status === 'invalid') seen.hits.push(`search failed for ${a.hash}`);
      }
      facts.noAccusations = { pages: seen.pages, nameElements: seen.names.length };
      check(`real: ${seen.pages} results (a hop-2 and a hop-1 address, a flagged one, a hub), with their neighbours panels, contain no word of the policy that comes from data`, seen.pages >= 3 && seen.hits.length === 0, seen.hits.slice(0, 5).join(' | '));
      check('real: every name shown in those results is a hub name from the file', seen.names.every((n) => hubLabels.has(n)), seen.names.filter((n) => !hubLabels.has(n)).slice(0, 5).join(' | '));
      const plain = picks.filter((a) => !a.hub && !a.flagged);
      for (const a of plain) {
        await search(a.hash);
        check(`real: the non-hub address ${a.hash.slice(0, 10)} is drawn without a name`, !$('#results .path .station[data-kind="start"] .name'), '');
      }
    });
    await realGraphChecks({ check, step, facts });
    return { checks, facts };
  }

  // ================================================================ synthetic only
  const expected = await fetch('test-data/synthetic-expected.json').then((r) => r.json());
  const P = expected.hashes;
  const nodesEq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  await step('one hop', async () => {
    const r = await search(P.P1);
    check('planted one hop (S1): one path P1 > F1, one hop, two assets on the hop',
      r.status === 'paths' && r.heading === 'Path found' && r.paths.length === 1 && r.paths[0].hops === 1 && r.paths[0].hopItems === 1
      && nodesEq(r.paths[0].nodes, [P.P1, P.F1]) && nodesEq(r.paths[0].flowsPerHop, [2]), r.paths);
    check('the flagged end of a path is labelled in words', /On the OFAC sanctions list/.test($('.path .station[data-kind="end"]')?.textContent ?? ''));
    check('the URL hash records the search', new URLSearchParams(location.hash.slice(1)).get('address') === P.P1, location.hash);
  });

  await step('multi hop', async () => {
    const r = await search(P.P2);
    check('planted two hops (S2): P2 > M2 > F2 with 3 and 1 flows per hop',
      r.paths.length === 1 && r.paths[0].hops === 2 && nodesEq(r.paths[0].nodes, [P.P2, P.M2, P.F2]) && nodesEq(r.paths[0].flowsPerHop, [3, 1]), r.paths);
    const r9 = await search(P.P9);
    const c9 = expected.cases.find((c) => c.name === 'S9 k=3 ordering');
    check('planted S9: three paths of 1, 2 and 3 hops, in order, nodes as planted',
      r9.paths.length === 3 && c9.paths.every((e, i) => nodesEq(r9.paths[i]?.nodes, e.nodes)) && nodesEq(r9.paths.map((p) => p.hops), [1, 2, 3]), r9.paths.map((p) => p.nodes.length));
    const r10 = await search(P.P10, { hops: 5 });
    check('planted five hops (S10) at a hop limit of 5: P10 > L1 > L2 > L3 > L4 > F10',
      r10.paths.length === 1 && r10.paths[0].hops === 5 && nodesEq(r10.paths[0].nodes, [P.P10, P.L1, P.L2, P.L3, P.L4, P.F10]), r10.paths);
    const r10b = await search(P.P10, { hops: 4 });
    check('planted five hops (S10) at a hop limit of 4: no path', r10b.status === 'none' && /No path in this snapshot/.test(r10b.heading), r10b.heading);
  });

  await step('control', async () => {
    const r = await search(P.C1);
    check('control C1: "No path in this snapshot" and the control notice', r.status === 'none' && r.heading === 'No path in this snapshot' && r.notices.includes('control') && r.paths.length === 0, r.heading);
  });

  await step('hub shortcut', async () => {
    const r = await search(P.P4);
    check('hub shortcut (S4): the 3-hop route P4 > A4 > B4 > F4 is shown, not the 2-hop route through a hub',
      r.paths.length === 1 && r.paths[0].hops === 3 && nodesEq(r.paths[0].nodes, [P.P4, P.A4, P.B4, P.F4]), r.paths);
    const hubHashes = new Set(Object.values(expected.hubs));
    check('no station inside a path is a hub', $$('.path .station[data-kind="mid"]').every((s) => !hubHashes.has(s.dataset.hash) && s.dataset.role !== 'hub'));
  });

  await step('directed cases', async () => {
    const bad = [];
    let n = 0;
    for (const c of expected.cases.filter((x) => x.k === 3)) {
      const r = await search(c.address, { direction: c.direction, hops: c.maxHops ?? 4, ordered: !!c.requireTimeOrder });
      n++;
      const got = r.paths.map((p) => p.nodes);
      if (!nodesEq(got, c.paths.map((p) => p.nodes))) bad.push(`${c.name}: got ${got.length} paths ${JSON.stringify(got.map((g) => g.length))}`);
      c.paths.forEach((e, i) => {
        if ('timeOrdered' in e && r.paths[i] && r.paths[i].timeOrdered !== String(e.timeOrdered)) bad.push(`${c.name}: timeOrdered ${r.paths[i].timeOrdered} != ${e.timeOrdered}`);
      });
      if (!c.paths.length && r.status !== 'none') bad.push(`${c.name}: expected the no-path state, got ${r.status}`);
    }
    check(`every planted case with k=3 (${n} searches through the form, all three directions, time order on and off) shows the expected paths in the DOM`, bad.length === 0, bad.slice(0, 5).join(' | '));

    const s = await search(P.P5, { direction: 'sent' });
    const rc = await search(P.P5, { direction: 'received' });
    check('direction changes the result where expected (S5): sent P5 > X5 > F5b, received P5 > F5a',
      nodesEq(s.paths[0]?.nodes, [P.P5, P.X5, P.F5b]) && nodesEq(rc.paths[0]?.nodes, [P.P5, P.F5a]) && s.paths.length === 1 && rc.paths.length === 1);
    const s1 = await search(P.P1, { direction: 'received' });
    check('direction removes the path where expected (S1 received): no path', s1.status === 'none');
    check('the direction comparison shows the nearest path each way (S1: either 1, received none, sent 1)', s1.compare.either === 1 && s1.compare.received === 0 && s1.compare.sent === 1, s1.compare);
    const switched = await click($('.compare-btn[data-direction="sent"]'), 'switch to sent');
    check('a direction comparison button switches the search to that direction', switched.status === 'paths' && $('#search-form').elements.direction.value === 'sent');
    const o = await search(P.P11, { direction: 'sent', ordered: true });
    check('time order on (S11 sent): the longer in-order route P11 > Y11 > Z11 > F11, described as "In time order"',
      nodesEq(o.paths[0]?.nodes, [P.P11, P.Y11, P.Z11, P.F11]) && /^In time order\./.test(o.paths[0].timeOrderText), o.paths[0]?.timeOrderText);
    const o2 = await search(P.P11, { direction: 'sent', ordered: false });
    check('time order off (S11 sent): the shorter route, described as "Not in time order"', o2.paths[0]?.hops === 2 && /^Not in time order\./.test(o2.paths[0].timeOrderText), o2.paths[0]?.timeOrderText);
    const m = await search(P.P6);
    check('mixed directions (S6 either) are described in words', /^Mixed directions\./.test(m.paths[0]?.timeOrderText ?? ''), m.paths[0]?.timeOrderText);
    await setOptions({ direction: 'either' });
    const boxEither = $('#ordered').disabled;
    await setOptions({ direction: 'received' });
    const boxReceived = $('#ordered').disabled;
    check('"only paths in time order" is available only for Received from and Sent to', boxEither && !boxReceived);
    await setOptions({ direction: 'either' });
  });

  await step('edge states', async () => {
    const nf = await search('0x' + '12'.repeat(20));
    check('an address not in the snapshot gets its own message', nf.status === 'not-found' && /Not in this snapshot/.test(nf.heading), nf.heading);
    const bad = await search('hello');
    check('text that is not an address and matches no label is explained', bad.status === 'invalid' && /Not an Ethereum address/.test(bad.heading), bad.heading);
    const fl = await search(P.F1);
    check('a flagged address says it is on the list', fl.notices.includes('flagged'), fl.notices);
    const hub = await search(expected.hubs.HUB_A);
    check('a hub says it is a hub', hub.notices.includes('hub'), hub.notices);
    // label policy: the source data names non-hubs and tags many addresses; the page shows none of it, but still names a hub
    const srcNames = [...new Set(snapshot.addresses.filter((a) => a.label && !a.hub).map((a) => a.label))];
    const srcTags = [...new Set(snapshot.addresses.flatMap((a) => a.tags ?? []))];
    const plain = await search(P.P9);
    $('#results .result-head [data-neighbours]').click();
    await waitFor(() => $('#neighbours .nbr[data-hash]')?.dataset.hash === P.P9, { what: 'neighbours of P9' });
    const shown = document.body.innerText + ' ' + document.body.textContent;
    check('label policy: the source data has non-hub names and tags (so the next check means something)', srcNames.includes('planted P9') && srcTags.includes('synthetic-planted') && srcTags.includes('OFAC (synthetic)'), `${srcNames.length} names, ${srcTags.length} tags`);
    check('label policy: an address whose source data has a label but is not a hub shows no name anywhere: not in its result, its path, or its neighbours', plain.status === 'paths' && !$('#results .name') && !$('#neighbours .name') && !srcNames.some((n) => shown.includes(n)) && !srcTags.some((t) => shown.includes(t)), srcNames.filter((n) => shown.includes(n)).join());
    const hubRes = await search(expected.hubs.HUB_A);
    const hubSrc = snapshot.addresses.find((a) => a.hash === expected.hubs.HUB_A);
    check('label policy: a hub still shows its exchange name', !!hubSrc.label && $('#results .station[data-kind="start"] .name')?.textContent === hubSrc.label && hubRes.notices.includes('hub'), hubSrc.label);
    const byHubLabel = await search('synthetic exchange 1 hot');
    check('a hub name that matches one address searches that address', byHubLabel.status !== 'invalid' && byHubLabel.notices.includes('hub') && $('#q').value === expected.hubs.HUB_A, byHubLabel.status);
    const byLabel = await search('planted P9');
    check('the source name of a non-hub is not stored: it matches nothing and is treated as text, not as an address', byLabel.status === 'invalid' && !byLabel.paths.length, byLabel.status);
  });

  await step('how this was answered', async () => {
    const r = await search(P.P4);
    const how = $('#results .answered');
    check('"How this was answered" shows the exact path Cypher, its parameters and its time',
      r.cypher.some((c) => /ANY SHORTEST ACYCLIC/.test(c) && /MATCH \(a:Address \{hash: \$hash\}\)/.test(c))
      && /"hash": "0xfeed000000000000000000000000000000000009"/.test(how.textContent) && /ms in Relate/.test(how.textContent), r.cypher.length);
    // the shown text is the statement that ran: run it through the console and compare
    $$('#results .answered .statement')[1].querySelector('button').click();
    check('"Edit and run in the query console" copies statement and parameters', /ANY SHORTEST/.test($('#cy').value) && JSON.parse($('#cy-params').value).hash === P.P4);
    $('#cy-run').click();
    await waitFor(() => ['done', 'error'].includes($('#console').dataset.state), { what: 'console run' });
    const cols = $$('#cy-out th').map((th) => th.textContent);
    const cells = $$('#cy-out tbody td').map((td) => td.textContent);
    const nodesCell = cells[cols.indexOf('nodes')] ?? '';
    check('running the shown statement in the console gives the same path',
      $('#console').dataset.state === 'done' && Number($('#console').dataset.rows) === 1 && cells[cols.indexOf('hops')] === '3'
      && /^0xfeed…0009.* > 0xfeed…000a.* > 0xfeed…000b.* > 0xbad0…000c/.test(nodesCell), `${$('#cy-status').textContent} ${nodesCell}`);
  });

  await step('console', async () => {
    for (const id of ['roles', 'most-counterparties', 'two-hops', 'largest-into-flagged', 'hubs-near-flagged', 'by-asset']) {
      $('#console').dataset.state = '';
      $(`[data-preset="${id}"]`).click();
      await waitFor(() => ['done', 'error'].includes($('#console').dataset.state), { what: `preset ${id}` });
      const rows = $$('#cy-out tbody tr').length;
      check(`console preset "${id}" renders rows`, $('#console').dataset.state === 'done' && rows > 0, `${rows} rows; ${$('#cy-status').textContent}`);
    }
    $('#cy').value = 'CREATE (:Scratch {x: 1})';
    $('#cy-params').value = '';
    $('#cy-run').click();
    await waitFor(() => $('#console').dataset.state === 'error', { what: 'refused write' });
    check('the console refuses writes and says it is read-only', /read-only/.test($('#cy-status').textContent), $('#cy-status').textContent);
    $('#cy').value = 'UNWIND range(1, 500) AS i RETURN i';
    $('#cy-run').click();
    await waitFor(() => $('#console').dataset.state === 'done' && $('#console').dataset.rows === '500', { what: 'big result' });
    check('the console caps the rows shown at 200', $$('#cy-out tbody tr').length === 200 && /first 200/.test($('#cy-status').textContent));
  });

  await step('neighbours', async () => {
    await search(P.P9);
    $('.path .station[data-kind="start"] [data-neighbours]').click();
    await waitFor(() => $('#neighbours .nbr[data-hash]')?.dataset.hash === P.P9, { what: 'neighbourhood of P9' });
    const cps = $$('#neighbours .cp');
    check('Neighbours shows the counterparties of a node (P9 has 3)', cps.length === 3 && cps.some((c) => c.dataset.hash === P.F9a), cps.length);
    const before = $('#results').dataset.run;
    $(`#neighbours .cp[data-hash="${P.Z9}"] [data-search]`).click();
    const r = await nextResult(before, 'search from a neighbour');
    check('"Find paths from here" on a neighbour runs the search from it', r.paths[0]?.nodes[0] === P.Z9, r.paths[0]?.nodes);
  });

  await step('suggestions', async () => {
    const q = $('#q');
    q.focus();
    q.value = '0xbad0';
    q.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor(() => !$('#suggestions').hidden && $$('#suggestions [role="option"]').length > 0, { what: 'suggestions' });
    const opts = $$('#suggestions [role="option"]');
    check('suggestions appear as you type, from the graph', opts.every((o) => o.dataset.hash.startsWith('0xbad0')) && q.getAttribute('aria-expanded') === 'true', opts.length);
    q.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    check('arrow keys move through the suggestions', opts[0].getAttribute('aria-selected') === 'true' && q.getAttribute('aria-activedescendant') === opts[0].id);
    const before = $('#results').dataset.run;
    q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const r = await nextResult(before, 'picked suggestion');
    check('Enter picks a suggestion and searches it', r.paths.length === 0 || r.notices.includes('flagged'), r.status);
  });

  // ---------------------------------------------------------------- the graph (ui/graph.js)
  const g = await G();
  const short = (h) => `${h.slice(0, 6)}…${h.slice(-4)}`;
  await step('graph: content', async () => {
    const cases = [
      ['S1 P1', P.P1, {}], ['S2 P2', P.P2, {}], ['S4 P4', P.P4, {}], ['S5 P5 either', P.P5, {}], ['S5 P5 sent', P.P5, { direction: 'sent' }],
      ['S6 P6 mixed', P.P6, {}], ['S7 P7', P.P7, {}], ['S9 P9', P.P9, {}], ['V9 shared', P.V9, {}], ['Z9', P.Z9, {}],
      ['S10 P10 five hops', P.P10, { hops: 5 }], ['S11 P11 in time order', P.P11, { direction: 'sent', ordered: true }],
    ];
    const bad = [], overlaps = [];
    let arrows = 0, both = 0;
    for (const [name, hash, o] of cases) {
      await search(hash, o);
      const s = await graphDrawn();
      const res = await db.pathsToFlagged(hash, { direction: o.direction ?? 'either', maxHops: o.hops ?? 4, k: 3, requireTimeOrder: !!o.ordered });
      const m = graphMismatch(s, res);
      if (m.length) bad.push(`${name}: ${m.join('; ')}`);
      if (s.overlaps.length) overlaps.push(`${name}: ${s.overlaps.slice(0, 3).join('; ')}`);
      arrows += s.edges.length;
      both += s.edges.filter((e) => s.edges.some((x) => x.from === e.to && x.to === e.from)).length / 2;
    }
    facts.graphCases = { cases: cases.length, arrows, bothWayPairs: both };
    check(`graph: for ${cases.length} planted searches the drawn addresses and arrows equal the union of the paths Relate returned, one arrow per (from, to) pair with every flow of that pair`, bad.length === 0, bad.slice(0, 4).join(' | '));
    check('graph: every arrow points the way its money moved (each flow on it runs from its tail to its head), and pairs that traded both ways get two arrows', bad.every((b) => !/direction/.test(b)) && both > 0, `${both} two-way pairs`);
    check('graph: no label overlaps another label or an address marker in any of these drawings', overlaps.length === 0, overlaps.slice(0, 3).join(' | '));
  });

  await step('graph: shared address', async () => {
    const r = await search(P.V9);
    const s = await graphDrawn();
    const inList = r.paths.flatMap((p) => p.nodes);
    const drawn = s.nodes.map((n) => n.hash);
    check('graph: an address on two paths is drawn once (V9: W9 and P9 are on paths 2 and 3; 3 paths, 10 stations in the list, 7 addresses drawn)',
      r.paths.length === 3 && inList.filter((x) => x === P.W9).length === 2 && inList.filter((x) => x === P.P9).length === 2
      && drawn.filter((x) => x === P.W9).length === 1 && drawn.filter((x) => x === P.P9).length === 1 && drawn.length === new Set(inList).size && drawn.length === 7, { list: inList.length, drawn: drawn.length });
    const start = s.nodes.find((n) => n.start);
    const ends = s.nodes.filter((n) => n.role === 'flagged');
    const along = (n) => (s.orientation === 'top-to-bottom' ? n.y : n.x);
    check('graph: the searched address is at one end and the addresses on the list at the other, left to right on a wide screen',
      s.orientation === 'left-to-right' && start?.hash === P.V9 && ends.length === 3 && ends.every((n) => along(n) === Math.max(...s.nodes.map(along))) && s.nodes.every((n) => along(n) >= along(start)), s.nodes.map((n) => `${n.hash.slice(-2)}:${Math.round(along(n))}`));
    const pos = Object.fromEntries(s.nodes.map((n) => [n.hash, along(n)]));
    check('graph: addresses between are placed by hop position (V9 0, W9 1, P9 2, Z9 3)', pos[P.V9] < pos[P.W9] && pos[P.W9] < pos[P.P9] && pos[P.P9] < pos[P.Z9] && pos[P.Z9] < pos[P.F9b], pos);
    check('graph: the text alternative says what is drawn, and the canvas is an image labelled by it',
      s.summary.startsWith('Graph of 3 paths: 7 addresses, 7 arrows.') && /The list below gives every address and transfer/.test(s.summary)
      && $('#results .gx-cy').getAttribute('role') === 'img' && document.getElementById($('#results .gx-cy').getAttribute('aria-labelledby'))?.textContent === s.summary, s.summary);
    const ctl = $$('#results .gx button');
    check('graph: every graph control is a real button', ctl.length >= 7 && ctl.every((b) => b.tagName === 'BUTTON' && b.type === 'button') && $$('#results .gx [role="button"], #results .gx div[onclick]').length === 0, ctl.map((b) => b.textContent).join(', '));
    check('graph: the legend names the marks that are drawn', ['start', 'flagged', 'plain', 'arrow'].every((k) => s.legend.includes(k)) && !s.legend.includes('live') && !s.legend.includes('context'), s.legend);
  });

  await step('graph: hub shortcut', async () => {
    await search(P.P4);
    const s = await graphDrawn();
    const hubs = new Set(Object.values(expected.hubs));
    check('graph: the hub-shortcut case (S4) draws the longer path P4 > A4 > B4 > F4 and no hub',
      nodesEq(s.nodes.map((n) => n.hash).sort(), [P.P4, P.A4, P.B4, P.F4].sort()) && !s.nodes.some((n) => hubs.has(n.hash) || n.role === 'hub')
      && nodesEq(s.edges.map((e) => `${e.from}>${e.to}`).sort(), [`${P.P4}>${P.A4}`, `${P.A4}>${P.B4}`, `${P.B4}>${P.F4}`].sort()), s.edges.map((e) => `${short(e.from)}>${short(e.to)}`));
  });

  await step('graph: arrows and hops', async () => {
    await search(P.P4);
    let s = await graphDrawn();
    const id = `${P.A4}>${P.B4}`;
    s = await canvasClick(id);
    const linked = $$('#results .hop.is-linked');
    const hop2 = $('#results .path[data-path-index="0"] .hop[data-hop="2"]');
    check('graph: clicking an arrow highlights it and highlights, focuses and scrolls to the matching hop in the list',
      s.edges.find((e) => `${e.from}>${e.to}` === id)?.selected && linked.length === 1 && linked[0] === hop2 && document.activeElement === hop2 && s.card?.kind === 'edge' && /8,000 DAI/.test(s.card.text), `${linked.length} linked; card ${s.card?.text.slice(0, 80)}`);
    const hop1 = $('#results .path[data-path-index="0"] .hop[data-hop="1"]');
    hop1.querySelector('.hop-head').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    s = g.graphState();
    const lit = s.edges.filter((e) => e.linked).map((e) => `${e.from}>${e.to}`);
    check('graph: hovering a hop in the list highlights its arrow', nodesEq(lit, [`${P.P4}>${P.A4}`]), lit);
    $('#results .paths').dispatchEvent(new MouseEvent('mouseleave'));
    hop2.querySelector('a.tx')?.focus();
    s = g.graphState();
    const lit2 = s.edges.filter((e) => e.linked).map((e) => `${e.from}>${e.to}`);
    check('graph: focusing a link inside a hop highlights its arrow', nodesEq(lit2, [id]), lit2);
    document.activeElement?.blur();
    window.scrollTo({ top: 0, behavior: 'instant' });
  });

  await step('graph: counterparties', async () => {
    await search(P.P4);
    let s = await graphDrawn();
    s = await canvasClick(P.P4);
    const btn = () => $('#results .gx-card [data-gx="counterparties"]');
    check('graph: clicking an address opens a card with the full address, copy, the Blockscout link and its actions',
      s.card?.kind === 'node' && s.card.text.includes(P.P4) && !!$('#results .gx-card button.copy') && $('#results .gx-card a[href$="/address/' + P.P4 + '"]') && !!btn(), s.card?.text.slice(0, 120));
    const before = s.nodes.length;
    s = await graphPress(btn());
    const ctx = s.nodes.filter((n) => n.kind === 'context');
    const nb = await db.neighbourhood(P.P4, { limit: 8 });
    const howText = $$('#results > .result > .answered .statement').map((x) => x.textContent).join('\n');
    check('graph: "Show its counterparties" adds the address\'s counterparties from the neighbourhood query, marked as context (P4: the hub it also traded with)',
      s.nodes.length > before && ctx.length === nb.counterparties.filter((c) => ![P.A4].includes(c.address.hash)).length && ctx.some((n) => n.hash === expected.hubs.HUB_A && n.role === 'hub' && n.contextOf === P.P4)
      && s.edges.some((e) => e.kind === 'context') && btn().getAttribute('aria-pressed') === 'true' && s.legend.includes('context') && /added for context/.test(s.summary), { before, after: s.nodes.length, ctx: ctx.map((n) => short(n.hash)) });
    check('graph: "How this was answered" then also shows the statement that fetched them', /Counterparties of 0xfeed…0009, added to the graph/.test(howText) && /OPTIONAL MATCH \(a\)-\[s:SENT\]-\(b:Address\)/.test(howText), howText.slice(-200));
    check('graph: an added address is not drawn as part of a path, and no added arrow carries an amount label', s.nodes.filter((n) => n.kind === 'context').every((n) => !s.edges.some((e) => e.kind === 'path' && (e.from === n.hash || e.to === n.hash))) && s.edges.filter((e) => e.kind === 'context').every((e) => !e.label), '');
    s = await graphPress(btn());
    check('graph: pressing it again removes them, and their statement', s.nodes.length === before && !s.nodes.some((n) => n.kind === 'context') && !/added to the graph/.test($$('#results > .result > .answered').map((x) => x.textContent).join('')), s.nodes.length);
    s = await graphPress(btn());
    const added = s.nodes.length;
    s = await graphPress($('#results .gx [data-gx="reset"]'));
    check('graph: "Reset view" removes added counterparties too', added > before && s.nodes.length === before && s.expanded.length === 0 && !s.card, { added, after: s.nodes.length });
    s = await canvasClick(P.A4);
    const find = $('#results .gx-card [data-gx="search"]');
    const r = find ? await click(find, 'Find paths from here (graph card)') : null;
    check('graph: "Find paths from here" in an address card searches from that address', r?.paths[0]?.nodes[0] === P.A4 && $('#q').value === P.A4, r?.paths[0]?.nodes);
  });

  await step('graph: one path at a time', async () => {
    const r = await search(P.P9);
    let s = await graphDrawn();
    const all = s.nodes.length;
    const btns = $$('#results .gx [data-show]');
    check('graph: with several paths there is a control for all paths or one at a time', btns.length === 4 && btns[0].getAttribute('aria-pressed') === 'true' && btns[0].textContent === 'All three paths', btns.map((b) => b.textContent));
    s = await graphPress(btns[2]);
    const want = r.paths[1].nodes;
    check('graph: "Path 2" draws path 2 alone, and says so', nodesEq(s.nodes.map((n) => n.hash).sort(), [...want].sort()) && s.edges.every((e) => e.refs.every(([p]) => p === 1)) && /^Graph of path 2 of 3:/.test(s.summary) && btns[2].getAttribute('aria-pressed') === 'true', s.summary);
    s = await graphPress(btns[0]);
    check('graph: "All three paths" draws the union again', s.nodes.length === all && all === 7, s.nodes.length);
  });

  await step('graph: no path', async () => {
    const r = await search(P.C1);
    const s = await graphDrawn();
    const nb = await db.neighbourhood(P.C1, { limit: 8 });
    const want = [P.C1, ...nb.counterparties.map((c) => c.address.hash)].sort();
    const how = $$('#results .answered .statement h4').map((x) => x.textContent);
    check('graph: an address with no path draws itself and its largest counterparties (the Neighbours query), under "No path in this snapshot"',
      r.status === 'none' && /No path in this snapshot/.test(r.heading) && s.mode === 'around' && nodesEq(s.nodes.map((n) => n.hash).sort(), want)
      && s.nodes.find((n) => n.start)?.hash === P.C1 && s.edges.length >= nb.counterparties.length && s.overlaps.length === 0 && /^Graph of 0xc0de…0029 and its seven largest counterparties/.test(s.summary), s.summary);
    check('graph: …and "How this was answered" shows the statement that fetched them', how.some((t) => /largest counterparties, drawn in the graph/.test(t)), how);
    await search('0x' + '12'.repeat(20));
    check('graph: an address not in the snapshot gets no graph', !$('#results .gx'));
  });

  // Last: the engine restart. The test hook blocks the worker like a runaway
  // statement; the client kills it after the hard budget and reloads the data.
  await step('engine restart', async () => {
    const seen = [];
    const off = db.onState((s) => seen.push(s.state));
    const hang = db.client.call('__hang', { ms: 6000 }, { timeoutMs: 300 }).catch((e) => e);
    await waitFor(() => !$('#engine-status').hidden && /restarting/.test($('#engine-status-text').textContent), { timeout: 10000, what: 'restart banner' });
    check('when a query runs out of time the page says the engine is restarting', true, $('#engine-status-text').textContent);
    const err = await hang;
    await waitFor(() => /loaded again/.test($('#engine-status-text').textContent), { timeout: 60000, what: 'reloaded banner' });
    off();
    check('after the restart the page says the data is loaded again', err?.name === 'TimeoutError' && err.hard === true, seen.join(' > '));
    const r = await search(P.P1);
    check('searches work again after the restart', r.paths[0]?.hops === 1);
  });

  facts.totalMs = Math.round(performance.now() - t0);
  return { checks, facts };
}

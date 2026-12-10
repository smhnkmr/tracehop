// UI checks for index.html, run inside the real page by test/run-browser-test.mjs
// (--suite ui and --suite real) through the DevTools protocol:
//   import('./test/ui-checks.js').then((m) => m.runUiChecks({ mode: 'synthetic' }))
// They drive the page the way a person would (type, click, read the DOM) and
// compare what is shown with test-data/synthetic-expected.json, with the
// independent rule for the three answers written out below, and with what
// Relate returns to the page's own client. Console errors are collected by the
// runner, not here.
//
// mode 'synthetic': the full set, against the planted scenarios.
// mode 'real': the page loaded data/snapshot.json; checks the snapshot facts
//   against the file itself, runs each example, and checks named real addresses.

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
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const DIRS = ['received', 'sent', 'shared'];
const short = (h) => `${h.slice(0, 6)}…${h.slice(-4)}`;

// ------------------------------------------------------------------ reading the page

/** What the side panel shows, as plain data. */
function readPanel() {
  const v = $('#inspector .insp-view');
  if (!v) return { view: null, routes: [], dirs: {} };
  return {
    el: v,
    view: v.dataset.view,
    dir: v.dataset.dir,
    hash: v.dataset.hash,
    heading: $('h2', v)?.textContent ?? '',
    verdict: $('.verdict', v)?.textContent ?? '',
    sub: $('.verdict-sub', v)?.textContent ?? '',
    text: v.textContent.replace(/\s+/g, ' '),
    notices: $$('[data-notice]', v).map((n) => n.dataset.notice),
    chips: $$('[data-chip]', v).map((n) => n.dataset.chip),
    dirs: Object.fromEntries($$('.dir', v).map((b) => [b.dataset.dir, {
      status: b.dataset.status, value: $('.dir-val', b).textContent, line: $('.dir-status', b).textContent, pressed: b.getAttribute('aria-pressed') === 'true',
    }])),
    routes: $$('.route', v).map((r) => ({
      hops: Number(r.dataset.hops), target: r.dataset.target, time: r.dataset.time, nodes: r.dataset.nodes.split(' '),
      note: $('.route-note', r)?.textContent ?? '',
      ties: $('.route-note[data-kind="ties"]', r)?.textContent ?? '',
      legs: $$('.leg', r).map((l) => ({ from: l.dataset.from, to: l.dataset.to, hop: Number(l.dataset.hop), late: l.dataset.late === 'true', flows: $$('.leg-flow', l).length, text: l.textContent })),
    })),
  };
}

/** Waits until the side panel has changed and the page is idle, and the canvas has drawn if it draws. */
async function settle(before, what) {
  await waitFor(() => $('#inspector').dataset.run !== before && !$('#inspector').hasAttribute('aria-busy'), { what: `the side panel after ${what}` });
  if ($('#canvas').dataset.view === 'graph') await waitFor(() => ['ready', 'error'].includes($('#canvas').dataset.graph), { what: `the canvas after ${what}` });
  return readPanel();
}

/** Types an address (or text) and presses Trace. The hop limit is set without its change event. */
async function search(text, { hops = 4 } = {}) {
  $('#hops').value = String(hops);
  const q = $('#q');
  q.value = text;
  q.dispatchEvent(new Event('input', { bubbles: true }));
  const before = $('#inspector').dataset.run;
  $('#search-btn').click();
  return settle(before, text);
}

async function press(el, what) {
  if (!el) throw new Error(`nothing to press for ${what}`);
  const before = $('#inspector').dataset.run;
  el.click();
  return settle(before, what);
}

const pickDir = (d) => press($(`#dir-bar [data-dir="${d}"]`), `the ${d} answer`);

// ------------------------------------------------------------------ the rule, written out independently

/** The three answers as the brief defines them, from the page's own client. */
async function expectedAnswers(hash, { maxHops = 4, k = 3 } = {}) {
  const out = {};
  for (const d of ['received', 'sent']) {
    const o = await db.pathsToFlagged(hash, { direction: d, maxHops, k, requireTimeOrder: true });
    if (o.paths.length) { out[d] = { paths: o.paths, fits: true, reachable: o.reachableFlagged }; continue; }
    const u = await db.pathsToFlagged(hash, { direction: d, maxHops, k });
    out[d] = { paths: u.paths, fits: u.paths.length ? false : null, reachable: u.reachableFlagged };
  }
  const e = await db.pathsToFlagged(hash, { direction: 'either', maxHops, k });
  out.shared = { paths: e.paths, fits: null, reachable: e.reachableFlagged };
  return out;
}

/** The default answer: dates fit (fewer hops, Received from on a tie), else dates do not fit, else shared, else Received from. */
function expectedDefault(x) {
  for (const fits of [true, false]) {
    const c = ['received', 'sent'].filter((d) => x[d].paths.length && x[d].fits === fits);
    if (c.length) return c.sort((a, b) => x[a].paths[0].hops - x[b].paths[0].hops || (a === 'received' ? -1 : 1))[0];
  }
  return x.shared.paths.length ? 'shared' : 'received';
}

const statusOf = (x, d, maxHops = 4) => {
  const a = x[d];
  if (d === 'shared') return a.paths.length ? `${a.reachable} sanctioned ${a.reachable === 1 ? 'address' : 'addresses'} linked` : `None linked within ${maxHops} hops`;
  if (!a.paths.length) return `No route within ${maxHops} hops`;
  return `${a.paths[0].hops} ${a.paths[0].hops === 1 ? 'hop' : 'hops'}, the dates ${a.fits ? 'fit' : 'do not fit'}`;
};

/** Compares the side panel with the expected answers: statuses, default, the routes of the selected answer. */
function answerMismatch(r, x, { dir = expectedDefault(x), maxHops = 4 } = {}) {
  const bad = [];
  for (const d of DIRS) if (r.dirs[d]?.line.trim() !== statusOf(x, d, maxHops)) bad.push(`${d}: "${r.dirs[d]?.line.trim()}" not "${statusOf(x, d, maxHops)}"`);
  if (r.dir !== dir) bad.push(`selected ${r.dir}, expected ${dir}`);
  const got = r.routes.map((p) => p.nodes);
  const want = x[dir].paths.map((p) => p.nodes.map((n) => n.hash));
  if (!eq(got, want)) bad.push(`${dir} routes ${got.length} vs ${want.length}`);
  return bad;
}

// ------------------------------------------------------------------ the canvas
// ui/graph.js is the page's own module (same URL, same instance): graphState()
// returns what the canvas draws as plain data, graphPoint(id) where it is.

const G = () => import('../ui/graph.js');

async function graphNow() {
  await waitFor(() => ['ready', 'error'].includes($('#canvas').dataset.graph), { what: 'the canvas to draw' });
  return (await G()).graphState();
}

/** A real click on the canvas at an element's position: mousedown and mouseup, as Cytoscape reads them. */
async function canvasClick(id) {
  const g = await G();
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const p = g.graphPoint(id);
  if (!p) throw new Error(`nothing drawn with id ${id}`);
  const target = $('#canvas .cv-cy canvas:last-of-type') ?? $('#canvas .cv-cy');
  const before = $('#inspector').dataset.run;
  const o = { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, button: 0, view: window };
  target.dispatchEvent(new MouseEvent('mousedown', { ...o, buttons: 1 }));
  target.dispatchEvent(new MouseEvent('mouseup', { ...o, buttons: 0 }));
  await waitFor(() => $('#inspector').dataset.run !== before, { what: `the side panel after clicking ${id.slice(0, 12)}` }).catch(() => {});
  await sleep(30);
  return g.graphState();
}

/** A click on an empty part of the canvas. */
async function canvasClickEmpty() {
  // the bottom-left corner: fitting keeps the drawing clear of the legend there
  const r = $('#canvas .cv-cy').getBoundingClientRect();
  const target = $('#canvas .cv-cy canvas:last-of-type');
  const before = $('#inspector').dataset.run;
  const o = { bubbles: true, cancelable: true, clientX: r.left + 6, clientY: r.bottom - 6, button: 0, view: window };
  target.dispatchEvent(new MouseEvent('mousedown', { ...o, buttons: 1 }));
  target.dispatchEvent(new MouseEvent('mouseup', { ...o, buttons: 0 }));
  await waitFor(() => $('#inspector').dataset.run !== before, { what: 'the side panel after clicking empty canvas' });
  return readPanel();
}

/** The union of the routes of all three answers: every address, and every (from, to) pair with the flow ids on it. */
function unionOf(x) {
  const nodes = new Set();
  const arrows = new Map();
  for (const d of DIRS) {
    for (const p of x[d].paths) {
      for (const n of p.nodes) nodes.add(n.hash);
      for (const s of p.steps) {
        for (const f of s.flows) {
          const k = `${f.from}>${f.to}`;
          if (!arrows.has(k)) arrows.set(k, { ids: new Set(), usd: 0, dirs: new Set() });
          const a = arrows.get(k);
          a.dirs.add(d);
          if (!a.ids.has(f.id)) { a.ids.add(f.id); a.usd += f.usd; }
        }
      }
    }
  }
  return { nodes: [...nodes].sort(), arrows };
}

/**
 * Compares the drawing with the routes Relate returns for the three answers:
 * addresses, arrows, flows per arrow, the direction of every flow, which
 * answers each arrow is on, and which arrows are dimmed for the selected one.
 */
function graphMismatch(s, x) {
  const want = unionOf(x);
  const bad = [];
  const drawnNodes = s.nodes.map((n) => n.hash).sort();
  if (!eq(drawnNodes, want.nodes)) bad.push(`addresses: drawn ${drawnNodes.length}, returned ${want.nodes.length}`);
  if (new Set(drawnNodes).size !== drawnNodes.length) bad.push('an address is drawn twice');
  const drawnArrows = s.edges.map((e) => `${e.from}>${e.to}`).sort();
  if (!eq(drawnArrows, [...want.arrows.keys()].sort())) bad.push(`arrows: drawn ${drawnArrows.length} vs returned ${want.arrows.size}`);
  for (const e of s.edges) {
    const w = want.arrows.get(`${e.from}>${e.to}`);
    if (!w) continue;
    const tag = `${e.from.slice(0, 6)}>${e.to.slice(0, 6)}`;
    if (!eq([...e.flows].sort(), [...w.ids].sort())) bad.push(`flows on ${tag}`);
    if (!e.flows.every((id) => id.startsWith(`${e.from}-${e.to}-`))) bad.push(`direction of ${tag}`);
    if (Math.abs(e.usd - w.usd) > 0.01) bad.push(`USD on ${tag}`);
    if (e.kind !== 'path') bad.push(`arrow ${tag} is drawn as ${e.kind}`);
    if (!eq([...e.dirs].sort(), [...w.dirs].sort())) bad.push(`answers of ${tag}: ${e.dirs} vs ${[...w.dirs]}`);
    if (e.dim !== !w.dirs.has(s.dir)) bad.push(`${tag} ${e.dim ? 'dimmed' : 'highlighted'} for ${s.dir}`);
  }
  if (s.nodes.some((n) => n.kind !== 'path')) bad.push('an address outside the routes is drawn');
  return bad;
}

// ------------------------------------------------------------------ real snapshot

const REAL = {
  flagged: '0x4f47bc496083c727c5fbe3ce9cdf2b0f6496270c', // on the list; two four-hop shared routes, mixed directions
  oneHop: '0x18b0093664d1eb4b4f795f42053b038bfee89634', // sent one hop, received two hops
  twoHop: '0x1195775cb9c7f8981d86f9b5d93ac5ff5d03bd22', // received four hops (dates fit), sent two hops (dates do not fit), shared two linked
  sentOnly: '0x03d7a4304a6026d8b7288192c6088f0f720cee55', // sent two hops, no received route
  control: '0x94182a29f2c3d28435b32c3898fba7f498ff13a4', // a control address, no route
  outside: '0x8ad55d86d79ceb8e37132beb8191e641e67fd1a0', // not in the snapshot
  ties: '0x5a14e72060c11313e38738009254a90968f58f51', // on the list; 46 equally short shared routes to 0x04db…bacf
  tiesTarget: '0x04dba1194ee10112fe6c3207c0687def0e78bacf',
};

async function realChecks({ check, step, facts, snapshot }) {
  const shapes = {};
  await step('real: the three answers for named addresses', async () => {
    const bad = [], overlaps = [], drawn = [];
    for (const key of ['flagged', 'oneHop', 'twoHop', 'sentOnly', 'control']) {
      const r = await search(REAL[key]);
      const x = await expectedAnswers(REAL[key]);
      const m = answerMismatch(r, x);
      if (m.length) bad.push(`${key}: ${m.join('; ')}`);
      const s = await graphNow();
      if (x.received.paths.length + x.sent.paths.length + x.shared.paths.length) {
        const gm = graphMismatch(s, x);
        if (gm.length) drawn.push(`${key}: ${gm.join('; ')}`);
      }
      if (s.overlaps.length) overlaps.push(`${key}: ${s.overlaps.slice(0, 3).join('; ')}`);
      shapes[key] = { r, s, x };
    }
    facts.realAnswers = Object.fromEntries(Object.entries(shapes).map(([k, v]) => [k, { dir: v.r.dir, ...Object.fromEntries(DIRS.map((d) => [d, v.r.dirs[d]?.line.trim()])), addresses: v.s.nodes.length, arrows: v.s.edges.length }]));
    check('real: for five named addresses the side panel gives the three statuses and the default answer the rule gives, with the routes Relate returns', bad.length === 0, bad.slice(0, 4).join(' | '));
    check('real: for the same addresses the canvas draws exactly the union of the three answers\' routes, arrows pointing the way the money moved, the selected answer highlighted', drawn.length === 0, drawn.slice(0, 3).join(' | '));
    check('real: no label overlaps another label or an address marker in these drawings', overlaps.length === 0, overlaps.slice(0, 3).join(' | '));

    const t = shapes.twoHop;
    if (t) {
      check('real: 0x1195…bd22 says "4 hops, the dates fit" for Received from, "2 hops, the dates do not fit" for Sent to, "2 sanctioned addresses linked", and opens on Received from with the four-transfer verdict',
        t.r.dirs.received.line.trim() === '4 hops, the dates fit' && t.r.dirs.sent.line.trim() === '2 hops, the dates do not fit' && t.r.dirs.shared.line.trim() === '2 sanctioned addresses linked'
        && t.r.dir === 'received' && t.r.verdict === 'Money from a sanctioned address could have reached this address in four transfers.', facts.realAnswers.twoHop);
      await search(REAL.twoHop);
      const sent = await pickDir('sent');
      const leg = sent.routes[0]?.legs[1];
      const s = await graphNow();
      const late = s.edges.filter((e) => e.late);
      check('real: 0x1195…bd22 Sent to: the second leg is marked as 39 days before the first, and only that arrow is drawn dashed',
        sent.verdict === 'This address paid into a route that leads to a sanctioned address, but the dates do not fit.' && leg?.late && /39 days before the first transfer of the leg above/.test(leg.text)
        && late.length === 1 && late[0].from === leg.from && late[0].to === leg.to && late[0].dashed && !late[0].dim, { leg: leg?.text.slice(-120), late: late.map((e) => short(e.from)) });
      const rec = await pickDir('received');
      const s2 = await graphNow();
      const p = Object.fromEntries(s2.nodes.map((n) => [n.hash, n.x]));
      check('real: on a wide screen money flows left to right: Received from comes in from the left (its sanctioned address left of the searched one), Sent to goes out to the right',
        s2.orientation === 'left-to-right' && p[t.x.received.paths[0].target.hash] < p[REAL.twoHop] && p[t.x.sent.paths[0].target.hash] > p[REAL.twoHop]
        && s2.edges.filter((e) => e.dirs.includes('received')).every((e) => p[e.to] > p[e.from]) && !s2.edges.some((e) => e.late), rec.dir);
    }
    const f = shapes.flagged;
    if (f) {
      check('real: 0x4f47…270c, on the list itself: "This address is on the sanctions list.", routes to two other addresses on the list, drawn as a red square with a ring (9 addresses, 8 arrows)',
        f.r.verdict === 'This address is on the sanctions list.' && f.r.chips.includes('flagged') && f.r.dir === 'shared' && f.r.routes.length === 2 && f.r.routes.every((x) => x.hops === 4)
        && f.s.nodes.length === 9 && f.s.edges.length === 8 && f.s.nodes.find((n) => n.start)?.role === 'flagged' && /Mixed directions/.test(f.r.routes[0].note), { sub: f.r.sub, routes: f.r.routes.map((x) => x.time) });
    }
    {
      // Many equally short routes: the count and the choice, against an enumeration over the snapshot file.
      await search(REAL.ties);
      const sh = await pickDir('shared');
      const route = sh.routes.find((x) => x.target === REAL.tiesTarget);
      const byHash = new Map(snapshot.addresses.map((a) => [a.hash, a]));
      const adj = new Map(), pair = new Map();
      for (const fl of snapshot.flows) {
        for (const [a, b] of [[fl.from, fl.to], [fl.to, fl.from]]) (adj.get(a) ?? adj.set(a, new Set()).get(a)).add(b);
        const key = [fl.from, fl.to].sort().join();
        pair.set(key, (pair.get(key) ?? 0) + fl.usd);
      }
      const all = [];
      const walk = (path) => {
        const u = path.at(-1);
        if (route && path.length === route.hops) { if (adj.get(u)?.has(REAL.tiesTarget)) all.push([...path, REAL.tiesTarget]); return; }
        for (const v of adj.get(u) ?? []) if (!byHash.get(v).flagged && !byHash.get(v).hub && !path.includes(v)) walk([...path, v]);
      };
      walk([REAL.ties]);
      const low = (path) => Math.min(...path.slice(1).map((x, i) => pair.get([path[i], x].sort().join())));
      const best = Math.max(...all.map(low));
      check(`real: 0x5a14…8f51 (on the list), Shared counterparties: the route to 0x04db…bacf says "1 of ${all.length} equally short routes", the number an enumeration over the snapshot file finds, and no other of them carried more on its smallest hop`,
        !!route && all.length === 46 && route.ties.startsWith('1 of 46 equally short routes to this sanctioned address, in either direction.')
        && all.some((x) => eq(x, route.nodes)) && Math.abs(low(route.nodes) - best) < 1e-6, { ties: route?.ties, enumerated: all.length, shown: route && low(route.nodes), best });
    }
    const o = shapes.oneHop;
    if (o) check('real: 0x18b0…9634 opens on Sent to (one hop, dates fit, fewer hops than Received from at two)', o.r.dir === 'sent' && o.r.dirs.sent.line.trim() === '1 hop, the dates fit' && o.r.dirs.received.line.trim() === '2 hops, the dates fit' && o.s.nodes.length === 4 && o.s.edges.length === 3, facts.realAnswers.oneHop);
    const c = shapes.control;
    if (c) {
      const nb = await db.neighbourhood(REAL.control, { limit: 8 });
      check('real: the control address 0x9418…13a4: no route in any direction, said in words, and the canvas shows it with its eight largest counterparties',
        DIRS.every((d) => c.r.dirs[d].status === 'none') && c.r.verdict === 'No route to a sanctioned address within 4 hops in this snapshot.' && c.r.notices.includes('control')
        && c.s.mode === 'around' && nb.counterparties.length === 8 && eq(c.s.nodes.map((n) => n.hash).sort(), [REAL.control, ...nb.counterparties.map((x) => x.address.hash)].sort()), c.r.verdict);
    }
    const nf = await search(REAL.outside);
    check('real: an address that is not in the snapshot says so and offers the lookup, without pressing it', nf.view === 'not-found' && nf.verdict === 'This address is not in the snapshot.' && !!$('#inspector [data-action="live-lookup"]') && $('#canvas').dataset.graph === 'empty', nf.verdict);
  });

  await step('real: flagged and hub states', async () => {
    const deg = new Map();
    for (const fl of snapshot.flows) { deg.set(fl.from, (deg.get(fl.from) ?? 0) + 1); deg.set(fl.to, (deg.get(fl.to) ?? 0) + 1); }
    const lonely = snapshot.addresses.find((a) => a.flagged && !deg.get(a.hash));
    if (lonely) {
      const r = await search(lonely.hash);
      check('real: a flagged address with no flows says so', r.notices.includes('flagged') && r.notices.includes('no-flows') && DIRS.every((d) => r.dirs[d].status === 'none'), r.notices);
    }
    const hub = snapshot.addresses.find((a) => a.hub && !a.flagged && deg.get(a.hash) > 3);
    if (hub) {
      const r = await search(hub.hash);
      check('real: a hub shows the hub note and the hub chip', r.notices.includes('hub') && r.chips.includes('hub'), r.notices);
    }
  });

  await step('real: method text and numbers', async () => {
    const byReason = {};
    for (const a of snapshot.addresses) if (a.hub) byReason[a.hubReason] = (byReason[a.hubReason] ?? 0) + 1;
    const about = $('#about-body').textContent;
    const fmt = (n) => n.toLocaleString('en-US');
    check('real: the method text in About the data gives the hub counts by reason, counted by Relate',
      about.includes(`${fmt(byReason['exchange-label'] ?? 0)} labelled exchanges and services`) && about.includes(`${fmt(byReason.contract ?? 0)} contracts`) && about.includes(`${fmt(byReason['high-activity'] ?? 0)} very active`), byReason);
    // The largest flow in the file, as its sender's side panel lists it
    const big = snapshot.flows.reduce((m, fl) => (fl.usd > m.usd ? fl : m));
    await search(big.from);
    await canvasClick(big.from);
    await waitFor(() => $('#inspector .insp-view[data-view="address"] .cps'), { what: 'counterparties of the largest sender' });
    const want = `Sent ${new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(big.amount)} ${big.asset}`;
    facts.largestFlow = { from: big.from, amount: big.amount, asset: big.asset, usd: big.usd, shown: want };
    check(`real: the largest flow is written out in full in the sender's side panel ("${want}")`, $('#inspector').textContent.includes(want));
    const F = await import('../ui/format.js');
    const small = [F.amount(snapshot.meta.rules.minEth, 'ETH'), F.amount(snapshot.meta.rules.minStable, 'USDT'), F.amount(60123.456, 'ETH'), F.usd(0.4)];
    check('real: amounts at the thresholds and at size read plainly', eq(small, ['0.05 ETH', '100 USDT', '60,123.46 ETH', 'under $1']), small);
  });

  await step('real: no third-party tags and no accusation words in what is shown', async () => {
    const RULE3 = ['launder', 'compromis', 'hack', 'exploit', 'scam', 'phish', 'stolen', 'theft', 'thief', 'heist', 'drain', 'fraud', 'attacker', 'rug', 'sanction', 'ofac', 'blocked'];
    const ownWords = new Set(['sanction', 'ofac', 'blocked']); // the page's own text says "sanctions list" and "OFAC"
    const hubLabels = new Set(snapshot.addresses.filter((a) => a.hub && a.label).map((a) => a.label));
    check('real: the snapshot file has no tags, and a label only on hubs', snapshot.addresses.every((a) => Array.isArray(a.tags) && a.tags.length === 0 && (a.label === null || a.hub)), '');
    check('real: no label in the file contains a word of the policy or ends with .eth', snapshot.addresses.every((a) => a.label === null || (!RULE3.some((w) => a.label.toLowerCase().includes(w)) && !a.label.toLowerCase().trim().endsWith('.eth'))), '');
    const deg = new Map();
    for (const fl of snapshot.flows) { deg.set(fl.from, (deg.get(fl.from) ?? 0) + 1); deg.set(fl.to, (deg.get(fl.to) ?? 0) + 1); }
    const picks = [
      snapshot.addresses.find((a) => a.hop === 2 && !a.hub && !a.flagged && deg.get(a.hash) > 2),
      snapshot.addresses.find((a) => a.hop === 1 && !a.hub && !a.flagged && deg.get(a.hash) > 2),
      snapshot.addresses.find((a) => a.flagged && deg.get(a.hash) > 2),
      snapshot.addresses.find((a) => a.hub && !a.flagged && deg.get(a.hash) > 3),
    ].filter(Boolean);
    const seen = { pages: 0, names: [], hits: [] };
    for (const a of picks) {
      const r = await search(a.hash);
      if ($('#canvas').dataset.graph === 'ready') {
        await canvasClick(a.hash);
        await waitFor(() => $('#inspector .cps, #inspector .cps-box p'), { what: `counterparties of ${a.hash}` }).catch(() => {});
        await waitFor(() => !$('#inspector .cps-box[aria-busy]'), { what: `counterparties of ${a.hash}` }).catch(() => {});
      }
      const page = document.body.innerText.toLowerCase().replaceAll('hackathon', ''); // the page's own footer says "hackathon entry"
      for (const w of RULE3) if (!ownWords.has(w) && page.includes(w)) seen.hits.push(`${w} in page for ${a.hash.slice(0, 10)}`);
      for (const el of $$('.name, .data-label, .suggestion-label')) {
        const t = el.textContent.trim();
        seen.names.push(t);
        if (RULE3.some((w) => t.toLowerCase().includes(w)) || t.toLowerCase().endsWith('.eth')) seen.hits.push(`name "${t}"`);
      }
      seen.pages++;
      if (r.view === 'invalid') seen.hits.push(`search failed for ${a.hash}`);
    }
    facts.noAccusations = { pages: seen.pages, nameElements: seen.names.length };
    check(`real: ${seen.pages} answers (a hop-2 and a hop-1 address, a flagged one, a hub), with their side panels, contain no word of the policy that comes from data`, seen.pages >= 3 && seen.hits.length === 0, seen.hits.slice(0, 5).join(' | '));
    check('real: every name shown in those answers is a hub name from the file', seen.names.every((n) => hubLabels.has(n)), seen.names.filter((n) => !hubLabels.has(n)).slice(0, 5).join(' | '));
    for (const a of picks.filter((x) => !x.hub && !x.flagged)) {
      const r = await search(a.hash);
      check(`real: the non-hub address ${a.hash.slice(0, 10)} is shown without a name`, !$('.name', r.el) && !$$('#inspector .addr').some((b) => b.dataset.select === a.hash && $('.name', b)), '');
    }
  });

  await step('real: canvas interaction', async () => {
    await search(REAL.flagged);
    let s = await graphNow();
    const p0 = shapes.flagged?.x.shared.paths[0].nodes.map((n) => n.hash) ?? [];
    const third = s.edges.find((e) => e.refs.some(([d, p, hop]) => d === 'shared' && p === 0 && hop === 2));
    s = await canvasClick(`${third.from}>${third.to}`);
    const fv = readPanel();
    check('real: clicking an arrow selects that flow: the side panel shows its transfers and the arrow is marked', fv.view === 'flow' && s.selected === `${third.from}>${third.to}` && s.edges.find((e) => e.from === third.from && e.to === third.to)?.selected && /Approximate value/.test(fv.text), fv.heading);
    s = await canvasClick(p0[1]);
    await waitFor(() => $('#inspector .cps'), { what: 'counterparties' });
    const before = s.nodes.length;
    const pick = $$('#inspector .cp:not([data-drawn])')[0];
    const hash = pick?.dataset.hash;
    const after = await press($('.cp-pick', pick), 'a counterparty');
    s = await graphNow();
    const added = s.nodes.find((n) => n.hash === hash);
    check('real: choosing a counterparty in the side panel adds it to the canvas, marked as added there, selects it, and no label overlaps',
      after.view === 'address' && after.hash === hash && added?.kind === 'context' && added.contextOf === p0[1] && added.selected && s.nodes.length === before + 1 && s.overlaps.length === 0, { added: added?.kind, overlaps: s.overlaps.slice(0, 2) });
    $('#canvas [data-cv="reset"]').click();
    await sleep(100);
    s = await graphNow();
    check('real: "Reset view" takes it away again, and the side panel returns to the answer', s.nodes.length === before && readPanel().view === 'answer', s.nodes.length);
  });
}

// ------------------------------------------------------------------ entry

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

  // ---------------------------------------------------------------- before a search
  await step('before a search', async () => {
    const want = { addresses: snapshot.addresses.length, flows: snapshot.flows.length, flagged: snapshot.addresses.filter((a) => a.flagged).length };
    const got = { addresses: num('addresses'), flows: num('flows'), flagged: num('flagged') };
    check('snapshot facts (addresses, flows, flagged) in About the data match the snapshot file', eq(got, want), { got, want });
    const sd = stat('snapshot-date'), ld = stat('list-date');
    check('snapshot facts give the snapshot date and the sanctions list date from meta',
      sd?.getAttribute('datetime') === snapshot.meta.generatedAt && ld?.getAttribute('datetime') === snapshot.meta.sanctions.listUpdatedAt
      && sd.textContent.includes(snapshot.meta.generatedAt.slice(0, 4)) && ld.textContent.includes(snapshot.meta.sanctions.listUpdatedAt.slice(0, 4)), `${sd?.textContent} / ${ld?.textContent}`);
    const intro = readPanel();
    const fmt = (n) => n.toLocaleString('en-US');
    check('before a search the side panel says what the snapshot holds, with the same counts', intro.view === 'intro' && intro.text.includes(`${fmt(want.addresses)} Ethereum addresses`) && intro.text.includes(`${fmt(want.flows)} money flows`) && intro.text.includes(`${fmt(want.flagged)} addresses on the US Treasury (OFAC) sanctions list`), intro.text.slice(0, 160));
    check('before a search the canvas shows a prompt and the examples; the direction control has no answers yet', $('#canvas').dataset.view === 'prompt' && !$('#prompt').hidden && $$('#dir-bar button').every((b) => b.disabled && b.getAttribute('aria-pressed') === 'false'));
    check('before a search the query bar shows how the examples were picked', /Candidates for an example/.test($('#how').textContent) && /MATCH/.test($('#q-line').textContent) && /ms in Relate/.test($('#q-ms').textContent), $('#q-line').textContent.slice(0, 80));
    const banner = !$('#banner-synthetic').hidden;
    check(mode === 'real' ? 'no synthetic-data banner on the real snapshot' : 'synthetic-data banner is visible', mode === 'real' ? !banner : banner);
    facts.header = $('#loaded').textContent.replace(/\s+/g, ' ').trim();
  });

  await step('look', async () => {
    const cs = getComputedStyle(document.documentElement);
    const body = getComputedStyle(document.body);
    check('light only: color-scheme light, the canvas paper behind the page, ink text', cs.colorScheme === 'light' && body.backgroundColor === 'rgb(237, 240, 241)' && body.color === 'rgb(19, 31, 56)', `${cs.colorScheme} ${body.backgroundColor} ${body.color}`);
    await document.fonts.ready;
    const loaded = [...document.fonts].filter((f) => f.status === 'loaded').map((f) => `${f.family.replace(/"/g, '')} ${f.weight}`);
    const fontFiles = performance.getEntriesByType('resource').filter((r) => /\.woff2$/.test(r.name)).map((r) => r.name);
    check('the interface is set in Public Sans and hashes in IBM Plex Mono, both loaded from this site and no other',
      /^"?Public Sans"?,/.test(body.fontFamily) && loaded.includes('Public Sans 400') && loaded.some((f) => f.startsWith('IBM Plex Mono'))
      && fontFiles.length > 0 && fontFiles.every((u) => new URL(u).origin === location.origin && /\/vendor\/fonts\//.test(u))
      && !document.querySelector('link[href*="fonts.googleapis"], link[href*="fonts.gstatic"]'), `${loaded.join(', ')} | ${fontFiles.map((u) => u.split('/').pop()).join(', ')}`);
    // contrast of text on the surfaces it sits on, from the computed colours (WCAG relative luminance)
    const lum = (c) => { const v = c.match(/[\d.]+/g).slice(0, 3).map((x) => x / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const muted = getComputedStyle($('.cv-tip')).color, panel = getComputedStyle($('#inspector')).backgroundColor, canvasBg = getComputedStyle($('#canvas')).backgroundColor;
    const pairs = { mutedOnPanel: ratio(muted, panel), mutedOnCanvas: ratio(muted, canvasBg), inkOnPanel: ratio(body.color, panel) };
    check('muted text has a contrast of at least 4.5 to 1 on the panels and on the canvas', pairs.mutedOnPanel >= 4.5 && pairs.mutedOnCanvas >= 4.5 && pairs.inkOnPanel >= 7, Object.fromEntries(Object.entries(pairs).map(([k, v]) => [k, v.toFixed(2)])));
    check('two skip links (to the search and to the answer) and a live region for announcements', $$('a.skip').map((a) => a.getAttribute('href')).join() === '#q,#inspector' && $('#live')?.getAttribute('aria-live') === 'polite');
  });

  // ---------------------------------------------------------------- examples
  await step('examples', async () => {
    const routes = $$('[data-example="longest"], [data-example="shorter"]'), ctl = $('[data-example="control"]');
    check('three example buttons were picked from the loaded graph: the two longest routes, longest first, and a control', routes.length === 2 && !!ctl
      && routes[0].dataset.example === 'longest' && Number(routes[0].dataset.hops) > Number(routes[1].dataset.hops) && Number(routes[1].dataset.hops) >= 1,
      $$('[data-example]').map((b) => [b.dataset.example, b.dataset.hops, b.dataset.direction ?? ''].join(' ')).join(', '));
    facts.examples = { routes: [] };
    const WORDS = ['', 'One', 'Two', 'Three', 'Four'];
    for (const [i, b] of routes.entries()) {
      $('#hops').value = '2'; // the example must reset this
      const hops = Number(b.dataset.hops), way = b.dataset.direction, other = way === 'received' ? 'sent' : 'received';
      const title = [WORDS[hops], hops === 1 ? 'hop' : 'hops', way === 'received' ? 'from' : 'to', i === 0 ? 'a sanctioned address' : 'one'].join(' ');
      const shown = b.querySelector('.example-title').textContent;
      const r = await press(b, b.dataset.example + ' example');
      const x = await expectedAnswers(b.dataset.hash);
      facts.examples.routes.push({ hash: b.dataset.hash, hops, direction: way, dir: r.dir, statuses: Object.fromEntries(DIRS.map((d) => [d, r.dirs[d]?.line.trim()])) });
      check('example "' + b.dataset.example + '": the button names its hop count and direction, and the page opens on that answer with that many hops and dates that fit, at a hop limit of 4',
        shown === title && answerMismatch(r, x).length === 0 && r.dir === way && x[way].fits === true && x[way].paths[0]?.hops === hops
        && !(x[other].fits && x[other].paths[0]?.hops < hops) && r.routes[0]?.nodes.includes(b.dataset.hash) && $('#hops').value === '4',
        ['"' + shown + '"', 'expected "' + title + '"', 'opens on ' + r.dir, ...answerMismatch(r, x)].join('; '));
    }
    if (ctl) {
      const r = await press(ctl, 'control example');
      facts.examples.control = { hash: ctl.dataset.hash, verdict: r.verdict };
      check('example "control": no route in any direction, said in words, with the control note', DIRS.every((d) => r.dirs[d]?.status === 'none') && r.verdict === 'No route to a sanctioned address within 4 hops in this snapshot.' && r.notices.includes('control') && /not proof that no connection exists/.test(r.text), r.verdict);
      const transit = (await db.query('MATCH (a:Address {hash: $h}) RETURN COUNT { MATCH (a)-[:SENT]-(t:Transit) RETURN DISTINCT t } AS n', { h: ctl.dataset.hash })).rows[0].n;
      facts.examples.control.transit = transit;
      check('example "control": it has ordinary (Transit) counterparties, so a route could have passed through them', transit > 0, `${transit}`);
    }
  });

  // ---------------------------------------------------------------- wording
  await step('wording', async () => {
    const text = document.body.innerText + ' ' + $('#about').textContent;
    // Our own words only: third-party explorer labels, table cells and code are data.
    const own = document.body.cloneNode(true);
    for (const el of own.querySelectorAll('[hidden], script, .name, .data-label, .suggestion-label, td, pre, code, textarea')) el.remove();
    const banned = own.textContent.match(/\b(risk scores?|risk ratings?|ratings?|tainted|dirty|criminal|suspicious|rules? (it|them) out)\b/gi);
    check('no banned wording in the page\'s own text (no score, rating, "tainted", "dirty", "criminal", "suspicious", "rules it out")', !banned, banned?.join(', ') ?? '');
    check('the page says a route is not proof, and nearness is not evidence of wrongdoing',
      /could have moved this way, not that it did/.test(text) && /not evidence of wrongdoing/.test(text));
    check('the list is called the US Treasury (OFAC) sanctions list', /US Treasury \(OFAC\) sanctions list/.test(text));
    check('"What this does and does not show" in About the data is rendered from meta.limitations',
      $('#about-limits-title')?.textContent === 'What this does and does not show' && $$('#about .limits li').length === (snapshot.meta.limitations ?? []).length && $$('#about .limits li').length > 0, `${$$('#about .limits li').length} items`);
    // the writing rules: no all-caps labels, no arrows on buttons, no middle dots, no exclamation marks
    const buttons = $$('button, a.btn').map((b) => b.textContent.trim()).filter(Boolean);
    const words = own.textContent;
    check('interface text: no "→" on buttons, no middle-dot separators, no exclamation marks, no all-caps labels',
      !buttons.some((t) => t.includes('→')) && !words.includes('·') && !/[a-z]!/i.test(words) && !$$('button, .chip, .tag, label, .seg-name').some((b) => /^[A-Z ]{4,}$/.test(b.textContent.trim())), buttons.filter((t) => t.includes('→')).join());
  });

  if (mode === 'real') {
    await realChecks({ check, step, facts, snapshot });
    facts.totalMs = Math.round(performance.now() - t0);
    return { checks, facts };
  }

  // ================================================================ synthetic only
  const expected = await fetch('test-data/synthetic-expected.json').then((r) => r.json());
  const P = expected.hashes;

  await step('one hop', async () => {
    const r = await search(P.P1);
    check('planted one hop (S1): Sent to one hop P1 > F1 with dates that fit and two assets on the leg, no Received from route, shared one linked; opens on Sent to',
      r.view === 'answer' && r.dir === 'sent' && r.dirs.sent.line.trim() === '1 hop, the dates fit' && r.dirs.received.line.trim() === 'No route within 4 hops' && r.dirs.shared.line.trim() === '1 sanctioned address linked'
      && r.routes.length === 1 && eq(r.routes[0].nodes, [P.P1, P.F1]) && eq(r.routes[0].legs.map((l) => l.flows), [2]) && r.verdict === 'Money from this address could have reached a sanctioned address in one transfer.', r.dirs);
    const end = $(`#inspector .route .addr[data-select="${P.F1}"]`);
    check('the sanctioned end of a route is marked with the red square and said in words', !!end && !!$('.mk-flagged', end) && /on the sanctions list/.test(end.textContent));
    check('the URL records the search, its hop limit and the answer shown', new URLSearchParams(location.hash.slice(1)).get('address') === P.P1 && new URLSearchParams(location.hash.slice(1)).get('direction') === 'sent' && new URLSearchParams(location.hash.slice(1)).get('hops') === '4', location.hash);
    check('the direction control in the bar shows each answer and which one is shown', $('#dir-bar [data-dir="sent"]').getAttribute('aria-pressed') === 'true' && $('#dir-bar [data-dir="sent"] .seg-val').textContent === '1 hop' && $('#dir-bar [data-dir="received"] .seg-val').textContent === 'none' && $('#dir-bar [data-dir="shared"] .seg-val').textContent === '1 linked');
  });

  await step('multi hop', async () => {
    const r = await search(P.P2);
    check('planted two hops (S2): Received from P2 < M2 < F2, legs in the order the money moved (1 flow, then 3), dates fit',
      r.dir === 'received' && r.routes.length === 1 && eq(r.routes[0].nodes, [P.P2, P.M2, P.F2]) && eq(r.routes[0].legs.map((l) => [l.from, l.to]), [[P.F2, P.M2], [P.M2, P.P2]]) && eq(r.routes[0].legs.map((l) => l.flows), [1, 3]) && r.routes[0].time === 'fits', r.routes[0]);
    const r9 = await search(P.P9);
    await pickDir('shared');
    const c9 = expected.cases.find((c) => c.name === 'S9 k=3 ordering');
    const s9 = readPanel();
    check('planted S9: Shared counterparties lists three routes of 1, 2 and 3 hops, in order, nodes as planted',
      s9.routes.length === 3 && c9.paths.every((e, i) => eq(s9.routes[i]?.nodes, e.nodes)) && eq(s9.routes.map((p) => p.hops), [1, 2, 3]), s9.routes.map((p) => p.nodes.length));
    check('planted S9: Received from and Sent to both have one hop whose dates fit; the tie opens on Received from', r9.dir === 'received' && r9.dirs.received.line.trim() === '1 hop, the dates fit' && r9.dirs.sent.line.trim() === '1 hop, the dates fit', r9.dir);
    const r10 = await search(P.P10, { hops: 5 });
    const x10 = await expectedAnswers(P.P10, { maxHops: 5 });
    const s10 = await pickDir('shared');
    check('planted five hops (S10) at a hop limit of 5: P10 > L1 > L2 > L3 > L4 > F10',
      answerMismatch(r10, x10, { maxHops: 5 }).length === 0 && eq(s10.routes[0]?.nodes, [P.P10, P.L1, P.L2, P.L3, P.L4, P.F10]), answerMismatch(r10, x10, { maxHops: 5 }).join('; '));
    const r10b = await search(P.P10, { hops: 4 });
    check('planted five hops (S10) at a hop limit of 4: no route in any direction', DIRS.every((d) => r10b.dirs[d].status === 'none') && r10b.verdict === 'No route to a sanctioned address within 4 hops in this snapshot.', r10b.verdict);
    // changing the hop limit traces the same address again
    const before = $('#inspector').dataset.run;
    $('#hops').value = '5';
    $('#hops').dispatchEvent(new Event('change', { bubbles: true }));
    const again = await settle(before, 'the hop limit change');
    check('changing the hop limit traces the same address again with the new limit', again.hash === P.P10 && DIRS.some((d) => again.dirs[d].status !== 'none') && new URLSearchParams(location.hash.slice(1)).get('hops') === '5', again.dirs);
  });

  await step('control', async () => {
    const r = await search(P.C1);
    check('control C1: no route in any direction, the control note, and the explanation that this is not proof', DIRS.every((d) => r.dirs[d].status === 'none') && r.dir === 'received' && r.notices.includes('control') && r.routes.length === 0 && /not proof/.test(r.text), r.verdict);
  });

  await step('hub shortcut', async () => {
    const r = await search(P.P4);
    check('hub shortcut (S4): the 3-hop route P4 > A4 > B4 > F4 is shown, not the 2-hop route through a hub',
      r.dir === 'sent' && r.routes.length === 1 && r.routes[0].hops === 3 && eq(r.routes[0].nodes, [P.P4, P.A4, P.B4, P.F4]), r.routes);
    const hubHashes = new Set(Object.values(expected.hubs));
    check('no address inside a route is a hub', r.routes.every((p) => p.nodes.slice(1, -1).every((x) => !hubHashes.has(x))));
  });

  await step('three answers for every planted case', async () => {
    const bad = [];
    const addrs = [...new Set(expected.cases.map((c) => c.address))];
    let n = 0, consistent = 0, inconsistent = [];
    for (const a of addrs) {
      const max = Math.max(...expected.cases.filter((c) => c.address === a).map((c) => c.maxHops ?? 4));
      const r = await search(a, { hops: max });
      const x = await expectedAnswers(a, { maxHops: max });
      n++;
      const m = answerMismatch(r, x, { maxHops: max });
      if (m.length) bad.push(`${a.slice(-4)}: ${m.join('; ')}`);
      // planted expectations, independent of the page: shared = the plain either search
      const either = expected.cases.find((c) => c.address === a && c.direction === 'either' && c.k === 3 && (c.maxHops ?? 4) === max);
      if (either && !eq(x.shared.paths.map((p) => p.nodes.map((y) => y.hash)), either.paths.map((p) => p.nodes))) bad.push(`${either.name}: shared routes`);
      for (const d of ['received', 'sent']) {
        const ordered = expected.cases.find((c) => c.address === a && c.direction === d && c.requireTimeOrder);
        const plain = expected.cases.find((c) => c.address === a && c.direction === d && !c.requireTimeOrder && c.k === 3);
        const want = ordered?.paths.length ? ordered.paths : ordered && plain ? plain.paths : plain?.paths.every((p) => p.timeOrdered === true) ? plain.paths : null;
        if (want && !eq(r.dir === d ? r.routes.map((p) => p.nodes) : x[d].paths.map((p) => p.nodes.map((y) => y.hash)), want.map((p) => p.nodes))) bad.push(`${(ordered ?? plain).name}: ${d} routes`);
        if (ordered && !ordered.paths.length && plain?.paths.length && x[d].fits !== false) bad.push(`${plain.name}: should say the dates do not fit`);
      }
      // every directed route: the legs marked late are exactly those that break the time order
      for (const d of ['received', 'sent']) {
        if (!x[d].paths.length) continue;
        if (r.dir !== d) await pickDir(d);
        const shown = readPanel();
        const allFit = shown.routes.every((p) => p.legs.every((l) => !l.late));
        const anyLate = shown.routes.every((p) => p.legs.some((l) => l.late));
        if ((x[d].fits && allFit) || (!x[d].fits && anyLate)) consistent++;
        else inconsistent.push(`${a.slice(-4)} ${d}`);
      }
    }
    facts.plantedAddresses = n;
    check(`every planted address (${n} searches) shows the three answers the rule gives: statuses, the default answer, and the routes, matching the planted expectations`, bad.length === 0, bad.slice(0, 5).join(' | '));
    check(`dates fit / do not fit agree with the legs: every route under "the dates fit" has no late leg, every route under "the dates do not fit" has one (${consistent} answers)`, inconsistent.length === 0 && consistent > 0, inconsistent.join(', '));
  });

  await step('dates fit and dates do not fit', async () => {
    const r = await search(P.P3);
    const leg = r.routes[0]?.legs.find((l) => l.late);
    let s = await graphNow();
    check('planted S3: Received from P3 < M3 < F3 "2 hops, the dates do not fit", the late leg says by how much, and its arrow is drawn dashed',
      r.dir === 'received' && r.dirs.received.line.trim() === '2 hops, the dates do not fit' && r.verdict === 'A route leads from a sanctioned address to this address, but the dates do not fit.'
      && !!leg && /The dates do not fit: its last transfer was .+ before the first transfer of the leg above\./.test(leg.text) && /in the transfers this snapshot holds/.test(r.routes[0].note)
      && s.edges.some((e) => e.late && e.dashed && e.from === leg.from && e.to === leg.to), leg?.text.slice(-120));
    const o = await search(P.P11);
    check('planted S11: Sent to finds the longer route whose dates fit (P11 > Y11 > Z11 > F11), not the shorter one whose dates do not',
      o.dir === 'sent' && o.dirs.sent.line.trim() === '3 hops, the dates fit' && eq(o.routes[0]?.nodes, [P.P11, P.Y11, P.Z11, P.F11]) && o.routes[0].legs.every((l) => !l.late), o.routes[0]?.nodes);
    s = await graphNow();
    check('…drawn with no dashed arrow while Sent to is shown', !s.edges.some((e) => e.late), s.edges.filter((e) => e.late).length);
    const sh = await pickDir('shared');
    s = await graphNow();
    check('planted S11, Shared counterparties: the shorter route runs one way, so it is called the same kind of route as Sent to, its dates do not fit, and its late leg is dashed',
      eq(sh.routes[0]?.nodes, [P.P11, P.X11, P.F11]) && /same kind of route as Sent to/.test(sh.routes[0].note) && sh.routes[0].time === 'late' && s.edges.filter((e) => e.late).length === 1 && s.edges.find((e) => e.late)?.from === P.X11, sh.routes[0]?.note);
    const t = await search(P.P12);
    check('planted S12: Sent to shows the strongest of 4 equally short routes whose dates fit (P12 > C12 > F12: smallest hop, then total, then address order) and says it is 1 of 4',
      t.dir === 'sent' && t.dirs.sent.line.trim() === '2 hops, the dates fit' && eq(t.routes[0]?.nodes, [P.P12, P.C12, P.F12])
      && t.routes[0].ties === '1 of 4 equally short routes to this sanctioned address whose dates fit. Shown: the one that carried the most on its smallest hop; on a tie, the most in total, then the first in address order.', t.routes[0]?.ties);
    const ts = await pickDir('shared');
    check('planted S12, Shared counterparties: the strongest of all 5 (P12 > E12 > F12), whose dates do not fit',
      eq(ts.routes[0]?.nodes, [P.P12, P.E12, P.F12]) && ts.routes[0].ties.startsWith('1 of 5 equally short routes to this sanctioned address, in either direction.'), ts.routes[0]?.ties);
    const solo = await search(P.P4);
    check('a route with no equally short alternative gets no such note (S4)', solo.routes.length > 0 && solo.routes.every((x) => x.ties === ''), solo.routes.map((x) => x.ties));
    const m = await search(P.P6);
    check('mixed directions (S6) are described in words, and that is the only answer', m.dir === 'shared' && /^Mixed directions\./.test(m.routes[0]?.note ?? '') && m.routes[0].time === 'mixed' && m.dirs.received.status === 'none' && m.dirs.sent.status === 'none', m.routes[0]?.note);
  });

  await step('default answer', async () => {
    const cases = [[P.P5, 'received', 'both fit: one hop beats two'], [P.P1, 'sent', 'only Sent to'], [P.P3, 'received', 'dates do not fit is still directed'], [P.P6, 'shared', 'only shared'], [P.C1, 'received', 'nothing at all'], [P.P9, 'received', 'a tie']];
    const bad = [];
    for (const [a, want, why] of cases) {
      const r = await search(a);
      if (r.dir !== want || $('#dir-bar [aria-pressed="true"]')?.dataset.dir !== want || !r.dirs[want].pressed) bad.push(`${a.slice(-4)} (${why}): ${r.dir}`);
    }
    check(`the answer shown first follows the rule (${cases.length} cases: dates fit first, fewer hops, Received from on a tie, then dates do not fit, then shared, then Received from)`, bad.length === 0, bad.join(' | '));
  });

  await step('switching answers', async () => {
    const r = await search(P.P5);
    const lineBefore = $('#q-line').textContent;
    const keyBefore = $('#query').dataset.statement;
    let s = await graphNow();
    const recEdges = s.edges.filter((e) => !e.dim).map((e) => `${e.from}>${e.to}`);
    const sent = await press($('#inspector .dir[data-dir="sent"]'), 'Sent to in the side panel');
    s = await graphNow();
    check('choosing Sent to in the side panel changes the highlight on the canvas, the routes listed and the statement in the query bar',
      r.dir === 'received' && sent.dir === 'sent' && eq(sent.routes[0]?.nodes, [P.P5, P.X5, P.F5b]) && eq(r.routes[0]?.nodes, [P.P5, P.F5a]) && s.dir === 'sent'
      && !eq(s.edges.filter((e) => !e.dim).map((e) => `${e.from}>${e.to}`), recEdges) && s.edges.filter((e) => !e.dim).every((e) => e.dirs.includes('sent'))
      && $('#query').dataset.statement === 'sent-ordered' && keyBefore === 'received-ordered' && $('#q-line').textContent !== lineBefore && document.activeElement?.dataset.dir === 'sent', { key: $('#query').dataset.statement });
    const shared = await pickDir('shared');
    check('choosing Shared counterparties in the bar does the same, and the bar and the side panel agree', shared.dir === 'shared' && $('#dir-bar [data-dir="shared"]').getAttribute('aria-pressed') === 'true' && shared.dirs.shared.pressed && $('#query').dataset.statement === 'shared' && new URLSearchParams(location.hash.slice(1)).get('direction') === 'shared');
  });

  await step('the link, edited in the same tab', async () => {
    const r0 = await search(P.P5);
    const written = location.hash;
    const b0 = $('#inspector').dataset.run;
    dispatchEvent(new HashChangeEvent('hashchange')); // the hash the page wrote itself
    await sleep(400);
    check('a hashchange for the hash the page wrote itself runs nothing again', r0.view === 'answer' && $('#inspector').dataset.run === b0 && location.hash === written, { written, run: [b0, $('#inspector').dataset.run] });
    let before = $('#inspector').dataset.run;
    location.hash = `#address=${P.P1}&hops=3`;
    const r1 = await settle(before, 'a new address in the link');
    check('editing the address and hop limit in the link traces that address at that hop limit', r1.view === 'answer' && r1.hash === P.P1 && $('#hops').value === '3' && $('#q').value === P.P1
      && new URLSearchParams(location.hash.slice(1)).get('hops') === '3', { view: r1.view, hash: r1.hash, hops: $('#hops').value });
    before = $('#inspector').dataset.run;
    location.hash = `#address=${P.P5}&hops=4&direction=sent`;
    const r2 = await settle(before, 'a direction in the link');
    check('a direction in the link opens that answer', r2.hash === P.P5 && r2.dir === 'sent' && $('#dir-bar [data-dir="sent"]').getAttribute('aria-pressed') === 'true', { hash: r2.hash, dir: r2.dir });
    before = $('#inspector').dataset.run;
    location.hash = `#address=${P.P5}&hops=4&direction=shared`;
    const r3 = await settle(before, 'only the direction changed');
    check('changing only the direction in the link switches the answer without tracing again', r3.dir === 'shared' && r3.hash === P.P5, r3.dir);
    before = $('#inspector').dataset.run;
    location.hash = '';
    const r4 = await settle(before, 'an empty link');
    check('an empty hash goes back to the start screen: the introduction, the examples, an empty search field', r4.view === 'intro' && $('#canvas').dataset.view === 'prompt' && !$('#prompt').hidden && $('#q').value === '' && $$('#dir-bar button').every((b) => b.disabled), { view: r4.view, canvas: $('#canvas').dataset.view });
  });

  await step('edge states', async () => {
    const nf = await search('0x' + '12'.repeat(20));
    check('an address not in the snapshot: "This address is not in the snapshot.", the lookup offer, nothing drawn', nf.view === 'not-found' && nf.verdict === 'This address is not in the snapshot.' && !!$('#inspector [data-action="live-lookup"]') && $('#canvas').dataset.graph === 'empty' && $('#canvas').dataset.view === 'message', nf.verdict);
    const bad = await search('hello');
    check('text that is not an address and matches no name is explained', bad.view === 'invalid' && /Not an Ethereum address/.test(bad.heading), bad.heading);
    const fl = await search(P.F1);
    check('a flagged address: "This address is on the sanctions list.", the flagged note, and its routes to others are still shown', fl.verdict === 'This address is on the sanctions list.' && fl.notices.includes('flagged') && fl.chips.includes('flagged') && fl.sub.length > 0, fl.sub);
    const hub = await search(expected.hubs.HUB_A);
    check('a hub says it is a hub', hub.notices.includes('hub') && hub.chips.includes('hub'), hub.notices);
    // label policy: the source data names non-hubs and tags many addresses; the page shows none of it, but still names a hub
    const srcNames = [...new Set(snapshot.addresses.filter((a) => a.label && !a.hub).map((a) => a.label))];
    const srcTags = [...new Set(snapshot.addresses.flatMap((a) => a.tags ?? []))];
    const plain = await search(P.P9);
    await canvasClick(P.P9);
    await waitFor(() => $('#inspector .cps'), { what: 'counterparties of P9' });
    const shown = document.body.innerText + ' ' + document.body.textContent;
    check('label policy: the source data has non-hub names and tags (so the next check means something)', srcNames.includes('planted P9') && srcTags.includes('synthetic-planted') && srcTags.includes('OFAC (synthetic)'), `${srcNames.length} names, ${srcTags.length} tags`);
    check('label policy: an address whose source data has a label but is not a hub shows no name anywhere: not in its answer, its routes, or its side panel', plain.view === 'answer' && !$('#inspector .name') && !srcNames.some((x) => shown.includes(x)) && !srcTags.some((t) => shown.includes(t)), srcNames.filter((x) => shown.includes(x)).join());
    const hubRes = await search(expected.hubs.HUB_A);
    const hubSrc = snapshot.addresses.find((a) => a.hash === expected.hubs.HUB_A);
    check('label policy: a hub still shows its exchange name', !!hubSrc.label && $('#inspector .chips .name')?.textContent === hubSrc.label && hubRes.notices.includes('hub'), hubSrc.label);
    const byHubLabel = await search('synthetic exchange 1 hot');
    check('a hub name that matches one address traces that address', byHubLabel.view === 'answer' && byHubLabel.notices.includes('hub') && $('#q').value === expected.hubs.HUB_A, byHubLabel.view);
    const byLabel = await search('planted P9');
    check('the source name of a non-hub is not stored: it matches nothing and is treated as text, not as an address', byLabel.view === 'invalid', byLabel.view);
  });

  await step('query bar', async () => {
    await search(P.P4);
    const toggle = $('#q-toggle');
    check('the query bar is one line when closed: the path statement of the answer shown, and its time in Relate', $('#q-panel').hidden && toggle.getAttribute('aria-expanded') === 'false' && /SHORTEST \d+ ACYCLIC/.test($('#q-line').textContent) && /^\d+(\.\d+)? ms in Relate$/.test($('#q-ms').textContent) && /Open/.test(toggle.textContent), $('#q-ms').textContent);
    toggle.click();
    check('"Open" opens it and becomes "Close"', !$('#q-panel').hidden && toggle.getAttribute('aria-expanded') === 'true' && /Close/.test(toggle.textContent) && $('#query').dataset.open === 'true');
    const how = $('#how');
    const titles = $$('#how .statement h3').map((x) => x.textContent);
    check('"How this was answered" lists every statement of the three answers, with parameters and times',
      titles.length >= 5 && /Is the address in the snapshot/.test(titles[0]) && titles.some((t) => /Received from: routes whose dates fit/.test(t)) && titles.some((t) => /Received from: any route/.test(t)) && titles.some((t) => /Sent to: routes whose dates fit/.test(t)) && titles.some((t) => /Shared counterparties/.test(t))
      && /"hash": "0xfeed000000000000000000000000000000000009"/.test(how.textContent) && /ms in Relate/.test(how.textContent), titles);
    // the shown text is the statement that ran: run it through the console and compare
    const shared = $$('#how .statement').find((x) => /Shared counterparties/.test($('h3', x).textContent));
    $('[data-action="edit"]', shared).click();
    check('"Edit and run" copies statement and parameters into the console', /SHORTEST \d+ ACYCLIC/.test($('#cy').value) && JSON.parse($('#cy-params').value).hash === P.P4);
    $('#console').dataset.state = '';
    $('#cy-run').click();
    await waitFor(() => ['done', 'error'].includes($('#console').dataset.state), { what: 'console run' });
    const cols = $$('#cy-out th').map((th) => th.textContent);
    const cells = $$('#cy-out tbody td').map((td) => td.textContent);
    const nodesCell = cells[cols.indexOf('nodes')] ?? '';
    check('running the shown statement in the console gives the same route',
      $('#console').dataset.state === 'done' && Number($('#console').dataset.rows) === 1 && cells[cols.indexOf('hops')] === '3'
      && /^0xfeed…0009.* > 0xfeed…000a.* > 0xfeed…000b.* > 0xbad0…000c/.test(nodesCell), `${$('#cy-status').textContent} ${nodesCell}`);
    check('the console does not promise to redraw the graph', !/redraw/i.test($('#query').textContent) && /does not change the graph/.test($('#console .section-lead').textContent));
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
    $('#cy').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    await waitFor(() => $('#console').dataset.state === 'done' && $('#console').dataset.rows === '500', { what: 'big result' });
    check('Ctrl+Enter runs the editor; the console caps the rows shown at 200', $$('#cy-out tbody tr').length === 200 && /first 200/.test($('#cy-status').textContent));
    $('#q-toggle').click();
    check('"Close" closes the query bar again', $('#q-panel').hidden && $('#q-toggle').getAttribute('aria-expanded') === 'false');
  });

  await step('about the data', async () => {
    const btn = $('#about-btn');
    btn.focus();
    btn.click();
    const dlg = $('#about');
    check('"About the data" opens a modal dialog with the snapshot facts, the method, the limits and the footer', dlg.open && dlg.matches(':modal') && $('#loaded', dlg) && /How the snapshot was built/.test(dlg.textContent) && /makes no requests to other sites/.test(dlg.textContent));
    $('#about-close').click();
    check('"Close" closes it and focus returns to the button', !dlg.open && document.activeElement === btn);
  });

  await step('address in the side panel', async () => {
    const r = await search(P.P9);
    await press($(`#inspector .route .addr[data-select="${P.Z9}"]`) ?? $('#inspector .addr'), 'an address in the route list');
    let v = readPanel();
    await waitFor(() => $('#inspector .cps'), { what: 'counterparties' });
    const s = await graphNow();
    check('an address chosen in the route list is selected on the canvas, and the side panel shows it: back, full address, actions, transfers on the graph, largest counterparties',
      v.view === 'address' && s.selected === v.hash && $('[data-action="back"]', v.el) && v.text.includes(v.hash) && $('[data-action="trace"]', v.el) && $('[data-action="copy"]', v.el)
      && $(`a[data-action="blockscout"][href$="/address/${v.hash}"]`, v.el)?.target === '_blank' && $$('.shown li', v.el).length >= 1 && $$('.cps .cp', v.el).length >= 1 && document.activeElement === $('h2', v.el), v.hash);
    check('…with focus moved to its heading, for the keyboard', document.activeElement?.tagName === 'H2');
    const back = await press($('[data-action="back"]'), 'Back to the answer');
    check('"Back to the answer" returns to the answer and clears the selection', back.view === 'answer' && !(await graphNow()).selected && r.hash === back.hash);
    // the searched address's own counterparties (P9 has 3)
    await canvasClick(P.P9);
    await waitFor(() => $('#inspector .cps'), { what: 'counterparties of P9' });
    v = readPanel();
    const cps = $$('#inspector .cp');
    check('selecting the searched address lists its counterparties in the snapshot (P9 has 3), from the neighbours query, without "Trace from this address"', cps.length === 3 && cps.some((c) => c.dataset.hash === P.F9a) && !$('[data-action="trace"]', v.el), cps.length);
    check('the statement that listed them is added to "How this was answered"', /Largest counterparties of 0xfeed…0017, for the side panel/.test($('#how').textContent) && /OPTIONAL MATCH \(a\)-\[s:SENT\]-\(b:Address\)/.test($('#how').textContent));
    const empty = await canvasClickEmpty();
    check('clicking empty canvas returns to the answer', empty.view === 'answer', empty.view);
    // Trace from this address, on another address
    await canvasClick(P.Z9);
    const tr = await press($('#inspector [data-action="trace"]'), 'Trace from this address');
    check('"Trace from this address" traces from it', tr.hash === P.Z9 && $('#q').value === P.Z9, tr.hash);
  });

  await step('suggestions', async () => {
    const q = $('#q');
    q.focus();
    q.value = '0xbad0';
    q.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor(() => !$('#suggestions').hidden && $$('#suggestions [role="option"]').length > 0, { what: 'suggestions' });
    const opts = $$('#suggestions [role="option"]');
    check('suggestions appear as you type, from the graph, with their marks', opts.every((o) => o.dataset.hash.startsWith('0xbad0') && $('.mk-flagged', o)) && q.getAttribute('aria-expanded') === 'true', opts.length);
    q.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    check('arrow keys move through the suggestions', opts[0].getAttribute('aria-selected') === 'true' && q.getAttribute('aria-activedescendant') === opts[0].id);
    const before = $('#inspector').dataset.run;
    q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const r = await settle(before, 'picked suggestion');
    check('Enter picks a suggestion and traces it', r.view === 'answer' && r.hash === opts[0].dataset.hash, r.view);
  });

  // ---------------------------------------------------------------- the canvas (ui/graph.js)
  const g = await G();
  await step('canvas: content', async () => {
    const cases = [P.P1, P.P2, P.P3, P.P4, P.P5, P.P6, P.P7, P.P9, P.V9, P.Z9, P.P11, P.F1];
    const bad = [], overlaps = [];
    let arrows = 0, both = 0, dimmed = 0;
    for (const a of cases) {
      const r = await search(a);
      const s = await graphNow();
      const x = await expectedAnswers(a);
      const m = graphMismatch(s, x);
      if (m.length) bad.push(`${a.slice(-4)}: ${m.join('; ')}`);
      for (const d of DIRS) {
        if (r.dir !== d) await pickDir(d);
        const sd = await graphNow();
        if (sd.overlaps.length) overlaps.push(`${a.slice(-4)} ${d}: ${sd.overlaps.slice(0, 2).join('; ')}`);
      }
      arrows += s.edges.length;
      dimmed += s.edges.filter((e) => e.dim).length;
      both += s.edges.filter((e) => s.edges.some((y) => y.from === e.to && y.to === e.from)).length / 2;
    }
    const s10 = await search(P.P10, { hops: 5 });
    const m10 = graphMismatch(await graphNow(), await expectedAnswers(P.P10, { maxHops: 5 }));
    if (m10.length || !s10.hash) bad.push(`P10 five hops: ${m10.join('; ')}`);
    facts.graphCases = { cases: cases.length + 1, arrows, bothWayPairs: both, dimmed };
    check(`canvas: for ${cases.length + 1} planted searches the drawn addresses and arrows equal the union of the three answers' routes, one arrow per (from, to) pair with every flow of that pair, and only the shown answer's arrows highlighted`, bad.length === 0, bad.slice(0, 4).join(' | '));
    check('canvas: every arrow points the way its money moved (each flow on it runs from its tail to its head), pairs that traded both ways get two arrows, and other answers\' arrows are dimmed', bad.every((b) => !/direction/.test(b)) && both > 0 && dimmed > 0, `${both} two-way pairs, ${dimmed} dimmed`);
    check('canvas: no label overlaps another label or an address marker, with any of the three answers shown', overlaps.length === 0, overlaps.slice(0, 3).join(' | '));
  });

  await step('canvas: shared address and layout', async () => {
    await search(P.V9);
    await pickDir('shared');
    const s = await graphNow();
    const r = readPanel();
    const inList = r.routes.flatMap((p) => p.nodes);
    const drawn = s.nodes.map((n) => n.hash);
    check('canvas: an address on two routes is drawn once (V9 shared: W9 and P9 on routes 2 and 3)',
      r.routes.length === 3 && inList.filter((x) => x === P.W9).length === 2 && inList.filter((x) => x === P.P9).length === 2
      && drawn.filter((x) => x === P.W9).length === 1 && drawn.filter((x) => x === P.P9).length === 1 && new Set(drawn).size === drawn.length, { list: inList.length, drawn: drawn.length });
    check('canvas: the text alternative says what is drawn and which answer is highlighted, and the canvas is an image labelled by it',
      /^Graph of the routes/.test(s.summary) && /Shared counterparties is highlighted/.test(s.summary) && /side panel lists every address and transfer/.test(s.summary)
      && $('#canvas .cv-cy').getAttribute('role') === 'img' && document.getElementById($('#canvas .cv-cy').getAttribute('aria-labelledby'))?.textContent === s.summary, s.summary);
    const ctl = $$('#canvas button').filter((b) => !b.closest('[hidden]'));
    check('canvas: every control is a real button', ctl.length === 4 && ctl.every((b) => b.tagName === 'BUTTON' && b.type === 'button') && $$('#canvas [role="button"], #canvas div[onclick]').length === 0, ctl.map((b) => b.textContent).join(', '));
    check('canvas: the tip says arrows point the way the money moved', /Arrows point the way the money moved/.test($('#canvas .cv-tip').textContent));
    await pickDir('received');
    const sr = await graphNow();
    check('canvas: the legend names the marks that are drawn, the dimmed routes of other answers among them', ['start', 'flagged', 'plain', 'dim'].every((k) => sr.legend.includes(k)) && !sr.legend.includes('live') && !sr.legend.includes('context'), sr.legend);
    const c = sr.colors;
    const rgb = (hex) => { const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex).trim()); return m ? `rgb(${m.slice(1).map((x) => parseInt(x, 16)).join(',')})` : String(hex); };
    const same = (a, b) => String(a).replace(/\s/g, '') === String(b).replace(/\s/g, '');
    check('canvas: drawn in the page\'s own colours: route blue, dim for other answers, readable labels in both', same(rgb(c.cssRoute), c.drawnRoute) && same(rgb(c.cssDim), c.drawnDim) && same(rgb(c.cssText), c.drawnLabel) && same(rgb(c.cssMuted), c.drawnDimLabel), c);
    // the selected answer in the side panel is a checked box, the others empty boxes: a mark, not only a colour
    const rows = $$('#inspector .dir'), mark = (b) => getComputedStyle(b, '::before');
    check('side panel: the three answers are boxes; only the selected one is pressed and only it shows the check mark',
      rows.length === 3 && rows.filter((b) => b.getAttribute('aria-pressed') === 'true').length === 1 && $('#inspector .dir[aria-pressed="true"]')?.dataset.dir === 'received'
      && rows.every((b) => mark(b).content !== 'none' && parseFloat(mark(b).width) >= 12 && mark(b).borderTopStyle === 'solid'
        && (b.getAttribute('aria-pressed') === 'true') === /svg/.test(mark(b).backgroundImage)),
      rows.map((b) => `${b.dataset.dir} ${b.getAttribute('aria-pressed')} ${mark(b).backgroundImage.slice(0, 30)}`));
    const legs = $$('#inspector .legs'), legNo = legs.flatMap((ol) => $$('.leg', ol)).map((li) => getComputedStyle(li, '::before').content);
    check('side panel: the legs of each route are numbered lines (a counter that starts again for each route)', legs.length > 0 && legNo.length > 0 && legNo.every((x) => x === 'counter(leg)') && legs.every((ol) => getComputedStyle(ol).counterReset === 'leg 0'), legNo);
  });

  await step('canvas: hub shortcut', async () => {
    await search(P.P4);
    const s = await graphNow();
    const hubs = new Set(Object.values(expected.hubs));
    check('canvas: the hub-shortcut case (S4) draws the longer route P4 > A4 > B4 > F4 and no hub',
      eq(s.nodes.map((n) => n.hash).sort(), [P.P4, P.A4, P.B4, P.F4].sort()) && !s.nodes.some((n) => hubs.has(n.hash) || n.role === 'hub')
      && eq(s.edges.map((e) => `${e.from}>${e.to}`).sort(), [`${P.P4}>${P.A4}`, `${P.A4}>${P.B4}`, `${P.B4}>${P.F4}`].sort()), s.edges.map((e) => `${short(e.from)}>${short(e.to)}`));
  });

  await step('canvas: arrows and legs', async () => {
    await search(P.P4);
    let s = await graphNow();
    const id = `${P.A4}>${P.B4}`;
    s = await canvasClick(id);
    const v = readPanel();
    check('canvas: clicking an arrow selects it and the side panel shows that flow: from, to, asset, amount, value, transfers, dates, evidence and the time order',
      s.edges.find((e) => `${e.from}>${e.to}` === id)?.selected && v.view === 'flow' && /8,000 DAI/.test(v.text) && /Approximate value/.test(v.text) && /First transfer/.test(v.text) && /Last transfer/.test(v.text)
      && /fits the time order of its Sent to route/.test(v.text) && $$('.tx', v.el).length >= 1, v.text.slice(0, 160));
    await press($('[data-action="back"]'), 'back');
    const leg = $('#inspector .route .leg[data-hop="1"]');
    leg.dispatchEvent(new MouseEvent('mouseenter'));
    s = g.graphState();
    const lit = s.edges.filter((e) => e.linked).map((e) => `${e.from}>${e.to}`);
    check('canvas: hovering a leg in the side panel highlights its arrow', eq(lit, [`${P.P4}>${P.A4}`]), lit);
    leg.dispatchEvent(new MouseEvent('mouseleave'));
    $('#inspector .route .leg[data-hop="2"] a.tx')?.focus();
    s = g.graphState();
    const lit2 = s.edges.filter((e) => e.linked).map((e) => `${e.from}>${e.to}`);
    check('canvas: focusing a link inside a leg highlights its arrow', eq(lit2, [id]), lit2);
    document.activeElement?.blur();
    const amt = $(`#inspector .amt[data-flow="${id}"]`);
    const fv = await press(amt, 'an amount in the route list');
    check('an amount in the route list selects its flow (the keyboard way to every arrow)', fv.view === 'flow' && g.graphState().selected === id);
  });

  await step('canvas: counterparties', async () => {
    await search(P.P4);
    let s = await graphNow();
    const before = s.nodes.length;
    await canvasClick(P.P4);
    await waitFor(() => $('#inspector .cps'), { what: 'counterparties of P4' });
    const pick = $(`#inspector .cp[data-hash="${expected.hubs.HUB_A}"] .cp-pick`);
    const v = await press(pick, 'the hub counterparty');
    s = await graphNow();
    const added = s.nodes.find((n) => n.hash === expected.hubs.HUB_A);
    check('canvas: choosing a counterparty that is not drawn adds it as context (P4: the hub it also traded with) and selects it',
      v.view === 'address' && v.hash === expected.hubs.HUB_A && added?.kind === 'context' && added.role === 'hub' && added.contextOf === P.P4 && added.selected
      && s.edges.some((e) => e.kind === 'context') && s.legend.includes('context') && s.legend.includes('hub') && /added for context/.test(s.summary) && s.nodes.length === before + 1, { before, after: s.nodes.length });
    check('canvas: an added address is not drawn as part of a route, and no added arrow carries an amount', s.edges.filter((e) => e.kind === 'context').every((e) => !e.label), '');
    check('canvas: the side panel says where the added address came from', /added from the side panel/.test(v.text) && /Hub/.test(v.text), v.text.slice(0, 120));
    $('#canvas [data-cv="reset"]').click();
    await sleep(100);
    s = await graphNow();
    check('canvas: "Reset view" removes added addresses and the selection', s.nodes.length === before && s.expanded.length === 0 && !s.selected && readPanel().view === 'answer', { after: s.nodes.length });
    const z0 = s.zoom;
    $('#canvas [data-cv="zoom-in"]').click();
    const z1 = g.graphState().zoom;
    $('#canvas [data-cv="fit"]').click();
    const z2 = g.graphState().zoom;
    check('canvas: the zoom and fit buttons work', z1 > z0 && Math.abs(z2 - z0) < 1e-6, { z0, z1, z2 });
  });

  await step('canvas: no route', async () => {
    const r = await search(P.C1);
    const s = await graphNow();
    const nb = await db.neighbourhood(P.C1, { limit: 8 });
    const want = [P.C1, ...nb.counterparties.map((c) => c.address.hash)].sort();
    check('canvas: an address with no route draws itself and its largest counterparties (the neighbours query)',
      DIRS.every((d) => r.dirs[d].status === 'none') && s.mode === 'around' && eq(s.nodes.map((n) => n.hash).sort(), want)
      && s.nodes.find((n) => n.start)?.hash === P.C1 && s.edges.length >= nb.counterparties.length && s.overlaps.length === 0 && /^Graph of 0xc0de…0029 and its seven largest counterparties/.test(s.summary) && r.notices.includes('around'), s.summary);
    check('canvas: …and "How this was answered" shows the statement that fetched them', $$('#how .statement h3').some((t) => /largest counterparties, drawn on the canvas/.test(t.textContent)));
    await search('0x' + '12'.repeat(20));
    check('canvas: an address not in the snapshot gets no graph', !g.graphState() && $('#canvas').dataset.graph === 'empty');
  });

  // Last: the engine restart. The test hook blocks the worker like a runaway
  // statement; the client kills it after the hard budget and reloads the data.
  await step('engine restart', async () => {
    const seen = [];
    const off = db.onState((s) => seen.push(s.state));
    const hang = db.client.call('__hang', { ms: 6000 }, { timeoutMs: 300 }).catch((e) => e);
    await waitFor(() => !$('#engine-status').hidden && /restarting/.test($('#engine-status-text').textContent), { timeout: 10000, what: 'restart banner' });
    check('when a query runs out of time the page says the engine is restarting, in a banner that stays visible', $('#engine-status').getBoundingClientRect().height > 0, $('#engine-status-text').textContent);
    const err = await hang;
    await waitFor(() => /loaded again/.test($('#engine-status-text').textContent), { timeout: 60000, what: 'reloaded banner' });
    off();
    check('after the restart the page says the data is loaded again', err?.name === 'TimeoutError' && err.hard === true, seen.join(' > '));
    const r = await search(P.P1);
    check('searches work again after the restart', r.dirs.sent?.line.trim() === '1 hop, the dates fit');
  });

  facts.totalMs = Math.round(performance.now() - t0);
  return { checks, facts };
}

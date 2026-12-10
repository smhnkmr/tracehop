// What the graph on the canvas draws, and where. Plain functions, no DOM and no
// drawing library, so the content and the positions can be read and tested
// on their own. ui/graph.js turns them into Cytoscape elements.
//
// Content. Everything comes from what Relate returned; nothing here searches.
//   paths mode:  the union of the routes of all three answers (shapePath objects
//                from src/flow-time.js, grouped by direction: received, sent,
//                shared). An address on two routes is one node. Every flow on
//                every hop is grouped by (from, to): one arrow per pair, in the
//                direction the money moved, so a pair that traded both ways gets
//                two arrows. Flows are de-duplicated by id, so a hop that two
//                routes share is not counted twice. Each node and arrow records
//                the directions whose routes it is on (`dirs`), and each arrow
//                the directions in which it is a leg whose dates do not fit
//                (`late`, from ui/answer.js lateLegs).
//   around mode: no route in any direction; the searched address and its
//                largest counterparties (the neighbourhood query).
//   expansions:  counterparties added on request (from the side panel), as
//                context: [{hash, n}], n a neighbourhood result or a part of one.
//
// Layout. Deterministic, computed here, no simulation. Positions are worked
// out on two axes, "along" (hop position) and "across" (lane), then mapped to
// x/y: along runs left to right on wide containers and top to bottom on
// narrow ones, so money flows left to right (or downwards) where it can.
//   paths mode:  the searched address is at position 0. Routes on which money
//                comes in (Received from, and shared routes that run that way or
//                start with money coming in) go to the left, at negative
//                positions; routes on which money goes out go to the right. On
//                each side every address on the sanctions list at the end of a
//                route is at that side's last position, every other address at
//                its hop position, each route on a lane in prefix-tree order, an
//                address at the mean lane of the routes through it, and
//                addresses at the same position pushed apart to at least one
//                lane. A route that joins both sides (a shared route through
//                addresses already placed on the left and on the right) puts its
//                other addresses on a new lane above, between its neighbours.
//   around mode: the searched address in the middle, counterparties that sent
//                it more than they received on the left (or above), the others
//                on the right (or below), largest first from the middle out.
//   expansions:  in new rows beyond the outermost lane on the side of the
//                address they belong to, centred on it, senders before
//                receivers, so they never sit on a lane.

import { lateLegs, moneyOf } from './answer.js';

export const NAME_CHARS = { wide: 16, narrow: 14 };
export const DIRECTIONS = ['received', 'sent', 'shared'];

/** "$1.52M", "$15.2K", "$9,450", "under $1": three significant figures above $10,000. */
export function usdShort(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return 'unknown';
  if (n > 0 && n < 1) return 'under $1';
  if (n < 10000) return '$' + Math.round(n).toLocaleString('en-US');
  const units = ['K', 'M', 'B', 'T'];
  let x = n, i = -1;
  while (x >= 999.5 && i < units.length - 1) { x /= 1000; i++; }
  return `$${Number(x.toPrecision(3))}${units[i]}`;
}

/** Line width for an arrow: gently larger with value, 1.5 px at $1,000 or less, 6 px from $1B. */
export function edgeWidth(usd) {
  const w = 1.5 + (Math.log10(Math.max(usd || 0, 1)) - 3) * 0.75;
  return Math.round(Math.min(6, Math.max(1.5, w)) * 10) / 10;
}

export const roleOf = (a) => (a?.flagged ? 'flagged' : a?.hub ? 'hub' : 'plain');
const flowKey = (f) => f.id ?? `${f.from}-${f.to}-${f.asset}`;
export const edgeId = (from, to) => `${from}>${to}`;

/**
 * Builds the content of the drawing.
 * @param {object} spec
 *   start       the searched address (address object with hash, flagged, hub, label, live fields)
 *   routes      {received: path[], sent: path[], shared: path[]}: the routes each answer shows
 *               (any may be empty or missing). `paths` alone is read as shared routes.
 *   around      neighbourhood result for the searched address (around mode), or null
 *   expansions  [{hash, n}] counterparties added on request, in the order asked; n is a
 *               neighbourhood result (or one with only some of its counterparties)
 * @returns {{mode, nodes: Map, edges: Map, paths: Array<{dir, index, hashes, side}>, expansions: Array, skipped: string[]}}
 */
export function buildGraph({ start, routes = null, paths = [], around = null, expansions = [] }) {
  const byDir = routes ?? { shared: paths };
  const nodes = new Map();
  const edges = new Map();
  const mode = DIRECTIONS.some((d) => byDir[d]?.length) ? 'paths' : 'around';
  const node = (a, kind, extra = {}) => {
    let n = nodes.get(a.hash);
    if (!n) {
      n = {
        id: a.hash, hash: a.hash, address: a, role: roleOf(a), kind, start: a.hash === start.hash,
        live: a.live ? (a.liveLookedUp ? 'read' : 'added') : null, contextOf: null, dirs: new Set(), ...extra,
      };
      nodes.set(a.hash, n);
    }
    return n;
  };
  const flow = (f, kind, ref) => {
    const id = edgeId(f.from, f.to);
    let e = edges.get(id);
    if (!e) { e = { id, from: f.from, to: f.to, kind, flows: [], refs: [], dirs: new Set(), late: new Set() }; edges.set(id, e); }
    else if (kind === 'context' && e.kind !== 'context') return false; // already drawn as part of a route
    if (!e.flows.some((x) => flowKey(x) === flowKey(f))) e.flows.push(f);
    if (ref) {
      e.dirs.add(ref.dir);
      if (!e.refs.some((r) => r.dir === ref.dir && r.path === ref.path && r.hop === ref.hop)) e.refs.push(ref);
    }
    return true;
  };

  const visible = [];
  if (mode === 'paths') {
    for (const dir of DIRECTIONS) {
      (byDir[dir] ?? []).forEach((p, pi) => {
        p.nodes.forEach((a) => node(a, 'path').dirs.add(dir));
        p.steps.forEach((st, hi) => { for (const f of st.flows) flow(f, 'path', { dir, path: pi, hop: hi }); });
        // legs whose dates do not fit, on the arrow the money would have taken
        const money = moneyOf(p, dir);
        const late = lateLegs(p, money);
        const hashes = p.nodes.map((a) => a.hash);
        for (const i of late?.keys() ?? []) {
          const id = money === 'sent' ? edgeId(hashes[i], hashes[i + 1]) : edgeId(hashes[i + 1], hashes[i]);
          edges.get(id)?.late.add(dir);
        }
        // which side of the searched address the route is drawn on: money coming in on the left
        const first = p.steps[0]?.flows ?? [];
        const outFirst = first.some((f) => f.from === hashes[0]);
        const side = money === 'received' ? -1 : money === 'sent' ? 1 : outFirst ? 1 : -1;
        visible.push({ dir, index: pi, hashes, side });
      });
    }
  } else if (around?.found) {
    node(around.center ?? start, 'around');
    for (const cp of around.counterparties ?? []) {
      node(cp.address, 'around');
      for (const f of cp.flows) flow(f, 'around');
    }
  } else {
    node(start, 'around');
  }

  const done = [];
  const skipped = [];
  for (const x of expansions) {
    if (!nodes.has(x.hash) || !x.n?.found) { skipped.push(x.hash); continue; }
    const added = [];
    let newEdges = 0;
    for (const cp of x.n.counterparties ?? []) {
      if (!nodes.has(cp.address.hash)) {
        node(cp.address, 'context', { contextOf: x.hash });
        added.push(cp);
      }
      for (const f of cp.flows) if (!edges.has(edgeId(f.from, f.to))) { flow(f, 'context'); newEdges++; }
    }
    done.push({ hash: x.hash, n: x.n, added, newEdges });
  }

  for (const e of edges.values()) {
    e.flows.sort((a, b) => b.usd - a.usd || String(a.asset).localeCompare(String(b.asset)));
    e.usd = e.flows.reduce((s, f) => s + (f.usd ?? 0), 0);
    e.live = e.flows.some((f) => f.live);
    e.assets = [...new Set(e.flows.map((f) => f.asset))];
  }
  return { mode, nodes, edges, paths: visible, expansions: done, skipped, start: start.hash };
}

/** Lane order for paths: a depth-first walk of their prefix tree, children in first-seen order. */
export function laneOrder(hashLists) {
  const root = { kids: new Map(), ends: [] };
  hashLists.forEach((hs, k) => {
    let n = root;
    for (const x of hs.slice(1)) {
      if (!n.kids.has(x)) n.kids.set(x, { kids: new Map(), ends: [] });
      n = n.kids.get(x);
    }
    n.ends.push(k);
  });
  const out = [];
  const walk = (n) => { out.push(...n.ends); for (const c of n.kids.values()) walk(c); };
  walk(root);
  return out;
}

/** Half the width of a label in the graph's 11.5 px monospace font, in pixels. */
export const labelHalf = (text) => Math.max(...String(text).split('\n').map((l) => l.length)) * 3.45 + 4;

/** Below this container width routes run top to bottom (graph.js can raise it: setNarrowBelow). */
export const NARROW_BELOW = 560;

/**
 * Spacing in CSS pixels at zoom 1, by container width. `nodeHalf` and
 * `edgeHalf` are the widest node and arrow labels (labelHalf): left to right,
 * the gap between hop positions is just wide enough for an arrow label to sit
 * between two node labels, so short labels give a more compact drawing.
 */
export function metricsFor(width, mode, { nodeHalf = 56, edgeHalf = 34, contextHalf = 45, twoLine = true, narrowBelow = NARROW_BELOW } = {}) {
  const narrow = width < narrowBelow;
  // around mode: the amount sits half way, between the two node labels
  const aroundAlong = Math.round(Math.max(narrow ? 132 : 170, 2 * (nodeHalf + edgeHalf + 4)));
  const aroundAcross = (narrow ? 62 : 74) + (twoLine ? 12 : 0);
  if (!narrow) {
    const along = Math.round(Math.min(200, Math.max(172, 2 * (nodeHalf + edgeHalf + 12))));
    // added counterparties: one row, each just wider than its label
    const bandStep = Math.round(Math.min(132, Math.max(92, 2 * contextHalf + 12)));
    return { narrow, flip: false, along, across: 92, bandStep, perRow: 8, aroundAlong, aroundAcross };
  }
  // narrow: routes run top to bottom, with labels to the right of each address
  // (below it they would cover arrows pointing up), close enough together that
  // a four-hop route on each side still reads on a phone, and added
  // counterparties in one column; around mode stays left to right
  return { narrow, flip: mode === 'paths', along: 90, across: 140, bandStep: 58, perRow: 8, aroundAlong, aroundAcross, aroundBandStep: Math.round(Math.min(124, Math.max(88, 2 * contextHalf + 8))), aroundPerRow: 3 };
}

/**
 * Positions for every node of `g`.
 * @returns {{pos: Map<string, {x, y}>, flip: boolean, bands: Array}}
 */
/**
 * Columns and lanes for one side's routes (the layout of a single result before
 * there were three answers): the searched address at column 0, flagged ends at
 * the last column, a lane per route in prefix-tree order, nodes at the mean lane
 * of their routes, pushed apart within a column. Writes {col, lane} into `out`
 * (columns multiplied by `sign`), with the searched address's lane at 0; returns
 * the flagged ends moved to the last column.
 */
function placeSide(paths, g, sign, out) {
  const pushed = new Set();
  if (!paths.length) return pushed;
  const order = laneOrder(paths.map((p) => p.hashes));
  const laneOf = new Map(order.map((k, l) => [k, l]));
  const last = Math.max(...paths.map((p) => p.hashes.length - 1));
  const col = new Map(), lanes = new Map(), firstLane = new Map();
  paths.forEach((p, k) => p.hashes.forEach((hash, i) => {
    const end = i === p.hashes.length - 1 && g.nodes.get(hash)?.role === 'flagged';
    const c = i === 0 ? 0 : end ? last : i;
    if (end && i !== last) pushed.add(hash);
    col.set(hash, Math.min(col.get(hash) ?? Infinity, c));
    if (!lanes.has(hash)) lanes.set(hash, []);
    lanes.get(hash).push(laneOf.get(k));
    firstLane.set(hash, Math.min(firstLane.get(hash) ?? Infinity, laneOf.get(k)));
  }));
  const ideal = new Map([...lanes].map(([hash, ls]) => [hash, ls.reduce((s, x) => s + x, 0) / ls.length]));
  const byCol = new Map();
  for (const [hash, c] of col) { if (!byCol.has(c)) byCol.set(c, []); byCol.get(c).push(hash); }
  const placed = new Map();
  for (const [c, hs] of byCol) {
    hs.sort((x, y) => ideal.get(x) - ideal.get(y) || firstLane.get(x) - firstLane.get(y) || (x < y ? -1 : 1));
    const v = [];
    hs.forEach((x, j) => { v[j] = j === 0 ? ideal.get(x) : Math.max(ideal.get(x), v[j - 1] + 1); });
    const shift = hs.reduce((s, x, j) => s + (v[j] - ideal.get(x)), 0) / hs.length;
    hs.forEach((x, j) => placed.set(x, { col: c * sign, lane: v[j] - shift }));
  }
  const zero = placed.get(paths[0].hashes[0])?.lane ?? 0; // the searched address sits on lane 0 on both sides
  for (const [hash, p] of placed) if (!out.has(hash)) out.set(hash, { col: p.col, lane: p.lane - zero });
  for (const hash of [...pushed]) if (col.get(hash) !== last) pushed.delete(hash);
  return pushed;
}

export function layoutGraph(g, m) {
  const P = new Map(); // id -> {a: along, c: across}, in pixels
  const across = g.mode === 'around' && m.aroundAcross ? m.aroundAcross : m.across;
  let pushed = new Set();
  if (g.mode === 'paths') {
    // one copy of each route (a shared route is often a directed one again)
    const seen = new Set();
    const uniq = g.paths.filter((p) => { const k = p.hashes.join(); if (seen.has(k)) return false; seen.add(k); return true; });
    const side = new Map(); // address -> -1 (left) or 1 (right), the searched address excepted
    const groups = new Map([[-1, []], [1, []]]);
    const bridging = [];
    for (const p of uniq) {
      const inner = p.hashes.slice(1);
      const sides = new Set(inner.map((x) => side.get(x)).filter((s) => s !== undefined));
      let s = p.side;
      if (sides.size === 2 || (p.dir !== 'shared' && sides.size === 1 && !sides.has(p.side))) { bridging.push(p); continue; }
      if (sides.size === 1) s = [...sides][0];
      groups.get(s).push(p);
      for (const x of inner) if (!side.has(x)) side.set(x, s);
    }
    const out = new Map([[g.start, { col: 0, lane: 0 }]]);
    for (const [s, paths] of groups) for (const x of placeSide(paths, g, s, out)) pushed.add(x);
    // routes that join the two sides: their other addresses on new lanes above, between their neighbours
    for (const p of bridging) {
      const lanes = [...out.values()].map((v) => v.lane);
      let lane = Math.min(...lanes) - 1;
      const idx = p.hashes.map((x, i) => (out.has(x) ? i : -1)).filter((i) => i >= 0);
      p.hashes.forEach((x, i) => {
        if (out.has(x)) return;
        const prev = Math.max(...idx.filter((j) => j < i));
        const next = idx.filter((j) => j > i)[0];
        const cp = out.get(p.hashes[prev]).col;
        const c = next === undefined ? cp + p.side * (i - prev) : cp + (out.get(p.hashes[next]).col - cp) * (i - prev) / (next - prev);
        const col = Math.round(c);
        while ([...out.values()].some((v) => v.col === col && Math.abs(v.lane - lane) < 1)) lane -= 1;
        out.set(x, { col, lane });
      });
    }
    for (const [hash, v] of out) P.set(hash, { a: v.col * m.along, c: v.lane * across });
  } else {
    const center = [...g.nodes.values()].find((n) => n.kind === 'around' && n.start) ?? [...g.nodes.values()][0];
    P.set(center.id, { a: 0, c: 0 });
    const sides = { in: [], out: [] };
    for (const n of g.nodes.values()) {
      if (n.kind !== 'around' || n === center) continue;
      let inUsd = 0, outUsd = 0;
      for (const e of g.edges.values()) {
        if (e.from === n.id && e.to === center.id) inUsd += e.usd;
        if (e.to === n.id && e.from === center.id) outUsd += e.usd;
      }
      (inUsd >= outUsd ? sides.in : sides.out).push({ n, usd: inUsd + outUsd });
    }
    const along = m.aroundAlong ?? m.along;
    for (const [side, list] of Object.entries(sides)) {
      // largest first, from the top (or the left), centred on the searched address
      list.sort((x, y) => y.usd - x.usd || (x.n.id < y.n.id ? -1 : 1));
      list.forEach((x, j) => P.set(x.n.id, { a: (side === 'in' ? -1 : 1) * along, c: (j - (list.length - 1) / 2) * across }));
    }
  }

  // Expansions: new rows beyond the outermost row, on the side of their address.
  const base = [...P.values()].map((p) => p.c);
  const mid = (Math.min(...base) + Math.max(...base)) / 2;
  let lo = Math.min(...base), hi = Math.max(...base);
  const aMin = Math.min(...[...P.values()].map((p) => p.a)), aMax = Math.max(...[...P.values()].map((p) => p.a));
  const sideOf = new Map();
  const bandStep = g.mode === 'around' && m.aroundBandStep ? m.aroundBandStep : m.bandStep;
  const perRow = g.mode === 'around' && m.aroundPerRow ? m.aroundPerRow : m.perRow;
  const bands = [];
  for (const x of g.expansions) {
    const at = P.get(x.hash);
    if (!at || !x.added.length) continue;
    const side = sideOf.get(x.hash) ?? (at.c <= mid ? -1 : 1);
    const inOf = (cp) => cp.flows.filter((f) => f.to === x.hash).reduce((s, f) => s + f.usd, 0);
    const outOf = (cp) => cp.flows.filter((f) => f.from === x.hash).reduce((s, f) => s + f.usd, 0);
    const senders = x.added.filter((cp) => inOf(cp) >= outOf(cp)).sort((p, q) => p.usd - q.usd);
    const receivers = x.added.filter((cp) => inOf(cp) < outOf(cp)).sort((p, q) => q.usd - p.usd);
    const list = [...senders, ...receivers];
    const rows = Math.ceil(list.length / perRow);
    for (let r = 0; r < rows; r++) {
      const row = list.slice(r * perRow, (r + 1) * perRow);
      const c = side < 0 ? lo - across * (r + 1) : hi + across * (r + 1);
      // centred on the address, but kept inside the drawing's extent when it fits,
      // so adding context does not make the whole drawing wider than it must be;
      // a second row (only on small screens) is offset by half a step
      const half = ((row.length - 1) / 2) * bandStep;
      const centre = 2 * half <= aMax - aMin ? Math.min(aMax - half, Math.max(aMin + half, at.a)) : (aMin + aMax) / 2;
      const stagger = r % 2 ? bandStep / 2 : 0;
      row.forEach((cp, j) => {
        P.set(cp.address.hash, { a: centre + stagger + (j - (row.length - 1) / 2) * bandStep, c });
        sideOf.set(cp.address.hash, side);
      });
    }
    if (side < 0) lo -= across * rows; else hi += across * rows;
    bands.push({ hash: x.hash, side, rows, count: list.length });
  }

  const pos = new Map();
  for (const [id, p] of P) pos.set(id, m.flip ? { x: p.c, y: p.a } : { x: p.a, y: p.c });
  // sides: for added counterparties, -1 above (or left of) the lanes, 1 below (or right of) them
  // pushed: addresses on the list moved out to their side's last position (arrows to them may bend)
  return { pos, flip: !!m.flip, bands, sides: sideOf, pushed };
}

/** The node label: short address, and the name on a second line when there is one. */
export function nodeLabel(a, narrow) {
  const short = a.hash.length > 12 ? `${a.hash.slice(0, 6)}…${a.hash.slice(-4)}` : a.hash;
  const max = narrow ? NAME_CHARS.narrow : NAME_CHARS.wide;
  const name = a.label ? String(a.label).trim() : '';
  if (!name) return short;
  return `${short}\n${name.length > max ? `${name.slice(0, max - 1).trimEnd()}…` : name}`;
}

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const word = (n) => ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'][n] ?? n.toLocaleString('en-US');

const DIR_WORDS = { received: 'Received from', sent: 'Sent to', shared: 'Shared counterparties' };

/** The text alternative: what is drawn, in one or two sentences. */
export function describeGraph(g, { dir = null, short = (h) => h } = {}) {
  const count = g.nodes.size, arrows = g.edges.size;
  const ctx = [...g.nodes.values()].filter((n) => n.kind === 'context').length;
  const ctxText = ctx
    ? ` It also shows ${plural(ctx, 'counterparty', 'counterparties')} added for context, around ${g.expansions.filter((x) => x.added.length).map((x) => short(x.hash)).join(' and ')}.`
    : '';
  if (g.mode === 'paths') {
    const by = Object.fromEntries(DIRECTIONS.map((d) => [d, g.paths.filter((p) => p.dir === d).length]));
    const parts = DIRECTIONS.filter((d) => by[d]).map((d) => `${DIR_WORDS[d]} ${by[d]}`);
    const lit = dir ? ` ${DIR_WORDS[dir]} is highlighted${by[dir] ? '' : ', and has no route'}.` : '';
    return `Graph of the routes of all three answers (${parts.join(', ')}): ${plural(count, 'address', 'addresses')}, ${plural(arrows, 'arrow')}. Arrows point the way the money moved.${lit}${ctxText} The side panel lists every address and transfer of the highlighted answer.`;
  }
  const cps = [...g.nodes.values()].filter((n) => n.kind === 'around' && !n.start).length;
  return `Graph of ${short(g.start)} and its ${cps === 1 ? 'one counterparty' : `${word(cps)} largest counterparties`} by approximate USD: ${plural(count, 'address', 'addresses')}, ${plural(arrows, 'arrow')}. Arrows point the way the money moved.${ctxText} Select an address to list its transfers in the side panel.`;
}

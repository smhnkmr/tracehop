// The result graph: the returned paths drawn as one graph above the per-path
// list, or, when no path was found, the searched address and its largest
// counterparties. Content and positions come from ui/graph-model.js; this file
// draws them with Cytoscape.js (vendor/cytoscape/, loaded only when a result
// has something to draw) and handles the controls, the address and arrow
// cards, the links to the list below, colours and resizing.
//
// Nothing here searches or recomputes paths. "Show its counterparties" asks
// Relate through ctx.fetchCounterparties (the neighbourhood query).
//
// Test hook: graphState() returns what is drawn as plain data, and
// graphPoint(id) where an element is on screen, for test/ui-checks.js.

import { h, copyButton } from './dom.js';
import * as F from './format.js';
import { roleTags } from './route.js';
import { flowLiveMark } from './live.js';
import { buildGraph, layoutGraph, metricsFor, nodeLabel, labelHalf, describeGraph, usdShort, edgeWidth, edgeId } from './graph-model.js';

const LIB_URL = new URL('../vendor/cytoscape/cytoscape.esm.min.js', import.meta.url).href;
let lib = null;
/** Loads Cytoscape once. The page never waits for it before showing a result. */
export function loadGraphLibrary() {
  lib ??= import(LIB_URL).then((m) => m.default).catch((err) => { lib = null; throw err; });
  return lib;
}

const live = new Set(); // graphs created and not yet released
let current = null; // the most recent one
let seq = 0;

/** Ends every graph that is no longer in the document (called after a result is replaced). */
export function releaseDetachedGraphs() {
  for (const g of live) if (!g.el.isConnected) g.destroy();
}

const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const coarse = () => matchMedia('(pointer: coarse)').matches;
const MAX_FIT_ZOOM = 1.1;

function readColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
  return {
    sheet: v('--sheet', '#fbfcfa'), paper: v('--paper', '#eef2ec'), ink: v('--ink', '#17243a'), ink2: v('--ink-2', '#4b596b'),
    rule: v('--rule', '#cdd7dd'), ruleStrong: v('--rule-strong', '#9eb0bd'), route: v('--route', '#1e5aa0'), routeSoft: v('--route-soft', '#dde7f3'),
    red: v('--red', '#b42a20'), ochre: v('--ochre', '#7f5f14'), live: v('--live', '#2c6a3a'),
    mono: v('--mono', 'monospace'),
  };
}

function graphStyle(c) {
  const label = {
    'font-family': c.mono, 'font-size': 11, 'line-height': 1.2, color: c.ink,
    'text-background-color': c.sheet, 'text-background-padding': '2px', 'text-background-shape': 'round-rectangle',
  };
  return [
    { selector: 'node', style: {
      ...label, shape: 'ellipse', width: 14, height: 14, 'background-color': c.route, 'border-width': 0,
      label: 'data(label)', 'text-valign': 'bottom', 'text-halign': 'center', 'text-margin-y': 5,
      'text-wrap': 'wrap', 'text-max-width': '260px', 'text-background-opacity': 0.9,
      'overlay-opacity': 0, 'underlay-opacity': 0, 'underlay-padding': 7, 'underlay-color': c.route, 'underlay-shape': 'ellipse',
    } },
    { selector: 'node[role = "hub"]', style: { shape: 'diamond', width: 19, height: 19, 'background-color': c.ochre } },
    { selector: 'node[role = "flagged"]', style: { shape: 'rectangle', width: 19, height: 19, 'background-color': c.red } },
    { selector: 'node.around[role = "plain"], node.context[role = "plain"]', style: { 'background-color': c.ink2 } },
    { selector: 'node.context', style: { width: 11, height: 11, color: c.ink2, opacity: 0.88 } },
    { selector: 'node.context[role = "hub"], node.context[role = "flagged"]', style: { width: 15, height: 15 } },
    { selector: 'node.start', style: { width: 26, height: 26, 'background-color': c.sheet, 'border-width': 5, 'border-color': c.route } },
    { selector: 'node.start[role = "hub"]', style: { shape: 'ellipse', 'border-color': c.ochre } },
    { selector: 'node.start[role = "flagged"]', style: { shape: 'rectangle', width: 24, height: 24, 'background-color': c.red, 'border-width': 4, 'border-color': c.route } },
    // top to bottom: labels to the right, so arrows coming up into an address stay visible
    { selector: 'node.lr', style: { 'text-halign': 'right', 'text-valign': 'center', 'text-margin-x': 6, 'text-margin-y': 0 } },
    { selector: 'node.lt', style: { 'text-valign': 'top', 'text-margin-y': -5 } },
    { selector: 'node.ll', style: { 'text-halign': 'left', 'text-margin-x': -6 } },
    { selector: 'node.live', style: { 'outline-width': 2, 'outline-style': 'dashed', 'outline-color': c.live, 'outline-offset': 3, 'outline-opacity': 1 } },
    { selector: 'node.sel', style: { 'underlay-opacity': 0.28 } },
    { selector: 'edge', style: {
      ...label, 'curve-style': 'bezier', 'control-point-step-size': 56, width: 'data(w)',
      'line-color': c.route, 'target-arrow-shape': 'triangle', 'target-arrow-color': c.route, 'arrow-scale': 1,
      label: 'data(label)', 'text-margin-x': 'data(lx)', 'text-margin-y': 'data(ly)', 'text-background-opacity': 1, 'text-background-padding': '3px',
      'overlay-opacity': 0, 'underlay-opacity': 0, 'underlay-padding': 6, 'underlay-color': c.route,
    } },
    { selector: 'edge.bent', style: { 'curve-style': 'round-segments', 'segment-weights': 'data(segw)', 'segment-distances': 'data(segd)', 'segment-radii': 14, 'edge-distances': 'node-position' } },
    { selector: 'edge.around', style: { 'line-color': c.ink2, 'target-arrow-color': c.ink2 } },
    { selector: 'edge.context', style: { 'line-color': c.ink2, 'target-arrow-color': c.ink2, opacity: 0.7 } },
    { selector: 'edge.live', style: { 'line-style': 'dashed', 'line-dash-pattern': [7, 4], 'line-color': c.live, 'target-arrow-color': c.live } },
    { selector: 'edge.linked, edge.sel', style: { 'underlay-opacity': 0.28, 'z-index': 10, 'text-background-color': c.routeSoft } },
  ];
}

const short = F.shortHash;

/**
 * The graph section of one result. Returns at once; the drawing appears when
 * the library has loaded and the section has a size.
 * @param {object} spec {start: address, paths: path[] (all of the result's paths),
 *   around: neighbourhood result when no path was found, else null}
 * @param {object} ctx {onSearch(hash), fetchCounterparties(hash): Promise<neighbourhood>,
 *   onCypher(steps): the statements behind what is drawn beyond the result itself}
 */
export function renderGraph(spec, ctx) {
  const id = `gx${++seq}`;
  const state = { show: 'all', expansions: [], sel: null, status: 'loading', draws: 0, g: null, layout: null, width: 0, busy: new Set() };
  const totalPaths = spec.paths.length;
  const mode = totalPaths ? 'paths' : 'around';
  let cy = null, ro = null, mq = null, pathsEl = null, hoverHop = null;

  const summary = h('p.gx-summary', { id: `${id}-sum` }, mode === 'paths' ? 'Drawing the paths as a graph…' : 'Drawing the address and its counterparties…');
  const canvas = h('div.gx-cy', { role: 'img', 'aria-labelledby': `${id}-sum` });
  const status = h('p.gx-status', null, 'Drawing…');
  const stage = h('div.gx-stage', null, canvas, status);
  const card = h('div.gx-card', { hidden: true, id: `${id}-card` });
  const legend = h('div.gx-legend', { 'aria-label': 'Legend' });
  const pathBtns = totalPaths > 1
    ? h('div.gx-seg', { role: 'group', 'aria-label': 'Paths to draw' },
      [['all', totalPaths === 2 ? 'Both paths' : `All ${F.word(totalPaths)} paths`], ...spec.paths.map((_, i) => [i, `Path ${i + 1}`])].map(([v, text]) =>
        h('button.gx-btn', { type: 'button', dataset: { show: String(v) }, 'aria-pressed': String(v === 'all'), onclick: () => setShow(v) }, text)))
    : null;
  const viewBtn = (action, text, label, onclick) => h('button.gx-btn', { type: 'button', dataset: { gx: action }, 'aria-label': label ?? null, title: label ?? null, onclick }, text);
  const tools = h('div.gx-tools', null,
    viewBtn('zoom-out', '−', 'Zoom out', () => zoomBy(1 / 1.3)),
    viewBtn('zoom-in', '+', 'Zoom in', () => zoomBy(1.3)),
    viewBtn('fit', 'Fit', 'Fit the whole graph in view', () => fit()),
    viewBtn('reset', 'Reset view', null, () => reset()));
  const hint = h('p.gx-hint', null, coarse()
    ? 'Use two fingers to move or zoom the graph. Tap an address or an arrow for details.'
    : 'Drag to move the graph. Hold Ctrl and scroll, or pinch, to zoom. Click an address or an arrow for details.');
  const el = h('section.gx', { 'aria-labelledby': `${id}-title`, dataset: { graph: 'loading', mode, draws: '0' } },
    h('div.gx-head', null,
      h('h3.gx-title', { id: `${id}-title` }, mode === 'paths' ? (totalPaths > 1 ? 'The paths as one graph' : 'The path as a graph') : 'What is around this address'),
      summary),
    h('div.gx-bar', null, pathBtns, tools),
    stage, card, h('div.gx-foot', null, legend, hint));

  // ------------------------------------------------------------ wheel and touch
  // Plain scrolling over the graph scrolls the page; Ctrl (or Cmd) + scroll,
  // and a trackpad pinch, which arrives as Ctrl + wheel, zoom the graph. On
  // touch screens one finger scrolls the page and two fingers move or zoom.
  stage.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) { e.stopPropagation(); return; } // Cytoscape listens below this element
    e.preventDefault(); // never zoom the whole page from over the graph
  }, { capture: true, passive: false });
  stage.addEventListener('touchstart', (e) => { cy?.userPanningEnabled(e.touches.length >= 2); }, { capture: true, passive: true });
  // After one finger has scrolled the page the touchend cannot be cancelled, but
  // Cytoscape cancels every touchend, and the browser logs an intervention for it.
  stage.addEventListener('touchend', (e) => { if (!e.cancelable) e.preventDefault = () => {}; }, { capture: true, passive: true });
  stage.addEventListener('mousedown', () => { cy?.userPanningEnabled(true); }, { capture: true });

  // ------------------------------------------------------------ drawing
  /** Spacing for this container and these labels (context addresses do not move the rest). */
  function metricsOf(g) {
    const w = stage.clientWidth || 800;
    const narrow = metricsFor(w, mode).narrow;
    let nodeHalf = 0, edgeHalf = 0, contextHalf = 0, twoLine = false;
    for (const n of g?.nodes.values() ?? []) {
      const half = labelHalf(nodeLabel(n.address, narrow));
      if (n.kind === 'context') contextHalf = Math.max(contextHalf, half);
      else { nodeHalf = Math.max(nodeHalf, half); twoLine ||= !!n.address.label; }
    }
    for (const e of g?.edges.values() ?? []) if (e.kind !== 'context') edgeHalf = Math.max(edgeHalf, labelHalf(`≈ ${usdShort(e.usd)}`));
    return metricsFor(w, mode, { nodeHalf, edgeHalf, contextHalf, twoLine });
  }

  function elementsFor(g, layout, m) {
    const els = [];
    for (const n of g.nodes.values()) {
      const p = layout.pos.get(n.id) ?? { x: 0, y: 0 };
      // labels of added counterparties above (or left of) the lanes go on their far side, away from their lines
      const away = layout.sides?.get(n.id) < 0 ? (layout.flip ? 'll' : 'lt') : '';
      els.push({ group: 'nodes', data: { id: n.id, label: nodeLabel(n.address, m.narrow), role: n.role, kind: n.kind }, position: { x: p.x, y: p.y },
        classes: [n.kind, n.start ? 'start' : '', n.live ? 'live' : '', layout.flip ? 'lr' : '', away].filter(Boolean).join(' ') });
    }
    for (const e of g.edges.values()) {
      // arrows added for context carry no amount: their card has it, and the drawing stays legible
      const label = e.kind === 'context' ? '' : `≈ ${usdShort(e.usd)}`;
      const data = { id: e.id, source: e.from, target: e.to, w: edgeWidth(e.usd), kind: e.kind, label, lx: 0, ly: 0 };
      const bend = e.kind === 'path' ? bendFor(g, e, layout, m, label) : null;
      if (bend) Object.assign(data, bend);
      els.push({ group: 'edges', data, classes: [e.kind, e.live ? 'live' : '', bend ? 'bent' : ''].filter(Boolean).join(' ') });
    }
    return els;
  }

  /**
   * An arrow that skips hop positions (to an address on the list drawn at the
   * far end) turns into the far address's lane half a step after leaving the
   * near one and runs along that lane, instead of cutting across other lanes.
   * Two such arrows between one pair run side by side.
   * Returns Cytoscape segment weights and distances, or null for a plain arrow.
   */
  function bendFor(g, e, layout, m, label) {
    const s = layout.pos.get(e.from), t = layout.pos.get(e.to);
    const A = layout.flip ? 'y' : 'x', C = layout.flip ? 'x' : 'y';
    if (Math.abs(t[A] - s[A]) <= m.along * 1.5) return null;
    const [lo, hi] = s[A] < t[A] ? [s, t] : [t, s];
    const pair = g.edges.has(edgeId(e.to, e.from));
    const off = pair ? (e.from < e.to ? 11 : -11) : 0;
    const b1 = { [A]: lo[A] + m.along / 2, [C]: hi[C] + off };
    const b2 = { [A]: hi[A] - m.along / 2, [C]: hi[C] + off };
    const pts = s === lo ? [b1, b2] : [b2, b1];
    const dx = t.x - s.x, dy = t.y - s.y, L2 = dx * dx + dy * dy, L = Math.sqrt(L2);
    const segw = [], segd = [];
    for (const p of pts) {
      segw.push(((p.x - s.x) * dx + (p.y - s.y) * dy) / L2);
      segd.push(((p.x - s.x) * -dy + (p.y - s.y) * dx) / L); // Cytoscape's normal is (-dy, dx) / L
    }
    const out = { segw, segd };
    if (pair) {
      // the label sits on the middle of the run; push the two apart across the lane
      const halfAcross = layout.flip ? labelHalf(label) : 8.5;
      const push = Math.sign(off) * Math.max(0, halfAcross + 2 - Math.abs(off));
      if (layout.flip) out.lx = Math.round(push); else out.ly = Math.round(push);
    }
    return out;
  }

  /** Two arrows between the same pair bow apart; push their labels further apart along the bow. */
  function placePairLabels() {
    cy.edges().forEach((e) => {
      if (e.hasClass('bent')) return; // placed by bendFor
      const label = e.data('label');
      if (!label || cy.getElementById(edgeId(e.data('target'), e.data('source'))).empty()) { e.data({ lx: 0, ly: 0 }); return; }
      const s = e.source().position(), t = e.target().position(), m = e.midpoint();
      let dx = m.x - (s.x + t.x) / 2, dy = m.y - (s.y + t.y) / 2;
      const len = Math.hypot(dx, dy) || 1;
      dx /= len; dy /= len;
      const w = label.length * 6.7 + 8, hgt = 17;
      const push = Math.abs(dx) * (w / 2) + Math.abs(dy) * (hgt / 2) + 1;
      e.data({ lx: Math.round(dx * push), ly: Math.round(dy * push) });
    });
  }

  function draw({ keepView = false } = {}) {
    if (!cy) return;
    const g = buildGraph({ start: spec.start, paths: spec.paths, show: state.show, around: spec.around, expansions: state.expansions });
    const m = metricsOf(g);
    const layout = layoutGraph(g, m);
    state.g = g; state.layout = layout; state.metrics = m;
    cy.batch(() => {
      cy.elements().remove();
      cy.add(elementsFor(g, layout, m));
    });
    placePairLabels();
    // what is drawn now decides which statements "How this was answered" lists
    ctx.onCypher?.(g.expansions.filter((x) => x.added.length || x.newEdges).flatMap((x) => (x.n.cypher ?? []).map((s) => ({ ...s, title: `Counterparties of ${short(x.hash)}, added to the graph` }))));
    if (state.sel && cy.getElementById(state.sel).empty()) closeCard();
    else if (state.sel) cy.getElementById(state.sel).addClass('sel');
    summary.textContent = describeGraph(g, { totalPaths, short });
    renderLegend(g);
    pathBtns?.querySelectorAll('[data-show]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.show === String(state.show))));
    el.dataset.orientation = layout.flip ? 'top-to-bottom' : 'left-to-right';
    el.dataset.draws = String(++state.draws);
    if (!keepView) sizeAndFit();
  }

  function sizeAndFit() {
    if (!cy) return;
    const W = stage.clientWidth;
    const m = state.metrics ?? metricsOf(state.g);
    const pad = m.narrow ? 16 : 26;
    const bb = cy.elements().boundingBox({ includeLabels: true, includeOverlays: false });
    const zoomW = Math.min(MAX_FIT_ZOOM, (W - 2 * pad) / Math.max(bb.w, 1));
    const minH = m.narrow ? 220 : 210;
    const maxH = Math.round(Math.min(m.narrow ? innerHeight * 0.72 : 620, 640));
    const H = Math.max(minH, Math.min(maxH, Math.ceil(bb.h * zoomW + 2 * pad)));
    if (canvas.style.height !== `${H}px`) { canvas.style.height = `${H}px`; cy.resize(); }
    fit(pad);
  }

  function fit(pad = state.metrics?.narrow ? 16 : 26) {
    if (!cy) return;
    cy.fit(undefined, pad);
    if (cy.zoom() > MAX_FIT_ZOOM) { cy.zoom(MAX_FIT_ZOOM); cy.center(); }
  }

  function zoomBy(f) {
    if (!cy) return;
    const level = Math.min(cy.maxZoom(), Math.max(cy.minZoom(), cy.zoom() * f));
    cy.zoom({ level, renderedPosition: { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 } });
  }

  function setShow(v) {
    state.show = v;
    clearLinks();
    draw();
  }

  function reset() {
    state.show = 'all';
    state.expansions = [];
    closeCard();
    clearLinks();
    draw();
  }

  // ------------------------------------------------------------ legend
  function renderLegend(g) {
    const nodes = [...g.nodes.values()], edges = [...g.edges.values()];
    const item = (key, swatch, text) => h('span.gx-key', { dataset: { key } }, swatch, h('span', null, text));
    const sw = (cls) => h(`span.gx-sw.${cls}`, { 'aria-hidden': 'true' });
    const startRole = g.nodes.get(g.start)?.role ?? 'plain';
    const items = [item('start', sw(`sw-start${startRole === 'plain' ? '' : `.sw-start-${startRole}`}`), 'Address you searched')];
    if (nodes.some((n) => n.role === 'flagged')) items.push(item('flagged', sw('sw-flagged'), 'On the sanctions list'));
    if (nodes.some((n) => n.role === 'plain' && !n.start && n.kind === 'path')) items.push(item('plain', sw('sw-plain'), 'Address on a path'));
    if (nodes.some((n) => n.role === 'plain' && !n.start && n.kind !== 'path')) items.push(item('other', sw('sw-other'), 'Counterparty'));
    if (nodes.some((n) => n.role === 'hub' && !n.start)) items.push(item('hub', sw('sw-hub'), 'Hub: paths never pass through it'));
    items.push(item('arrow', sw(g.mode === 'paths' ? 'sw-arrow' : 'sw-arrow-other'), 'Money moved this way; a thicker line is more USD'));
    if (edges.some((e) => e.kind === 'context') || nodes.some((n) => n.kind === 'context')) items.push(item('context', sw('sw-context'), 'Added for context, not part of a path'));
    if (nodes.some((n) => n.live) || edges.some((e) => e.live)) items.push(item('live', sw('sw-live'), 'Added by live lookup'));
    legend.replaceChildren(...items);
  }

  // ------------------------------------------------------------ cards
  function closeCard() {
    state.sel = null;
    cy?.elements().removeClass('sel');
    card.hidden = true;
    card.replaceChildren();
    delete card.dataset.kind;
  }

  const kindWords = (n) => {
    if (n.start) return 'Address you searched';
    if (n.kind === 'path') return n.role === 'flagged' ? 'End of a path, on the sanctions list' : 'Address on a path';
    if (n.kind === 'around') return 'Counterparty of the address you searched';
    return `Counterparty of ${short(n.contextOf)}, added for context`;
  };

  function nodeCard(n) {
    const a = n.address;
    const expanded = state.expansions.some((x) => x.hash === n.hash);
    const isAroundCenter = mode === 'around' && n.start;
    const note = h('p.gx-card-note', { 'aria-live': 'polite' });
    const actions = h('div.gx-card-actions');
    if (!n.start) actions.append(h('button.btn.btn-small', { type: 'button', dataset: { gx: 'search' }, onclick: () => ctx.onSearch?.(n.hash) }, 'Find paths from here'));
    if (!isAroundCenter) {
      const b = h('button.btn.btn-small', { type: 'button', dataset: { gx: 'counterparties' }, 'aria-pressed': String(expanded) }, expanded ? 'Hide its counterparties' : 'Show its counterparties');
      b.addEventListener('click', () => toggleCounterparties(n.hash, b, note));
      actions.append(b);
    } else {
      note.textContent = 'Its largest counterparties are drawn. Neighbours, next to the address above, lists them all.';
    }
    return h('div.gx-card-body', null,
      h('p.gx-card-kind', null, kindWords(n)),
      h('p.gx-card-addr', null, h('span.mono', null, n.hash), copyButton(n.hash)),
      h('p.gx-card-link', null, h('a', { href: F.addressUrl(n.hash), target: '_blank', rel: 'noopener noreferrer' }, 'Open on Blockscout', h('span.vh', null, ' (new tab)'))),
      a.label || roleTags(a).length ? h('div.who', null, a.label ? h('span.name', null, a.label) : null, roleTags(a)) : null,
      actions, note);
  }

  function edgeCard(e) {
    const from = h('span.mono', null, short(e.from)), to = h('span.mono', null, short(e.to));
    const where = e.refs.length
      ? e.refs.map((r) => `hop ${r.hop + 1} of path ${r.path + 1}`).join(', ')
      : null;
    return h('div.gx-card-body', null,
      h('p.gx-card-kind', null, e.kind === 'path' ? `On ${where}` : e.kind === 'context' ? 'Added for context, not part of a path' : 'Between the address you searched and a counterparty'),
      h('p.gx-card-title', null, 'Money moved from ', from, ' to ', to, `: ≈ ${F.usd(e.usd)} in all`),
      h('ul.gx-flows', null, e.flows.map((f) => h('li', null,
        h('strong', null, F.amount(f.amount, f.asset)), ` ≈ ${F.usd(f.usd)}, ${F.plural(f.count, 'transfer')}, ${F.dateRange(f.firstAt, f.lastAt)}`,
        f.live ? ' ' : null, flowLiveMark(f)))),
      e.refs.length && pathsEl ? h('div.gx-card-actions', null, h('button.btn.btn-small', { type: 'button', dataset: { gx: 'to-list' }, onclick: () => linkToList(e, { scroll: true }) }, 'Show this hop in the list')) : null);
  }

  function openCard(kind, elId) {
    cy.elements().removeClass('sel');
    state.sel = elId;
    cy.getElementById(elId).addClass('sel');
    const body = kind === 'node' ? nodeCard(state.g.nodes.get(elId)) : edgeCard(state.g.edges.get(elId));
    card.replaceChildren(
      h('button.icon-btn.gx-close', { type: 'button', title: 'Close', onclick: () => closeCard() }, '×', h('span.vh', null, 'Close')),
      body);
    card.dataset.kind = kind;
    card.dataset.id = elId;
    card.hidden = false;
  }

  async function toggleCounterparties(hash, btn, note) {
    const at = state.expansions.findIndex((x) => x.hash === hash);
    if (at >= 0) {
      state.expansions.splice(at, 1);
      draw();
      btn.setAttribute('aria-pressed', 'false');
      btn.textContent = 'Show its counterparties';
      note.textContent = 'Removed from the drawing.';
      return;
    }
    if (state.busy.has(hash)) return;
    state.busy.add(hash);
    btn.disabled = true;
    btn.textContent = 'Asking Relate…';
    note.textContent = '';
    try {
      const n = await ctx.fetchCounterparties(hash);
      if (!cy) return;
      const probe = buildGraph({ start: spec.start, paths: spec.paths, show: state.show, around: spec.around, expansions: [...state.expansions, { hash, n }] });
      const x = probe.expansions.find((e) => e.hash === hash);
      if (!x || (!x.added.length && !x.newEdges)) {
        btn.textContent = 'Show its counterparties';
        note.textContent = `Nothing to add: its ${n.counterparties.length === 1 ? 'only counterparty is' : `${F.word(n.counterparties.length)} largest counterparties are`} already in the drawing.`;
        return;
      }
      state.expansions.push({ hash, n });
      draw();
      btn.setAttribute('aria-pressed', 'true');
      btn.textContent = 'Hide its counterparties';
      note.textContent = `Added ${F.plural(x.added.length, 'address', 'addresses')} and ${F.plural(x.newEdges, 'arrow')} around ${short(hash)}, out of its ${F.plural(n.counterpartyCount, 'counterparty', 'counterparties')}. Grey lines are context, not part of a path.`;
    } catch (err) {
      btn.textContent = 'Show its counterparties';
      note.textContent = `Could not ask Relate for its counterparties: ${err?.message ?? err}`;
    } finally {
      state.busy.delete(hash);
      btn.disabled = false;
    }
  }

  // ------------------------------------------------------------ links with the list below
  const hopEl = (r) => pathsEl?.querySelector(`.path[data-path-index="${r.path}"] .hop[data-hop="${r.hop + 1}"]`);

  function clearLinks() {
    pathsEl?.querySelectorAll('.hop.is-linked').forEach((x) => x.classList.remove('is-linked'));
  }

  function linkToList(e, { scroll }) {
    clearLinks();
    const hops = e.refs.map(hopEl).filter(Boolean);
    hops.forEach((x) => x.classList.add('is-linked'));
    const first = (state.show !== 'all' && hops.find((x) => x.closest('.path')?.dataset.pathIndex === String(state.show))) || hops[0];
    if (first && scroll) {
      first.focus({ preventScroll: true });
      first.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'center' });
    }
    return hops.length;
  }

  function hopEdges(pi, hi) {
    if (!cy) return null;
    return cy.edges().filter((ed) => state.g.edges.get(ed.id())?.refs.some((r) => r.path === pi && r.hop === hi));
  }

  function onHop(hop) {
    if (hop === hoverHop) return;
    cy?.edges('.linked').removeClass('linked');
    hoverHop = hop;
    if (!hop || !cy) return;
    const pi = Number(hop.closest('.path')?.dataset.pathIndex);
    const hi = Number(hop.dataset.hop) - 1;
    hopEdges(pi, hi)?.addClass('linked');
  }

  /** Wires the per-path list: hovering or focusing a hop highlights its arrows. */
  function attachList(el) {
    pathsEl = el;
    el.addEventListener('mouseover', (e) => onHop(e.target.closest?.('.hop') ?? null));
    el.addEventListener('mouseleave', () => onHop(null));
    el.addEventListener('focusin', (e) => onHop(e.target.closest?.('.hop') ?? null));
    el.addEventListener('focusout', (e) => { if (!el.contains(e.relatedTarget)) onHop(null); });
  }

  // ------------------------------------------------------------ life cycle
  async function mount() {
    let cytoscape;
    try {
      cytoscape = await loadGraphLibrary();
    } catch (err) {
      state.status = 'error';
      el.dataset.graph = 'error';
      status.textContent = 'The graph could not be drawn here. The list below gives every address and transfer.';
      return;
    }
    if (state.destroyed) return;
    cy = cytoscape({
      container: canvas,
      elements: [],
      style: graphStyle(readColors()),
      layout: { name: 'preset' },
      minZoom: 0.15, maxZoom: 3,
      boxSelectionEnabled: false, autoungrabify: true, autounselectify: true,
      userZoomingEnabled: true, userPanningEnabled: true,
    });
    cy.on('tap', 'node', (e) => openCard('node', e.target.id()));
    cy.on('tap', 'edge', (e) => {
      const ed = state.g.edges.get(e.target.id());
      openCard('edge', e.target.id());
      if (ed?.refs.length) linkToList(ed, { scroll: true });
    });
    cy.on('tap', (e) => { if (e.target === cy) { closeCard(); clearLinks(); } });
    cy.on('mouseover', 'node, edge', () => { canvas.style.cursor = 'pointer'; });
    cy.on('mouseout', 'node, edge', () => { canvas.style.cursor = ''; });
    mq = matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', restyle);
    status.hidden = true;
    state.status = 'ready';
    draw();
    el.dataset.graph = 'ready';
  }

  function restyle() {
    if (!cy) return;
    cy.style(graphStyle(readColors()));
    el.dataset.scheme = mq?.matches ? 'dark' : 'light';
  }

  function onResize() {
    const w = stage.clientWidth;
    if (!w || w === state.width) return;
    const before = state.width;
    state.width = w;
    if (!cy && !state.mounting) { state.mounting = true; mount(); return; }
    if (!cy) return;
    cy.resize();
    // switching between left-to-right and top-to-bottom needs new positions
    if (before && metricsFor(before, mode).narrow !== metricsFor(w, mode).narrow) draw();
    else sizeAndFit();
  }

  function destroy() {
    state.destroyed = true;
    ro?.disconnect();
    mq?.removeEventListener('change', restyle);
    cy?.destroy();
    cy = null;
    live.delete(api);
    if (current === api) current = null;
  }

  function snapshot() {
    if (!cy) return { status: state.status, mode, nodes: [], edges: [] };
    const box = (bb) => ({ x1: bb.x1, y1: bb.y1, x2: bb.x2, y2: bb.y2 });
    const nodes = cy.nodes().map((n) => {
      const m = state.g.nodes.get(n.id());
      return { hash: n.id(), kind: m.kind, role: m.role, start: m.start, live: m.live, contextOf: m.contextOf, label: n.data('label'), x: n.position('x'), y: n.position('y'),
        body: box(n.boundingBox({ includeLabels: false, includeOverlays: false })), text: box(n.boundingBox({ includeNodes: false, includeLabels: true, includeOverlays: false })) };
    });
    const edges = cy.edges().map((ed) => {
      const m = state.g.edges.get(ed.id());
      const text = ed.data('label');
      return { from: m.from, to: m.to, kind: m.kind, usd: m.usd, label: text, width: ed.data('w'), live: m.live, assets: m.assets,
        flows: m.flows.map((f) => f.id), refs: m.refs.map((r) => [r.path, r.hop]), linked: ed.hasClass('linked'), selected: ed.hasClass('sel'),
        text: text ? box(ed.boundingBox({ includeNodes: false, includeEdges: false, includeLabels: true, includeOverlays: false })) : null };
    });
    // labels that overlap another label or another element's marker (2 px of tolerance)
    const boxes = [
      ...nodes.map((n) => ({ who: `label ${short(n.hash)}`, owner: n.hash, b: n.text })),
      ...nodes.map((n) => ({ who: `marker ${short(n.hash)}`, owner: n.hash, b: n.body, marker: true })),
      ...edges.filter((e) => e.text).map((e) => ({ who: `arrow label ${short(e.from)}>${short(e.to)}`, owner: `${e.from}>${e.to}`, b: e.text })),
    ];
    const overlaps = [];
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const p = boxes[i], q = boxes[j];
        if (p.owner === q.owner || (p.marker && q.marker)) continue;
        const ox = Math.min(p.b.x2, q.b.x2) - Math.max(p.b.x1, q.b.x1), oy = Math.min(p.b.y2, q.b.y2) - Math.max(p.b.y1, q.b.y1);
        if (ox > 2 && oy > 2) overlaps.push(`${p.who} / ${q.who}`);
      }
    }
    const c = readColors();
    return {
      status: state.status, mode, show: state.show, draws: state.draws, orientation: el.dataset.orientation,
      expanded: state.expansions.map((x) => x.hash), summary: summary.textContent,
      zoom: cy.zoom(), size: { w: canvas.clientWidth, h: canvas.clientHeight }, extent: cy.elements().renderedBoundingBox({ includeLabels: true }),
      nodes, edges, overlaps, legend: [...legend.querySelectorAll('[data-key]')].map((x) => x.dataset.key),
      colors: { drawnRoute: cy.$('edge.path').first().style('line-color') ?? null, drawnLabel: cy.nodes().first().style('color'), cssRoute: c.route, cssInk: c.ink },
      card: card.hidden ? null : { kind: card.dataset.kind, id: card.dataset.id, text: card.textContent },
    };
  }

  /** Where an element is on screen, in client coordinates, for tests that click the canvas. */
  function point(elId) {
    if (!cy) return null;
    const ele = cy.getElementById(elId);
    if (ele.empty()) return null;
    const r = canvas.getBoundingClientRect();
    const p = ele.isNode() ? ele.renderedPosition() : ele.renderedMidpoint();
    return { x: r.left + p.x, y: r.top + p.y };
  }

  const api = { el, attachList, destroy, snapshot, point, get cy() { return cy; } };
  for (const g of live) if (!g.el.isConnected) g.destroy();
  live.add(api);
  current = api;
  ro = new ResizeObserver(() => onResize());
  ro.observe(stage);
  return api;
}

/** Test hook: what the current graph draws, as plain data (null when there is none on the page). */
export function graphState() {
  return current && current.el.isConnected ? current.snapshot() : null;
}

/** Test hook: client coordinates of a node (address) or arrow ("from>to") of the current graph. */
export function graphPoint(id) {
  return current && current.el.isConnected ? current.point(id) : null;
}

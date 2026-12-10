// The canvas: the routes of all three answers drawn as one graph, with the
// selected answer highlighted and the others dimmed, or, when no answer has a
// route, the searched address and its largest counterparties. Content and
// positions come from ui/graph-model.js; this file draws them with Cytoscape.js
// (vendor/cytoscape/, loaded the first time there is something to draw) and
// handles selection, highlighting, the zoom controls, the legend and resizing.
//
// Nothing here searches or recomputes routes. What is selected is decided by
// ui/main.js: a tap calls ctx.onSelect, and main.js calls select() back.
//
// Test hook: graphState() returns what is drawn as plain data, and
// graphPoint(id) where an element is on screen, for test/ui-checks.js.

import { h } from './dom.js';
import * as F from './format.js';
import { buildGraph, layoutGraph, metricsFor, NARROW_BELOW, nodeLabel, labelHalf, describeGraph, usdShort, edgeWidth, edgeId } from './graph-model.js';

const LIB_URL = new URL('../vendor/cytoscape/cytoscape.esm.min.js', import.meta.url).href;
let lib = null;
/** Loads Cytoscape once. The page never waits for it before showing an answer. */
export function loadGraphLibrary() {
  lib ??= import(LIB_URL).then((m) => m.default).catch((err) => { lib = null; throw err; });
  return lib;
}

let current = null;

const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const coarse = () => matchMedia('(pointer: coarse)').matches;
/** The workbench layout (no page scroll): the same query as the CSS. */
export const WIDE = '(min-width: 900px) and (min-height: 560px)';
const MAX_FIT_ZOOM = 1.2;

function readColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
  // the fallbacks are app.css's own values, for a page whose stylesheet has not applied
  return {
    canvas: v('--canvas', '#edf0f1'), panel: v('--panel', '#fbfcfc'), text: v('--text', '#131f38'), muted: v('--muted', '#55627a'),
    route: v('--route', '#1c3f94'), dim: v('--dim', '#7d899b'), red: v('--red', '#c3261b'), hub: v('--hub', '#b87400'),
    live: v('--live', '#14684a'), rule: v('--rule', '#b6c0cd'), other: v('--other', '#6a768b'),
    mono: v('--mono', 'monospace'),
  };
}

// The marks of app.css: an address on a route is a small hollow circle in ink,
// the searched address a larger form-blue ring, a sanctioned address a solid red
// square, a hub an amber diamond outlined in ink, a counterparty on no route a
// solid grey dot. Labels in ink on a patch of the canvas colour, so the grid
// never runs through them.
function graphStyle(c) {
  const label = {
    'font-family': c.mono, 'font-size': 11.5, 'line-height': 1.2, color: c.text,
    'text-background-color': c.canvas, 'text-background-padding': '2px', 'text-background-shape': 'rectangle',
  };
  return [
    { selector: 'node', style: {
      ...label, shape: 'ellipse', width: 13, height: 13, 'background-color': c.panel, 'border-width': 2, 'border-color': c.text,
      label: 'data(label)', 'text-valign': 'bottom', 'text-halign': 'center', 'text-margin-y': 6,
      'text-wrap': 'wrap', 'text-max-width': '260px', 'text-background-opacity': 0.9,
      'overlay-opacity': 0, 'underlay-opacity': 0, 'underlay-padding': 7, 'underlay-color': c.text, 'underlay-shape': 'ellipse',
    } },
    { selector: 'node[role = "hub"]', style: { shape: 'diamond', width: 20, height: 20, 'background-color': c.hub, 'border-width': 1.5, 'border-color': c.text } },
    { selector: 'node[role = "flagged"]', style: { shape: 'rectangle', width: 20, height: 20, 'background-color': c.red, 'border-width': 0, 'underlay-shape': 'rectangle' } },
    { selector: 'node.around[role = "plain"], node.context[role = "plain"]', style: { 'background-color': c.other, 'border-width': 0 } },
    { selector: 'node.context', style: { width: 11, height: 11, color: c.muted } },
    { selector: 'node.context[role = "hub"], node.context[role = "flagged"]', style: { width: 16, height: 16 } },
    { selector: 'node.start', style: { width: 28, height: 28, 'background-color': c.panel, 'border-width': 5, 'border-color': c.route } },
    { selector: 'node.start[role = "hub"]', style: { shape: 'ellipse', 'background-color': c.panel, 'border-color': c.hub } },
    { selector: 'node.start[role = "flagged"]', style: { shape: 'rectangle', width: 26, height: 26, 'background-color': c.red, 'border-width': 4, 'border-color': c.route } },
    // top to bottom: labels to the right, so arrows coming up into an address stay visible
    { selector: 'node.lr', style: { 'text-halign': 'right', 'text-valign': 'center', 'text-margin-x': 7, 'text-margin-y': 0 } },
    { selector: 'node.lt', style: { 'text-valign': 'top', 'text-margin-y': -6 } },
    { selector: 'node.ll', style: { 'text-halign': 'left', 'text-margin-x': -7 } },
    { selector: 'node.dim', style: { color: c.muted } },
    { selector: 'node.dim[role = "plain"]', style: { 'border-color': c.dim } },
    { selector: 'node.dim[role = "hub"], node.dim[role = "flagged"]', style: { opacity: 0.7 } },
    { selector: 'node.live', style: { 'outline-width': 2, 'outline-style': 'dashed', 'outline-color': c.live, 'outline-offset': 3, 'outline-opacity': 1 } },
    { selector: 'node.sel, node.linked', style: { 'underlay-opacity': 0.22 } },
    { selector: 'edge', style: {
      ...label, 'curve-style': 'bezier', 'control-point-step-size': 56, width: 'data(w)', 'z-index': 5,
      'line-color': c.route, 'target-arrow-shape': 'triangle', 'target-arrow-color': c.route, 'arrow-scale': 1,
      label: 'data(label)', 'text-margin-x': 'data(lx)', 'text-margin-y': 'data(ly)', 'text-background-opacity': 1, 'text-background-padding': '3px',
      'overlay-opacity': 0, 'underlay-opacity': 0, 'underlay-padding': 6, 'underlay-color': c.text,
    } },
    { selector: 'edge.bent', style: { 'curve-style': 'round-segments', 'segment-weights': 'data(segw)', 'segment-distances': 'data(segd)', 'segment-radii': 14, 'edge-distances': 'node-position' } },
    { selector: 'edge.around', style: { 'line-color': c.other, 'target-arrow-color': c.other } },
    { selector: 'edge.context', style: { 'line-color': c.other, 'target-arrow-color': c.other, opacity: 0.75, color: c.muted } },
    // amounts only on the highlighted answer's arrows: the others show theirs when their answer is selected
    { selector: 'edge.dim', style: { 'line-color': c.dim, 'target-arrow-color': c.dim, color: c.muted, label: '', 'z-index': 1, width: 1.5 } },
    { selector: 'edge.late', style: { 'line-style': 'dashed', 'line-dash-pattern': [8, 5] } },
    { selector: 'edge.live', style: { 'line-style': 'dashed', 'line-dash-pattern': [7, 4], 'line-color': c.live, 'target-arrow-color': c.live } },
    { selector: 'edge.sel, edge.linked', style: { 'underlay-opacity': 0.22, 'z-index': 10 } },
  ];
}

const short = F.shortHash;

/**
 * Wires the canvas inside `root` (the #canvas section of index.html).
 * @param {HTMLElement} root
 * @param {{onSelect(sel: {kind: 'node'|'edge', id: string}|null): void,
 *          onCypher?(steps: object[]): void}} ctx
 */
export function setupCanvas(root, ctx) {
  const stage = root.querySelector('.cv-stage');
  const canvas = root.querySelector('.cv-cy');
  const status = root.querySelector('.cv-status');
  const legend = root.querySelector('.cv-legend');
  const summary = root.querySelector('#cv-summary');
  const tip = root.querySelector('.cv-tip');
  const tools = root.querySelector('.cv-tools');
  const wide = matchMedia(WIDE);
  const state = { spec: null, dir: 'received', expansions: [], sel: null, linked: [], g: null, layout: null, metrics: null, draws: 0, status: 'empty', width: 0, height: 0, narrowBelow: NARROW_BELOW };
  let cy = null, mounting = null;

  const tool = (action, text, label, onclick) => h('button.cv-btn', { type: 'button', dataset: { cv: action }, 'aria-label': label ?? null, title: label ?? null, onclick }, text);
  tools.replaceChildren(
    tool('zoom-out', '−', 'Zoom out', () => zoomBy(1 / 1.3)),
    tool('zoom-in', '+', 'Zoom in', () => zoomBy(1.3)),
    tool('fit', 'Fit', 'Fit the whole graph in view', () => fit()),
    tool('reset', 'Reset view', 'Remove the addresses you added and fit the graph', () => reset()));

  // ------------------------------------------------------------ wheel and touch
  // In the workbench (no page scroll) the wheel zooms the graph, as on a map.
  // When the page scrolls (narrow screens), a plain wheel scrolls the page and
  // Ctrl (or Cmd) + wheel, or a trackpad pinch, zooms the graph; one finger
  // scrolls the page and two fingers move or zoom the graph.
  stage.addEventListener('wheel', (e) => {
    if (wide.matches) { e.preventDefault(); return; } // Cytoscape below zooms; never scroll or zoom the page
    if (!(e.ctrlKey || e.metaKey)) { e.stopPropagation(); return; } // Cytoscape listens below this element
    e.preventDefault(); // never zoom the whole page from over the graph
  }, { capture: true, passive: false });
  stage.addEventListener('touchstart', (e) => { cy?.userPanningEnabled(wide.matches || e.touches.length >= 2); }, { capture: true, passive: true });
  // After one finger has scrolled the page the touchend cannot be cancelled, but
  // Cytoscape cancels every touchend, and the browser logs an intervention for it.
  stage.addEventListener('touchend', (e) => { if (!e.cancelable) e.preventDefault = () => {}; }, { capture: true, passive: true });
  stage.addEventListener('mousedown', () => { cy?.userPanningEnabled(true); }, { capture: true });

  const setTip = () => {
    tip.textContent = state.g?.mode === 'around'
      ? `Arrows point the way the money moved. ${coarse() ? 'Tap' : 'Click'} an address to see its transfers.`
      : `Arrows point the way the money moved. ${coarse() ? 'Tap' : 'Click'} an address or an arrow.`;
  };

  // ------------------------------------------------------------ drawing
  /** Spacing for this container and these labels (context addresses do not move the rest). */
  function metricsOf(g) {
    const w = stage.clientWidth || 800;
    const narrow = metricsFor(w, g.mode, { narrowBelow: state.narrowBelow }).narrow;
    let nodeHalf = 0, edgeHalf = 0, contextHalf = 0, twoLine = false;
    for (const n of g.nodes.values()) {
      const half = labelHalf(nodeLabel(n.address, narrow));
      if (n.kind === 'context') contextHalf = Math.max(contextHalf, half);
      else { nodeHalf = Math.max(nodeHalf, half); twoLine ||= !!n.address.label; }
    }
    for (const e of g.edges.values()) if (e.kind !== 'context') edgeHalf = Math.max(edgeHalf, labelHalf(`≈ ${usdShort(e.usd)}`));
    return metricsFor(w, g.mode, { nodeHalf, edgeHalf, contextHalf, twoLine, narrowBelow: state.narrowBelow });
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
      // arrows added for context carry no amount: the side panel has it, and the drawing stays legible
      const label = e.kind === 'context' ? '' : `≈ ${usdShort(e.usd)}`;
      const data = { id: e.id, source: e.from, target: e.to, w: edgeWidth(e.usd), kind: e.kind, label, lx: 0, ly: 0 };
      const bend = e.kind === 'path' ? bendFor(g, e, layout, m, label) : null;
      if (bend) Object.assign(data, bend);
      els.push({ group: 'edges', data, classes: [e.kind, e.live ? 'live' : '', bend ? 'bent' : ''].filter(Boolean).join(' ') });
    }
    return els;
  }

  /**
   * An arrow to an address on the list that was moved out to its side's last
   * position turns into that address's lane half a step after leaving the near
   * one and runs along it, instead of cutting across other lanes. Two such
   * arrows between one pair run side by side.
   * Returns Cytoscape segment weights and distances, or null for a plain arrow.
   */
  function bendFor(g, e, layout, m, label) {
    const s = layout.pos.get(e.from), t = layout.pos.get(e.to);
    const A = layout.flip ? 'y' : 'x', C = layout.flip ? 'x' : 'y';
    if (Math.abs(t[A] - s[A]) <= m.along * 1.5) return null;
    const farId = layout.pushed?.has(e.to) ? e.to : layout.pushed?.has(e.from) ? e.from : null;
    if (!farId) return null;
    const far = farId === e.to ? t : s, near = farId === e.to ? s : t;
    const sign = Math.sign(far[A] - near[A]);
    const pair = g.edges.has(edgeId(e.to, e.from));
    const off = pair ? (e.from < e.to ? 11 : -11) : 0;
    const b1 = { [A]: near[A] + sign * m.along / 2, [C]: far[C] + off };
    const b2 = { [A]: far[A] - sign * m.along / 2, [C]: far[C] + off };
    const pts = near === s ? [b1, b2] : [b2, b1];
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
      // far enough out to clear the labels under the two addresses
      const w = label.length * 6.9 + 8, hgt = 18;
      const push = Math.abs(dx) * (w / 2) + Math.abs(dy) * (hgt / 2) + 8;
      e.data({ lx: Math.round(dx * push), ly: Math.round(dy * push) });
    });
  }

  /**
   * Keeps the amounts on shown arrows clear of address markers, address labels
   * and each other: heaviest arrow first, each label that would overlap is
   * moved along its arrow (or, failing that, just off it) to the nearest free
   * place. Runs again whenever the highlighted answer changes, because that
   * decides which amounts are shown.
   */
  function placeLabels() {
    if (!cy) return;
    cy.edges().forEach((e) => e.data({ lx: e.data('bx') ?? 0, ly: e.data('by') ?? 0 }));
    const obstacles = [];
    cy.nodes().forEach((n) => {
      obstacles.push(n.boundingBox({ includeLabels: false, includeOverlays: false }));
      const t = n.boundingBox({ includeNodes: false, includeLabels: true, includeOverlays: false });
      if (t.w > 0) obstacles.push(t);
    });
    const shift = (b, dx, dy) => ({ x1: b.x1 + dx, x2: b.x2 + dx, y1: b.y1 + dy, y2: b.y2 + dy });
    const hit = (b) => obstacles.some((o) => Math.min(b.x2, o.x2) - Math.max(b.x1, o.x1) > 1 && Math.min(b.y2, o.y2) - Math.max(b.y1, o.y1) > 1);
    const shown = cy.edges().filter((e) => e.data('label') && !e.hasClass('dim')).sort((a, b) => b.data('w') - a.data('w'));
    shown.forEach((e) => {
      const b = e.boundingBox({ includeNodes: false, includeEdges: false, includeLabels: true, includeOverlays: false });
      const s = e.source().position(), t = e.target().position();
      const L = Math.hypot(t.x - s.x, t.y - s.y) || 1;
      const ux = (t.x - s.x) / L, uy = (t.y - s.y) / L;
      const tries = [[0, 0]];
      for (let k = 1; k <= 10; k++) {
        for (const sg of [1, -1]) {
          if (9 * k <= L / 2 - 26) tries.push([ux * 9 * k * sg, uy * 9 * k * sg]);
          tries.push([-uy * 7 * k * sg, ux * 7 * k * sg]);
        }
      }
      const best = tries.find(([dx, dy]) => !hit(shift(b, dx, dy))) ?? [0, 0];
      if (best[0] || best[1]) e.data({ lx: e.data('lx') + best[0], ly: e.data('ly') + best[1] });
      obstacles.push(shift(b, best[0], best[1]));
    });
  }

  function draw({ keepView = false } = {}) {
    if (!cy || !state.spec) return;
    const g = buildGraph({ start: state.spec.start, routes: state.spec.routes, around: state.spec.around, expansions: state.expansions });
    const m = metricsOf(g);
    const layout = layoutGraph(g, m);
    state.g = g; state.layout = layout; state.metrics = m;
    cy.batch(() => {
      cy.elements().remove();
      cy.add(elementsFor(g, layout, m));
    });
    placePairLabels();
    cy.edges().forEach((e) => e.data({ bx: e.data('lx'), by: e.data('ly') })); // where placeLabels starts from
    // what is drawn decides which extra statements the query bar lists
    ctx.onCypher?.(g.expansions.filter((x) => x.added.length || x.newEdges).flatMap((x) => (x.n.cypher ?? []).map((s) => ({ ...s, title: `Counterparties of ${short(x.hash)}, added to the graph` }))));
    if (state.sel && cy.getElementById(state.sel).empty()) state.sel = null;
    root.dataset.draws = String(++state.draws);
    applyClasses();
    renderLegend();
    setTip();
    root.dataset.orientation = layout.flip ? 'top-to-bottom' : 'left-to-right';
    root.dataset.mode = g.mode;
    if (!keepView) fit();
  }

  /** Highlight the selected answer, dim the others, dash the legs whose dates do not fit, mark the selection. */
  function applyClasses() {
    if (!cy || !state.g) return;
    const g = state.g, dir = state.dir;
    cy.batch(() => {
      cy.elements().removeClass('dim late sel linked');
      if (g.mode === 'paths') {
        cy.nodes().forEach((n) => { const x = g.nodes.get(n.id()); if (x?.kind === 'path' && !x.start && !x.dirs.has(dir)) n.addClass('dim'); });
        cy.edges().forEach((e) => {
          const x = g.edges.get(e.id());
          if (x?.kind === 'path' && !x.dirs.has(dir)) e.addClass('dim');
          if (x?.late.has(dir)) e.addClass('late');
        });
      }
      if (state.sel) cy.getElementById(state.sel).addClass('sel');
      for (const id of state.linked) cy.getElementById(id).addClass('linked');
    });
    if (state.labelsFor !== `${state.draws}|${dir}`) { placeLabels(); state.labelsFor = `${state.draws}|${dir}`; }
    summary.textContent = describeGraph(g, { dir: g.mode === 'paths' ? dir : null, short });
  }

  // ------------------------------------------------------------ view
  /** Room the overlays (tip, controls, legend) take inside the canvas, so fitting never puts the graph under them. */
  function pads() {
    const box = stage.getBoundingClientRect();
    const below = (el) => (el && !el.hidden && el.offsetParent ? el.getBoundingClientRect().bottom - box.top : 0);
    if (!wide.matches) return { t: below(tools) + 10, b: 16, l: 16, r: 16 }; // the tip and legend sit under the canvas here
    const above = (el) => (el && !el.hidden && el.offsetParent && el.childElementCount ? box.bottom - el.getBoundingClientRect().top : 0);
    return { t: Math.max(below(tip), below(tools)) + 14, b: above(legend) + 14, l: 28, r: 28 };
  }

  function fit() {
    if (!cy || !cy.elements().length) return;
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    const p = pads();
    const bb = cy.elements().boundingBox({ includeLabels: true, includeOverlays: false });
    const z = Math.max(cy.minZoom(), Math.min(MAX_FIT_ZOOM, (W - p.l - p.r) / Math.max(bb.w, 1), (H - p.t - p.b) / Math.max(bb.h, 1)));
    cy.viewport({
      zoom: z,
      pan: { x: p.l + (W - p.l - p.r - bb.w * z) / 2 - bb.x1 * z, y: p.t + (H - p.t - p.b - bb.h * z) / 2 - bb.y1 * z },
    });
  }

  function zoomBy(f) {
    if (!cy) return;
    const level = Math.min(cy.maxZoom(), Math.max(cy.minZoom(), cy.zoom() * f));
    cy.zoom({ level, renderedPosition: { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 } });
  }

  function reset() {
    const had = state.expansions.length;
    state.expansions = [];
    if (had) draw(); else fit();
    ctx.onReset?.();
  }

  // ------------------------------------------------------------ legend
  function renderLegend() {
    const g = state.g;
    if (!g) { legend.replaceChildren(); return; }
    const nodes = [...g.nodes.values()], edges = [...g.edges.values()];
    const item = (key, swatch, text) => h('li.cv-key', { dataset: { key } }, swatch, h('span', null, text));
    const sw = (cls) => h(`span.${cls}`, { 'aria-hidden': 'true' });
    const startRole = g.nodes.get(g.start)?.role ?? 'plain';
    const items = [item('start', sw(`mk.mk-start${startRole === 'plain' ? '' : `.mk-start-${startRole}`}`), 'Address you searched')];
    if (nodes.some((n) => n.role === 'flagged' && !n.start)) items.push(item('flagged', sw('mk.mk-flagged'), 'On the sanctions list'));
    if (nodes.some((n) => n.role === 'hub' && !n.start)) items.push(item('hub', sw('mk.mk-hub'), 'Hub: routes never pass through it'));
    if (nodes.some((n) => n.role === 'plain' && !n.start && n.kind === 'path')) items.push(item('plain', sw('mk.mk-plain'), 'Address on a route'));
    if (nodes.some((n) => n.role === 'plain' && !n.start && n.kind !== 'path')) items.push(item('other', sw('mk.mk-other'), 'Counterparty'));
    if (g.mode === 'paths' && (nodes.some((n) => n.kind === 'path' && !n.start && !n.dirs.has(state.dir)) || edges.some((e) => e.kind === 'path' && !e.dirs.has(state.dir)))) items.push(item('dim', sw('ln.ln-dim'), 'On another answer’s routes'));
    if (edges.some((e) => e.late.has(state.dir))) items.push(item('late', sw('ln.ln-late'), 'The dates do not fit'));
    if (edges.some((e) => e.kind === 'context') || nodes.some((n) => n.kind === 'context')) items.push(item('context', sw('ln.ln-context'), 'Added from the side panel'));
    if (nodes.some((n) => n.live) || edges.some((e) => e.live)) items.push(item('live', sw('ln.ln-live'), 'Added by live lookup'));
    legend.replaceChildren(...items);
  }

  // ------------------------------------------------------------ life cycle
  async function mount() {
    let cytoscape;
    try {
      cytoscape = await loadGraphLibrary();
      // labels are measured and drawn on a canvas: wait for the page's own monospace font first
      await Promise.race([document.fonts?.load('400 11.5px "IBM Plex Mono"'), new Promise((r) => setTimeout(r, 1500))]).catch(() => {});
    } catch {
      state.status = 'error';
      root.dataset.graph = 'error';
      status.hidden = false;
      status.textContent = 'The graph could not be drawn here. The side panel lists every address and transfer.';
      return null;
    }
    cy = cytoscape({
      container: canvas,
      elements: [],
      style: graphStyle(readColors()),
      layout: { name: 'preset' },
      minZoom: 0.15, maxZoom: 3, wheelSensitivity: 0.35,
      boxSelectionEnabled: false, autoungrabify: true, autounselectify: true,
      userZoomingEnabled: true, userPanningEnabled: true,
    });
    cy.on('tap', 'node', (e) => ctx.onSelect({ kind: 'node', id: e.target.id() }));
    cy.on('tap', 'edge', (e) => ctx.onSelect({ kind: 'edge', id: e.target.id() }));
    cy.on('tap', (e) => { if (e.target === cy) ctx.onSelect(null); });
    cy.on('mouseover', 'node, edge', () => { canvas.style.cursor = 'pointer'; });
    cy.on('mouseout', 'node, edge', () => { canvas.style.cursor = ''; });
    state.status = 'ready';
    return cy;
  }

  function onResize() {
    const w = stage.clientWidth, hgt = stage.clientHeight;
    if (!w || !hgt || (w === state.width && hgt === state.height)) return;
    state.width = w; state.height = hgt;
    if (!cy || !state.g) return;
    cy.resize();
    // switching between left to right and top to bottom needs new positions
    if (state.metrics && state.metrics.narrow !== metricsFor(w, state.g.mode, { narrowBelow: state.narrowBelow }).narrow) draw();
    else fit();
  }
  new ResizeObserver(() => onResize()).observe(stage);
  wide.addEventListener('change', () => setTimeout(() => { cy?.resize(); fit(); }, 50));

  // ------------------------------------------------------------ api
  const api = {
    /**
     * Draws a new answer. Clears what was added and selected before.
     * @param {{start, routes: {received, sent, shared}, around, dir}} spec
     */
    async show(spec) {
      state.spec = spec;
      state.dir = spec.dir ?? state.dir;
      state.expansions = [];
      state.sel = null;
      state.linked = [];
      // the content is known at once, so the side panel can ask about it before the drawing is ready
      state.g = buildGraph({ start: spec.start, routes: spec.routes, around: spec.around, expansions: [] });
      root.dataset.graph = 'loading';
      tools.hidden = false;
      mounting ??= mount();
      const ok = await mounting;
      if (!ok || state.spec !== spec) return;
      cy.resize();
      draw();
      root.dataset.graph = 'ready';
    },
    /** Removes the drawing (no answer to draw). */
    clear() {
      state.spec = null; state.g = null; state.sel = null; state.linked = []; state.expansions = [];
      cy?.elements().remove();
      legend.replaceChildren();
      summary.textContent = '';
      tools.hidden = true;
      root.dataset.graph = 'empty';
      delete root.dataset.mode;
    },
    setDirection(dir) { state.dir = dir; applyClasses(); renderLegend(); },
    select(id) { state.sel = id && api.has(id) ? id : null; applyClasses(); return !!state.sel; },
    /** Highlights these addresses or arrows while the side panel points at them (hover or focus). */
    link(ids) { state.linked = ids ?? []; applyClasses(); },
    has(id) { return !!state.g && (state.g.nodes.has(id) || state.g.edges.has(id)); },
    node(hash) { return state.g?.nodes.get(hash) ?? null; },
    edge(id) { return state.g?.edges.get(id) ?? null; },
    /** Every arrow drawn to or from an address. */
    edgesOf(hash) { return state.g ? [...state.g.edges.values()].filter((e) => e.from === hash || e.to === hash) : []; },
    /**
     * Adds counterparties of an address that is drawn, as context. `cps` are
     * counterparty rows of a neighbourhood result `n` (all or some of them).
     * Returns how many addresses and arrows were added.
     */
    addCounterparties(hash, n, cps) {
      if (!state.g?.nodes.has(hash)) return { added: 0, arrows: 0 };
      const at = state.expansions.find((x) => x.hash === hash);
      const before = { nodes: state.g.nodes.size, edges: state.g.edges.size };
      const keep = (at?.n.counterparties ?? []).concat(cps.filter((c) => !(at?.n.counterparties ?? []).some((x) => x.address.hash === c.address.hash)));
      const entry = { hash, n: { ...n, counterparties: keep } };
      if (at) state.expansions[state.expansions.indexOf(at)] = entry; else state.expansions.push(entry);
      draw({ keepView: true });
      const added = { added: state.g.nodes.size - before.nodes, arrows: state.g.edges.size - before.edges };
      // bring what was added into view
      const box = cy.extent(), bb = cy.elements().boundingBox({ includeLabels: true });
      if (bb.x1 < box.x1 || bb.x2 > box.x2 || bb.y1 < box.y1 || bb.y2 > box.y2) fit();
      return added;
    },
    fit,
    /**
     * The container width below which routes run top to bottom. The page raises it
     * while the Ask Claude column narrows the canvas, where a long route left to
     * right would be drawn too small to read.
     */
    setNarrowBelow(px) {
      if (px === state.narrowBelow) return;
      state.narrowBelow = px;
      const w = stage.clientWidth;
      if (cy && state.g && state.metrics && w && state.metrics.narrow !== metricsFor(w, state.g.mode, { narrowBelow: px }).narrow) { cy.resize(); draw(); }
    },
    get dir() { return state.dir; },
    get mode() { return state.g?.mode ?? null; },
    snapshot, point,
    get cy() { return cy; },
  };

  function snapshot() {
    if (!cy || !state.g) return { status: state.status, mode: state.g?.mode ?? null, nodes: [], edges: [] };
    const box = (bb) => ({ x1: bb.x1, y1: bb.y1, x2: bb.x2, y2: bb.y2 });
    const nodes = cy.nodes().map((n) => {
      const m = state.g.nodes.get(n.id());
      return { hash: n.id(), kind: m.kind, role: m.role, start: m.start, live: m.live, contextOf: m.contextOf, dirs: [...m.dirs], dim: n.hasClass('dim'), selected: n.hasClass('sel'),
        label: n.data('label'), x: n.position('x'), y: n.position('y'),
        body: box(n.boundingBox({ includeLabels: false, includeOverlays: false })), text: box(n.boundingBox({ includeNodes: false, includeLabels: true, includeOverlays: false })) };
    });
    const edges = cy.edges().map((ed) => {
      const m = state.g.edges.get(ed.id());
      const text = ed.hasClass('dim') ? '' : ed.data('label'); // dimmed arrows draw no amount
      return { from: m.from, to: m.to, kind: m.kind, usd: m.usd, label: text, width: ed.data('w'), live: m.live, assets: m.assets, dirs: [...m.dirs], lateIn: [...m.late],
        dim: ed.hasClass('dim'), late: ed.hasClass('late'), dashed: ed.style('line-style') === 'dashed',
        flows: m.flows.map((f) => f.id), refs: m.refs.map((r) => [r.dir, r.path, r.hop]), linked: ed.hasClass('linked'), selected: ed.hasClass('sel'),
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
    const first = (sel) => cy.$(sel).first();
    return {
      status: state.status, mode: state.g.mode, dir: state.dir, draws: state.draws, orientation: root.dataset.orientation,
      expanded: state.expansions.map((x) => x.hash), summary: summary.textContent, selected: state.sel,
      zoom: cy.zoom(), size: { w: canvas.clientWidth, h: canvas.clientHeight }, extent: cy.elements().renderedBoundingBox({ includeLabels: true }),
      nodes, edges, overlaps, legend: [...legend.querySelectorAll('[data-key]')].map((x) => x.dataset.key),
      colors: {
        drawnRoute: first('edge.path:not(.dim)').nonempty() ? first('edge.path:not(.dim)').style('line-color') : null,
        drawnDim: first('edge.dim').nonempty() ? first('edge.dim').style('line-color') : null,
        drawnLabel: first('node:not(.dim)').style('color'), drawnDimLabel: first('node.dim').nonempty() ? first('node.dim').style('color') : null,
        cssRoute: c.route, cssText: c.text, cssMuted: c.muted, cssDim: c.dim, cssCanvas: c.canvas,
      },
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

  current = api;
  return api;
}

/** Test hook: what the canvas draws, as plain data (null when nothing is drawn). */
export function graphState() {
  return current && current.mode ? current.snapshot() : null;
}

/** Test hook: client coordinates of a node (address) or arrow ("from>to") on the canvas. */
export function graphPoint(id) {
  return current ? current.point(id) : null;
}

export { reduceMotion };

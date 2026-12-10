// Tracehop: the page. Loads a snapshot into Relate (in a worker, via
// src/db.js), and answers every search three ways at once, with Cypher:
// money received from a sanctioned address, money sent to one, and shared
// counterparties. The canvas (ui/graph.js) draws all three answers' routes, the
// side panel (ui/inspector.js) shows what is selected, the query bar
// (ui/querybar.js) the statements behind it, and "Ask Claude"
// (ui/investigator.js), left of the canvas when its relay is there, takes questions.
//
// URL options
//   ?data=synthetic        always use the synthetic test snapshot
//   ?liveApi=<url>         tests only: the API base for live lookup (loopback or this host; see ui/live.js)
//   #address=0x…&hops=4&direction=received    run this search on load and show that answer
//                          (the page keeps this up to date; direction=either from older links is ignored)
// A link never starts a live lookup: the page shows the button and waits.

import * as db from '../src/db.js';
import * as Q from '../src/queries.js';
import { rulesFromMeta, buildMergePayload } from '../src/live-logic.js';
import { BlockscoutClient, readAddress, nowIso } from '../src/live-lookup.js';
import { h, fill, $ } from './dom.js';
import * as F from './format.js';
import { DIRS, DIR_NAME, defaultDirection, shortStatus, statusText, lateLegs, lateBy, moneyOf } from './answer.js';
import { setupCanvas, WIDE } from './graph.js';
import * as I from './inspector.js';
import { setupQueryBar } from './querybar.js';
import { pickExamples, renderExamples, exampleSteps, EXAMPLES_INTRO } from './examples.js';
import { renderAbout } from './about.js';
import { setupSuggest } from './suggest.js';
import * as Live from './live.js';
import { setupInvestigator } from './investigator.js';

const REAL_URL = 'data/snapshot.json';
const SYNTHETIC_URL = 'test-data/synthetic-snapshot.json';
const query = new URLSearchParams(location.search);
const short = F.shortHash;

// How many counterparties the canvas draws around an address with no route in any direction.
const AROUND_COUNTERPARTIES = 8;
// How many the side panel lists for a selected address, and how many "Show up to" lists.
const PANEL_COUNTERPARTIES = 15;

const state = {
  loaded: false,
  meta: null,
  stats: null,
  run: 0,
  renders: 0,
  answer: null, // the current search: see runSearch
  sel: null, // {kind: 'node'|'edge', id}
  extra: [], // statements run since the answer, for the side panel and the canvas
  canvasExtra: [],
  examples: null,
  nbrSeq: 0,
  bannerTimer: 0,
  header: null, // {loadMs, version, source}: to draw the snapshot facts again after a live lookup
  liveCfg: Live.liveConfig(),
  rules: null, // live-logic.rulesFromMeta(meta)
  live: new Map(), // hash -> this page's record of a live lookup: {at, requests, ms, merged, further}
  liveBusy: null, // {ac: AbortController, hash} while a round is fetching
};

const els = {
  form: $('#search-form'),
  q: $('#q'),
  btn: $('#search-btn'),
  hops: $('#hops'),
  seg: $('#dir-bar'),
  canvas: $('#canvas'),
  insp: $('#inspector'),
  live: $('#live'),
  about: $('#about'),
};

const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const wide = matchMedia(WIDE);
const announce = (text) => { els.live.textContent = ''; setTimeout(() => { els.live.textContent = text; }, 30); };
const list = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

const canvas = setupCanvas(els.canvas, {
  onSelect: (sel) => select(sel, { from: 'canvas' }),
  onCypher: (steps) => { state.canvasExtra = steps; refreshSteps(); },
  onReset: () => { if (state.sel && !canvas.has(state.sel.id)) select(null); },
});
const bar = setupQueryBar($('#query'), db);
// "Ask Claude", the column left of the canvas: Claude through this site's relay; every step runs here (ui/investigator.js).
const investigator = setupInvestigator({
  db, bar, canvas, announce, addSteps: (steps) => addExtra(steps), meta: () => state.meta,
  ui: { work: $('#main'), aside: $('#ask'), body: $('#ask-body'), about: $('#ask-about'), hide: $('#ask-hide'), show: $('#ask-show') },
  live: { cfg: () => state.liveCfg, rules: () => state.rules, busy: () => !!state.liveBusy, done: (hash, info) => { state.live.set(hash, info); refreshHeader(); } },
  onRetrace: (hash) => { els.q.value = hash; runSearch(hash, { focus: true }); },
});
investigator.setAnswer(null); // its introduction, until an address is traced

// ------------------------------------------------------------------ loading

function setStep(name, status, detail, fraction) {
  const li = document.querySelector(`.load-steps [data-step="${name}"]`);
  if (!li) return;
  li.dataset.status = status;
  if (detail !== undefined) li.querySelector('.load-detail').textContent = detail;
  const b = li.querySelector('.load-bar > span');
  if (b && fraction !== undefined) b.style.width = `${Math.round(fraction * 100)}%`;
}

async function chooseSnapshot() {
  const head = async (url) => {
    try {
      const r = await fetch(url, { method: 'HEAD', cache: 'no-store' });
      return r.ok ? { url, bytes: Number(r.headers.get('content-length')) || null } : null;
    } catch { return null; }
  };
  if (query.get('data') !== 'synthetic') {
    const real = await head(REAL_URL);
    if (real) return { ...real, fallback: false };
  }
  const synth = (await head(SYNTHETIC_URL)) ?? { url: SYNTHETIC_URL, bytes: null };
  return { ...synth, fallback: true, forced: query.get('data') === 'synthetic' };
}

function onLoadProgress(p) {
  const text = `${F.count(p.done)} of ${F.count(p.total)}`;
  if (!state.loaded) {
    if (p.phase === 'addresses') {
      setStep('download', 'done');
      setStep('addresses', p.done >= p.total ? 'done' : 'active', text, p.total ? p.done / p.total : 1);
    } else if (p.phase === 'flows') {
      setStep('addresses', 'done');
      setStep('flows', p.done >= p.total ? 'done' : 'active', text, p.total ? p.done / p.total : 1);
    }
  } else {
    // The engine was restarted and is loading the same snapshot again.
    showEngineBanner(`Reloading the snapshot into the restarted engine: ${p.phase} ${text}.`, 'busy');
  }
}

function showEngineBanner(text, kind, hideAfterMs = 0) {
  const b = $('#engine-status');
  clearTimeout(state.bannerTimer);
  $('#engine-status-text').textContent = text;
  b.dataset.kind = kind;
  b.hidden = false;
  if (hideAfterMs) state.bannerTimer = setTimeout(() => { b.hidden = true; }, hideAfterMs);
}

function onEngineState({ state: s, reason }) {
  document.body.dataset.engine = s;
  if (!state.loaded) return; // the loading steps tell the story until then
  if (s === 'restarting') {
    const why = reason === 'hard timeout' ? 'a query ran past its time limit' : reason === 'trap' ? 'the engine hit an internal error' : 'the engine stopped unexpectedly';
    showEngineBanner(`The engine is restarting because ${why}. It will reload the same snapshot, which takes a few seconds. Searches wait until it is ready.`, 'busy');
  } else if (s === 'loading') {
    showEngineBanner('Reloading the snapshot into the restarted engine.', 'busy');
  } else if (s === 'loaded' && /restarted/.test(reason ?? '')) {
    const info = db.client.lastRestart ?? {};
    if (info.liveLost) {
      state.live.clear();
      showEngineBanner(`The engine restarted and the snapshot is loaded again, but the ${F.plural(info.liveLost, 'live lookup')} from this session could not be added back, so what ${info.liveLost === 1 ? 'it' : 'they'} added is gone. Look the address up again to add it back.`, 'error');
    } else {
      showEngineBanner(`The engine restarted and the snapshot is loaded again${info.liveReplayed ? `, with this session's live additions added back (${F.plural(info.liveReplayed, 'lookup round')})` : ''}. You can search now; fewer hops will be quicker.`, 'ok', 12000);
    }
    refreshHeader();
  } else if (s === 'failed') {
    showEngineBanner('The engine stopped and could not restart. Reload the page to start again.', 'error');
  }
}

/** Snapshot facts, in the About dialog: the counts Relate gives, the dates, the load time. */
function renderHeader(stats, { loadMs, version, source }) {
  state.header = { loadMs, version, source };
  state.stats = stats;
  const meta = stats.meta ?? {};
  const listDate = meta.sanctions?.listUpdatedAt;
  const b = (key, text) => h('strong', { dataset: { stat: key } }, text);
  const listCount = meta.sanctions?.count;
  const looked = stats.liveLookedUp ?? 0, liveAdded = stats.liveAdded ?? 0, liveFlows = stats.liveFlowsAdded ?? 0;
  fill($('#loaded'),
    h('p.loaded-counts', null,
      looked ? 'In the graph now: ' : 'In this snapshot: ', b('addresses', F.count(stats.addresses)), ' addresses and ',
      b('flows', F.count(stats.flows)), ' flows between them, including ',
      b('flagged', F.count(stats.flagged)), ` ${stats.flagged === 1 ? 'address' : 'addresses'} on the US Treasury (OFAC) sanctions list`,
      listCount && listCount !== stats.flagged ? ` (the list has ${F.count(listCount)} Ethereum addresses)` : '', '.'),
    looked
      ? h('p.loaded-live', { dataset: { stat: 'live' } },
        `Live lookup read ${F.plural(looked, 'address', 'addresses')} from ${state.liveCfg.host} in this session and added `,
        b('live-addresses', F.count(liveAdded)), ` ${liveAdded === 1 ? 'address' : 'addresses'} and `,
        b('live-flows', F.count(liveFlows)), ` ${liveFlows === 1 ? 'flow' : 'flows'}, counted above. They last until you reload the page.`)
      : null,
    h('p.loaded-dates', null,
      'Snapshot taken ', h('time', { datetime: meta.generatedAt ?? null, dataset: { stat: 'snapshot-date' } }, F.date(meta.generatedAt)), '. ',
      'Sanctions list dated ', h('time', { datetime: listDate ?? null, dataset: { stat: 'list-date' } }, F.date(listDate)), '. ',
      stats.firstAt ? `Transfers from ${F.date(stats.firstAt)} to ${F.date(stats.lastAt)}. ` : '',
      h('span.loaded-engine', null, `Loaded into Relate ${version ?? ''} in this browser in ${F.ms(loadMs)}`,
        source.bytes ? ` (${F.bytes(source.bytes)})` : '', '.')));
}

function canvasView(view, text = '') {
  els.canvas.dataset.view = view;
  $('#loading').hidden = view !== 'loading';
  $('#prompt').hidden = view !== 'prompt';
  const m = $('#cv-message');
  m.hidden = view !== 'message';
  if (view === 'message') fill(m, h('p', null, text));
  if (view !== 'graph') canvas.clear();
}

async function boot() {
  db.onState(onEngineState);
  wireForm();
  wireAbout();
  addEventListener('hashchange', onHashChange);
  state.suggest = setupSuggest(els.q, $('#suggestions'), db, (hash) => runSearch(hash, { focus: true }));
  bar.setLine(null, 'Loading the snapshot into Relate.');
  bar.setSteps({ steps: [] });

  const t0 = performance.now();
  try {
    const [source, info] = await Promise.all([chooseSnapshot(), db.init()]);
    setStep('engine', 'done', `Relate ${info.version}, ${F.ms(performance.now() - t0)}`);
    setStep('download', 'active', source.bytes ? F.bytes(source.bytes) : '');
    if (source.fallback) {
      $('#synthetic-why').textContent = source.forced ? 'This page was opened with ?data=synthetic' : 'The real snapshot (data/snapshot.json) was not found';
    }

    const load = await db.loadSnapshot(source.url, onLoadProgress);
    setStep('flows', 'done');
    setStep('count', 'active');
    const stats = await db.stats();
    const meta = stats.meta ?? load.meta ?? {};
    state.meta = meta;
    state.rules = rulesFromMeta(meta);
    if (source.fallback || meta.synthetic) $('#banner-synthetic').hidden = false;
    renderHeader(stats, { loadMs: performance.now() - t0, version: info.version, source });

    let hubReasons = [];
    try { hubReasons = (await db.query('MATCH (h:Hub) RETURN h.hubReason AS reason, count(*) AS n ORDER BY n DESC')).rows; } catch { /* the method text works without it */ }
    renderAbout($('#about-body'), { meta, stats, hubReasons, engineVersion: info.version, liveHost: state.liveCfg.host });

    const examples = await pickExamples(db);
    state.examples = examples;
    const buttons = renderExamples(examples, (hash) => {
      els.hops.value = '4'; // the hop limit each example was checked with
      els.q.value = hash;
      runSearch(hash, { focus: true });
    });
    fill($('#examples'), buttons ?? h('p', null, 'No example could be picked from this snapshot.'));
    $('#examples-how').hidden = !examples.steps.length;
    $('#examples-how').addEventListener('click', () => { bar.setOpen(true); $('#how-title').focus?.(); });
    setStep('count', 'done', `${F.ms(performance.now() - t0)} in all`);

    state.loaded = true;
    els.btn.disabled = false;
    els.btn.textContent = 'Trace';
    document.body.dataset.state = 'ready';
    canvasView('prompt');
    showView(I.renderIntro({ stats, meta }));
    showExampleSteps();

    if (!runFromHash()) els.q.focus({ preventScroll: true });
  } catch (err) {
    document.body.dataset.state = 'failed';
    const e = $('#load-error');
    e.hidden = false;
    e.textContent = `The snapshot could not be loaded: ${err?.message ?? err}. Reload the page to try again.`;
    els.btn.textContent = 'Not available';
    bar.setLine(null, 'The snapshot could not be loaded.');
    for (const li of document.querySelectorAll('.load-steps [data-status="active"]')) li.dataset.status = 'failed';
  }
}

function showExampleSteps() {
  const steps = state.examples ? exampleSteps(state.examples) : [];
  bar.setSteps({ title: 'How the examples were picked', steps, intro: EXAMPLES_INTRO });
  bar.setLine(steps[0] ?? null, 'Trace an address to see the Cypher behind the answer.');
}

// ------------------------------------------------------------------ the side panel

/** Replaces what the side panel shows. Moves focus to its heading when asked (a keyboard action in the panel). */
function showView(el, { focus = false } = {}) {
  fill(els.insp, el);
  els.insp.dataset.view = el.dataset.view ?? '';
  els.insp.dataset.run = String(++state.renders);
  els.insp.scrollTop = 0;
  if (focus) (el.querySelector('h2[tabindex]') ?? els.insp).focus({ preventScroll: false });
}

function liveCtx() {
  return {
    cfg: state.liveCfg,
    rules: state.rules,
    busy: !!state.liveBusy,
    info: (hash) => state.live.get(hash),
    onLookup: (hash, { existed }) => startLookup(hash, { existed }),
    onFurther: (hash, candidates) => startFurther(hash, candidates),
  };
}

const panelCtx = () => ({
  select: (sel, o) => select(sel, o),
  link: (ids) => canvas.link(ids),
  setDirection: (d, o) => setDirection(d, o),
  onMore: (d) => moreRoutes(d),
  start: state.answer?.hash,
  live: liveCtx(),
});

function renderAnswerView({ focus = false } = {}) {
  const a = state.answer;
  showView(I.renderAnswer({ ...a, meta: state.meta }, panelCtx()), { focus });
}

function renderAddressView(hash, { focus = false } = {}) {
  const n = canvas.node(hash);
  if (!n) return;
  const ctx = {
    ...panelCtx(),
    back: () => select(null, { from: 'panel' }),
    onTrace: (x) => { els.q.value = x; runSearch(x, { focus: true }); },
    edges: canvas.edgesOf(hash),
    nodeOf: (x) => canvas.node(x)?.address ?? null,
    has: (x) => canvas.has(x),
    onCounterparty: (cp, nb) => {
      const x = cp.address.hash;
      if (!canvas.has(x)) canvas.addCounterparties(hash, nb, [cp]);
      select({ kind: 'node', id: x }, { from: 'panel' });
    },
    loadMore: (limit) => loadCounterparties(hash, view, limit),
  };
  const view = I.renderAddress(n, ctx);
  showView(view.el, { focus });
  loadCounterparties(hash, view, PANEL_COUNTERPARTIES);
}

async function loadCounterparties(hash, view, limit) {
  const mine = ++state.nbrSeq;
  try {
    const nb = await db.neighbourhood(hash, { limit });
    if (mine !== state.nbrSeq || state.sel?.id !== hash) return;
    view.setCounterparties(nb, { limit });
    addExtra((nb.cypher ?? []).map((s) => ({ ...s, title: `Largest counterparties of ${short(hash)}, for the side panel` })));
  } catch (err) {
    if (mine === state.nbrSeq) view.setError(err);
  }
}

/** Whether a flow fits the time order of the selected answer's route, in words. */
function flowTimeNote(e) {
  const a = state.answer;
  const dir = a.dir;
  if (e.kind === 'context') return { kind: 'context', text: 'Added from the side panel. It is not on the route of any answer.' };
  if (e.kind === 'around') return { kind: 'around', text: 'A flow between the address you searched and one of its largest counterparties. No answer has a route.' };
  const refs = e.refs.filter((r) => r.dir === dir);
  if (!refs.length) return { kind: 'other', text: `It is not on a ${DIR_NAME[dir]} route. It is on ${list([...e.dirs].map((d) => DIR_NAME[d]))} routes.` };
  const notes = refs.map((r) => {
    const p = a.dirs[dir].paths[r.path];
    const money = p && moneyOf(p, dir);
    if (!money) return { kind: 'mixed', text: 'It is on a Shared counterparties route whose hops point different ways, so that route has no time order to fit.' };
    const ahead = money === 'sent' ? e.from === p.nodes[r.hop].hash : e.from === p.nodes[r.hop + 1].hash;
    if (!ahead) return { kind: 'against', text: `On its route the money would have moved the other way between these two addresses, so this flow is not part of the route's ${DIR_NAME[money]} direction.` };
    const late = lateLegs(p, money)?.get(r.hop);
    const before = money === 'sent' ? r.hop - 1 : r.hop + 1; // the leg the money took just before this one
    if (late) return { kind: 'late', text: `It does not fit the time order of its ${DIR_NAME[dir]} route: its last transfer was ${lateBy(late.days)} before the first transfer of ${late.after === before ? 'the leg before it' : 'an earlier leg'}, in the transfers this snapshot holds.` };
    return { kind: 'fits', text: `It fits the time order of its ${DIR_NAME[dir]} route: it has a transfer on or after the first transfer of the leg before it.` };
  });
  return notes.find((n) => n.kind === 'late') ?? notes.find((n) => n.kind === 'fits') ?? notes[0];
}

function renderFlowView(id, { focus = false } = {}) {
  const e = canvas.edge(id);
  if (!e) return;
  const ctx = { ...panelCtx(), back: () => select(null, { from: 'panel' }), nodeOf: (x) => canvas.node(x)?.address ?? null, timeNote: flowTimeNote(e) };
  showView(I.renderFlow(e, ctx), { focus });
}

/**
 * Selects an address or a flow (or nothing: the answer). `from`: 'canvas' or 'panel'.
 * A selection made in the panel moves focus to the panel's new heading.
 */
function select(sel, { from = 'canvas' } = {}) {
  const a = state.answer;
  if (!a?.found?.found || state.liveBusy) return;
  if (sel && !canvas.has(sel.id)) sel = null;
  if (!sel && !state.sel && from === 'canvas') return; // empty canvas clicked with nothing selected
  state.sel = sel;
  canvas.select(sel?.id ?? null);
  const focus = from === 'panel';
  if (!sel) renderAnswerView({ focus });
  else if (sel.kind === 'node') renderAddressView(sel.id, { focus });
  else renderFlowView(sel.id, { focus });
  // stacked on a narrow screen: show that the panel below has changed
  if (from === 'canvas' && !wide.matches) {
    const r = els.insp.getBoundingClientRect();
    if (r.top > innerHeight - 80) els.insp.querySelector('h2')?.scrollIntoView({ block: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' });
  }
  if (sel) announce(sel.kind === 'node' ? `Selected ${short(sel.id)}.` : `Selected the flow from ${short(canvas.edge(sel.id).from)} to ${short(canvas.edge(sel.id).to)}.`);
}

/** Shows another of the three answers: highlight, side panel, query bar. */
function setDirection(dir, { from = 'bar' } = {}) {
  const a = state.answer;
  if (!a?.dirs || !DIRS.includes(dir)) return;
  a.dir = dir;
  a.chosen = true;
  state.sel = null;
  canvas.setDirection(dir);
  canvas.select(null);
  renderAnswerView();
  if (from === 'panel') els.insp.querySelector(`.dir[data-dir="${dir}"]`)?.focus();
  updateBar();
  updateQuery();
  updateHash();
  announce(`${DIR_NAME[dir]}: ${statusText(a.dirs[dir], a.maxHops)}.`);
}

function updateBar() {
  const a = state.answer;
  for (const b of els.seg.querySelectorAll('button')) {
    const d = b.dataset.dir;
    const x = a?.dirs?.[d];
    b.disabled = !x;
    b.setAttribute('aria-pressed', String(!!x && a.dir === d));
    b.querySelector('.seg-val').textContent = x ? shortStatus(x) : '';
    b.title = x ? statusText(x, a.maxHops) : '';
    b.dataset.status = !x ? '' : !x.paths.length ? 'none' : d === 'shared' ? 'linked' : x.fits ? 'fits' : 'late';
  }
}

/** The statements behind the current answer, plus what ran since for the panel and the canvas. */
function refreshSteps() {
  const a = state.answer;
  if (!a) return;
  bar.setSteps({
    steps: [...a.steps, ...state.extra, ...state.canvasExtra],
    roundTripMs: a.roundTripMs,
    intro: a.dirs
      ? `Relate, the graph database running in this page, ran these statements against the snapshot. For Received from and Sent to it first asks only for routes whose dates fit; when there are none, it asks again for any route, and the page says the dates do not fit. Nothing was sent to a server.`
      : null,
  });
}

function addExtra(steps) {
  const key = (s) => `${s.title}|${s.statement}|${JSON.stringify(s.params)}`;
  const have = new Set(state.extra.map(key));
  const fresh = steps.filter((s) => !have.has(key(s)));
  if (!fresh.length) return;
  state.extra.push(...fresh);
  refreshSteps();
}

function updateQuery() {
  const a = state.answer;
  if (!a) { showExampleSteps(); return; }
  refreshSteps();
  const shown = a.dirs ? a.dirs[a.dir].shown : a.steps[0];
  bar.setLine(shown ?? null);
}

// ------------------------------------------------------------------ search

function wireForm() {
  els.form.addEventListener('submit', (e) => {
    e.preventDefault();
    state.suggest?.close();
    runSearch(els.q.value, { focus: false });
  });
  els.hops.addEventListener('change', () => {
    const a = state.answer;
    if (a?.hash && state.loaded) runSearch(a.hash, { dir: a.chosen ? a.dir : null });
  });
  for (const b of els.seg.querySelectorAll('button')) b.addEventListener('click', () => setDirection(b.dataset.dir, { from: 'bar' }));
}

function wireAbout() {
  $('#about-btn').addEventListener('click', () => { if (!els.about.open) els.about.showModal(); });
  $('#about-close').addEventListener('click', () => els.about.close());
  // a click on the backdrop closes it too
  els.about.addEventListener('click', (e) => { if (e.target === els.about) els.about.close(); });
}

function updateHash() {
  const a = state.answer;
  if (!a?.hash) return;
  const p = new URLSearchParams({ address: a.hash, hops: String(a.maxHops) });
  if (a.dirs) p.set('direction', a.dir);
  history.replaceState(null, '', `${location.pathname}${location.search}#${p}`);
}

/**
 * The link edited in this tab: trace the new address, hop limit or direction, or
 * go back to the start screen when it names no address. The page writes the hash
 * with history.replaceState, which fires no hashchange, and an answer the hash
 * already describes is not run again.
 */
function onHashChange() {
  if (!state.loaded) return;
  const p = new URLSearchParams(location.hash.slice(1));
  const address = (p.get('address') ?? '').trim().toLowerCase();
  if (!address) { showStart(); return; }
  const a = state.answer;
  const hops = Math.min(6, Math.max(1, Number(p.get('hops')) || 4));
  const dir = DIRS.includes(p.get('direction')) ? p.get('direction') : null;
  if (a?.hash === address && a.maxHops === hops) {
    if (dir && a.dirs && dir !== a.dir) setDirection(dir, { from: 'hash' });
    return;
  }
  runFromHash();
}

/** The start screen again, as after loading: no answer, the examples, the prompt on the canvas. */
function showStart() {
  state.run++; // a search still running is dropped
  if (state.liveBusy) state.liveBusy.ac.abort();
  investigator.cancel('search');
  state.answer = null;
  state.sel = null;
  investigator.setAnswer(null);
  els.q.value = '';
  setBusy(false);
  canvasView('prompt');
  showView(I.renderIntro({ stats: state.stats, meta: state.meta }));
  showExampleSteps();
  updateBar();
  announce('Back to the start screen.');
}

function runFromHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const address = p.get('address');
  if (!address) return false;
  const hops = Math.min(6, Math.max(1, Number(p.get('hops')) || 4));
  els.hops.value = String(hops);
  const dir = DIRS.includes(p.get('direction')) ? p.get('direction') : null; // "either" came from older links: use the default
  els.q.value = address;
  runSearch(address, { dir });
  return true;
}

function setBusy(busy) {
  if (busy) {
    els.insp.setAttribute('aria-busy', 'true');
    els.btn.disabled = true;
    els.btn.textContent = 'Tracing';
  } else {
    els.insp.removeAttribute('aria-busy');
    els.btn.disabled = false;
    els.btn.textContent = 'Trace';
  }
}

/**
 * One directed answer: the time-ordered search first; when it finds nothing,
 * the plain search, whose routes are then shown as routes whose dates do not fit.
 */
async function directedAnswer(hash, dir, maxHops, k) {
  const o = await db.pathsToFlagged(hash, { direction: dir, maxHops, k, requireTimeOrder: true });
  const ordered = o.cypher.map((c) => ({ ...c, title: `${DIR_NAME[dir]}: routes whose dates fit, up to ${F.plural(maxHops, 'hop')}`, key: `${dir}-ordered` }));
  if (o.paths.length) return { dir, res: o, paths: o.paths, fits: true, reachable: o.reachableFlagged, k, steps: ordered, shown: ordered[0], ordered: true };
  const u = await db.pathsToFlagged(hash, { direction: dir, maxHops, k });
  const any = u.cypher.map((c) => ({ ...c, title: `${DIR_NAME[dir]}: any route, because none had dates that fit`, key: `${dir}-any` }));
  return { dir, res: u, paths: u.paths, fits: u.paths.length ? false : null, reachable: u.reachableFlagged, k, steps: [...ordered, ...any], shown: any[0], ordered: false };
}

async function sharedAnswer(hash, maxHops, k) {
  const e = await db.pathsToFlagged(hash, { direction: 'either', maxHops, k });
  const steps = e.cypher.map((c) => ({ ...c, title: `Shared counterparties: routes in either direction, up to ${F.plural(maxHops, 'hop')}`, key: 'shared' }));
  return { dir: 'shared', res: e, paths: e.paths, fits: null, reachable: e.reachableFlagged, k, steps, shown: steps[0] };
}

/**
 * Answers one search, three ways. A new search stops a live lookup that is
 * still fetching (nothing is added).
 * @param {string} raw what was typed or picked
 * @param {{k?: number, fromLive?: boolean, dir?: string|null, focus?: boolean}} [o]
 *   dir: the answer to show (else the default rule); focus: move focus to the side panel
 */
async function runSearch(raw, { k = 3, fromLive = false, dir: want = null, focus = false } = {}) {
  if (!state.loaded) return;
  const text = String(raw ?? '').trim();
  if (!text) { els.q.focus(); return; }
  if (state.liveBusy && !fromLive) state.liveBusy.ac.abort();
  investigator.cancel('search'); // a new search or hop limit stops a running investigation
  const maxHops = Number(els.hops.value);
  const run = ++state.run;
  setBusy(true);
  const t0 = performance.now();
  try {
    let found = await db.findAddress(text);
    if (run !== state.run) return;
    if (!found.valid) {
      // Not an address: treat it as part of a hub name. One match is traced; several are offered.
      const matches = text.length >= 3 ? await db.suggest(text, { limit: 8 }) : [];
      if (run !== state.run) return;
      if (matches.length !== 1) {
        state.answer = null;
        state.sel = null;
        investigator.setAnswer(null);
        canvasView('message', matches.length ? 'Several addresses match. Pick one in the side panel.' : 'Nothing to draw: that is not an Ethereum address.');
        showView(I.renderInvalid(text, matches, (hash) => { els.q.value = hash; runSearch(hash, { focus: true }); }), { focus });
        showExampleSteps();
        updateBar();
        announce(matches.length ? 'Several addresses match. Pick one.' : 'That is not an Ethereum address.');
        return;
      }
      found = await db.findAddress(matches[0].hash);
      if (run !== state.run) return;
    }
    els.q.value = found.hash;
    const steps = (found.cypher ?? []).map((c) => ({ ...c, title: 'Is the address in the snapshot?', key: 'find' }));
    state.sel = null;
    state.extra = [];
    state.canvasExtra = [];
    if (!found.found) {
      state.answer = { found, hash: found.hash, maxHops, steps, roundTripMs: performance.now() - t0, dirs: null };
      investigator.setAnswer(state.answer);
      canvasView('message', 'Nothing to draw: this address is not in the snapshot.');
      showView(I.renderNotFound(found.hash, { meta: state.meta, live: liveCtx() }), { focus });
      updateBar(); updateQuery(); updateHash();
      announce('This address is not in the snapshot.');
      return;
    }

    const dirs = {};
    for (const d of ['received', 'sent']) {
      dirs[d] = await directedAnswer(found.hash, d, maxHops, k);
      if (run !== state.run) return;
    }
    dirs.shared = await sharedAnswer(found.hash, maxHops, k);
    if (run !== state.run) return;
    for (const d of DIRS) steps.push(...dirs[d].steps);
    const none = DIRS.every((d) => !dirs[d].paths.length);

    // After a first live round that reached nothing: the candidates for one step further.
    let liveNext = null;
    const info = state.live.get(found.hash);
    if (none && info && !info.further && found.address.liveLookedUp && found.address.expanded) {
      try {
        const params = { hash: found.hash, limit: 5 };
        const r = await db.query(Q.LIVE_NEXT, params);
        liveNext = { candidates: r.rows, cypher: { statement: Q.LIVE_NEXT, params, engineMs: r.elapsedMs } };
      } catch { liveNext = null; }
      if (run !== state.run) return;
    }
    // No route in any direction: the canvas draws what is around the address instead.
    let around = null;
    if (none && found.counterparties > 0) {
      try { around = await db.neighbourhood(found.hash, { limit: AROUND_COUNTERPARTIES }); } catch { around = null; }
      if (run !== state.run) return;
      if (around?.found) steps.push(...(around.cypher ?? []).map((c) => ({ ...c, title: 'Its largest counterparties, drawn on the canvas', key: 'around' })));
    }
    const dir = want && DIRS.includes(want) ? want : defaultDirection(dirs);
    state.answer = { found, hash: found.hash, maxHops, dirs, dir, chosen: !!want, steps, roundTripMs: performance.now() - t0, around, liveNext };
    investigator.setAnswer(state.answer);
    canvasView('graph');
    canvas.show({ start: found.address, routes: { received: dirs.received.paths, sent: dirs.sent.paths, shared: dirs.shared.paths }, around, dir });
    renderAnswerView({ focus });
    updateBar(); updateQuery(); updateHash();
    announce(`Answers for ${short(found.hash)}. ${DIRS.map((d) => `${DIR_NAME[d]}: ${statusText(dirs[d], maxHops)}.`).join(' ')} Showing ${DIR_NAME[dir]}.`);
  } catch (err) {
    if (run !== state.run) return;
    state.answer = null;
    investigator.setAnswer(null);
    canvasView('message', 'Nothing to draw: the search did not finish.');
    showView(I.renderError(err), { focus });
    updateBar();
    showExampleSteps();
    announce('The search failed.');
  } finally {
    if (run === state.run) setBusy(false);
  }
}

/** "Show up to 10 routes" for one answer: the same statement again with k = 10. */
async function moreRoutes(dir) {
  const a = state.answer;
  if (!a?.dirs) return;
  const d = a.dirs[dir];
  const run = state.run;
  setBusy(true);
  try {
    const o = await db.pathsToFlagged(a.hash, { direction: dir === 'shared' ? 'either' : dir, maxHops: a.maxHops, k: 10, requireTimeOrder: dir !== 'shared' && d.fits === true });
    if (run !== state.run) return;
    const step = { ...d.shown, ...o.cypher[0], title: `${d.shown.title}, up to 10 routes` };
    Object.assign(d, { res: o, paths: o.paths, reachable: o.reachableFlagged, k: 10, shown: step });
    a.steps.push(step);
    state.sel = null;
    canvas.show({ start: a.found.address, routes: { received: a.dirs.received.paths, sent: a.dirs.sent.paths, shared: a.dirs.shared.paths }, around: a.around, dir: a.dir });
    renderAnswerView({ focus: true });
    updateBar(); updateQuery();
    announce(`${DIR_NAME[dir]}: showing ${F.plural(o.paths.length, 'route')}.`);
  } catch (err) {
    announce(`Could not ask Relate for more routes: ${err?.message ?? err}`);
  } finally {
    if (run === state.run) setBusy(false);
  }
}

// ------------------------------------------------------------- live lookup

async function refreshHeader() {
  if (!state.header) return;
  try { renderHeader(await db.stats(), state.header); } catch { /* the facts keep their last counts */ }
}

/**
 * One round of live lookup for the address the visitor asked for: fetch
 * everything, then add it to the graph in one transaction, then search again.
 * Only ever called from a button press.
 */
async function startLookup(hash, { existed }) {
  if (state.liveBusy || !state.rules?.ok) return;
  const ac = new AbortController();
  state.liveBusy = { ac, hash };
  const run = ++state.run;
  const t0 = performance.now();
  const panel = Live.renderProgress({ hash, mode: 'lookup', cfg: state.liveCfg, R: state.rules, onStop: () => ac.abort() });
  setBusy(false);
  showView(panel.el, { focus: true });
  announce(`Live lookup started: reading ${short(hash)} from ${state.liveCfg.host}.`);
  const client = new BlockscoutClient({ base: state.liveCfg.base, signal: ac.signal, onRequest: ({ n }) => panel.request(n), onWait: (ms) => panel.wait(ms) });
  try {
    const read = await readAddress(client, hash, state.rules, { expandHubs: true, onStep: panel.step });
    const payload = buildMergePayload([read], { at: nowIso() });
    if (!existed && payload.flows.length === 0) {
      state.liveBusy = null;
      if (run === state.run) {
        showView(Live.renderNothing(read, { hash, requests: client.requests, cfg: state.liveCfg, R: state.rules, addressLink: I.addressLink }), { focus: true });
        announce('The live lookup finished with nothing to add.');
      }
      return;
    }
    panel.step({ phase: 'write' });
    const merged = await db.liveMerge(payload);
    state.live.set(hash, { at: payload.at, requests: client.requests, ms: performance.now() - t0, merged });
    state.liveBusy = null;
    await refreshHeader();
    if (run === state.run) {
      await runSearch(hash, { fromLive: true, focus: true }); // it announces the result
    } else {
      showEngineBanner(`Live lookup of ${short(hash)} finished and was added to the graph. Trace it to see the result.`, 'ok', 12000);
    }
  } catch (err) {
    state.liveBusy = null;
    if (run === state.run) {
      showView(Live.renderLiveError(err, { hash, requests: client.requests, cfg: state.liveCfg, mode: 'lookup', onRetry: () => startLookup(hash, { existed }) }), { focus: true });
      announce('The live lookup stopped. Nothing was added to the graph.');
    } else if (err?.kind === 'aborted') {
      showEngineBanner(`Live lookup of ${short(hash)} stopped because you started another search. Nothing was added to the graph.`, 'ok', 10000);
    }
  } finally {
    if (state.liveBusy?.ac === ac) state.liveBusy = null;
  }
}

/** "Go one step further": read up to five counterparties as the crawler's second round would. */
async function startFurther(hash, candidates) {
  if (state.liveBusy || !state.rules?.ok || !candidates?.length) return;
  const ac = new AbortController();
  state.liveBusy = { ac, hash };
  const run = ++state.run;
  const t0 = performance.now();
  const panel = Live.renderProgress({ hash, mode: 'further', candidates, cfg: state.liveCfg, R: state.rules, onStop: () => ac.abort() });
  showView(panel.el, { focus: true });
  announce(`Going one step further: reading ${F.plural(candidates.length, 'address', 'addresses')} from ${state.liveCfg.host}.`);
  const client = new BlockscoutClient({ base: state.liveCfg.base, signal: ac.signal, onRequest: ({ n }) => panel.request(n), onWait: (ms) => panel.wait(ms) });
  try {
    const reads = [];
    for (let i = 0; i < candidates.length; i++) {
      panel.address(i);
      const read = await readAddress(client, candidates[i].hash, state.rules, { expandHubs: false, onStep: panel.step });
      panel.addressDone(i, read);
      reads.push(read);
    }
    const payload = buildMergePayload(reads, { at: nowIso() });
    panel.step({ phase: 'write' });
    const merged = await db.liveMerge(payload);
    const info = state.live.get(hash) ?? {};
    info.further = { at: payload.at, requests: client.requests, ms: performance.now() - t0, merged, candidates: reads.length, expanded: reads.filter((r) => r.expanded).length, hubs: reads.filter((r) => !r.expanded).length };
    state.live.set(hash, info);
    state.liveBusy = null;
    await refreshHeader();
    if (run === state.run) await runSearch(hash, { fromLive: true, focus: true });
  } catch (err) {
    state.liveBusy = null;
    if (run === state.run) {
      showView(Live.renderLiveError(err, { hash, requests: client.requests, cfg: state.liveCfg, mode: 'further', onRetry: () => startFurther(hash, candidates) }), { focus: true });
      announce('Going one step further stopped. Nothing was added to the graph.');
    } else if (err?.kind === 'aborted') {
      showEngineBanner('Going one step further stopped because you started another search. Nothing was added to the graph.', 'ok', 10000);
    }
  } finally {
    if (state.liveBusy?.ac === ac) state.liveBusy = null;
  }
}

boot();

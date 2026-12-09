// Tracehop: the page. Loads a snapshot into Relate (in a worker, via
// src/db.js), shows what was loaded, and answers searches with Cypher.
//
// URL options
//   ?data=synthetic        always use the synthetic test snapshot
//   ?liveApi=<url>         tests only: the API base for live lookup (loopback or this host; see ui/live.js)
//   #address=0x…&direction=either&hops=4&ordered=0   run this search on load
//                                                     (the page keeps this up to date)
// A link never starts a live lookup: the page shows the button and waits.

import * as db from '../src/db.js';
import * as Q from '../src/queries.js';
import { rulesFromMeta, buildMergePayload } from '../src/live-logic.js';
import { BlockscoutClient, readAddress, nowIso } from '../src/live-lookup.js';
import { h, fill, $ } from './dom.js';
import * as F from './format.js';
import { renderResult, renderInvalid, renderError, addressLink } from './route.js';
import { renderNeighbourhood } from './neighbours.js';
import { releaseDetachedGraphs } from './graph.js';
import { setupConsole } from './console.js';
import { pickExamples, renderExamples } from './examples.js';
import { renderAbout } from './about.js';
import { setupSuggest } from './suggest.js';
import * as Live from './live.js';

const REAL_URL = 'data/snapshot.json';
const SYNTHETIC_URL = 'test-data/synthetic-snapshot.json';
const query = new URLSearchParams(location.search);

const state = {
  loaded: false,
  meta: null,
  run: 0,
  renders: 0,
  last: null, // {hash, opts}
  console: null,
  suggest: null,
  bannerTimer: 0,
  header: null, // {loadMs, version, source}: to draw the header again after a live lookup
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
  ordered: $('#ordered'),
  results: $('#results'),
  neighbours: $('#neighbours'),
  live: $('#live'),
};

const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const announce = (text) => { els.live.textContent = ''; setTimeout(() => { els.live.textContent = text; }, 30); };

// ------------------------------------------------------------------ loading

function setStep(name, status, detail, fraction) {
  const li = document.querySelector(`.load-steps [data-step="${name}"]`);
  if (!li) return;
  li.dataset.status = status;
  if (detail !== undefined) li.querySelector('.load-detail').textContent = detail;
  const bar = li.querySelector('.load-bar > span');
  if (bar && fraction !== undefined) bar.style.width = `${Math.round(fraction * 100)}%`;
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
    showEngineBanner('Reloading the snapshot into the restarted engine…', 'busy');
  } else if (s === 'loaded' && /restarted/.test(reason ?? '')) {
    const info = db.client.lastRestart ?? {};
    if (info.liveLost) {
      state.live.clear();
      showEngineBanner(`The engine restarted and the snapshot is loaded again, but the ${F.plural(info.liveLost, 'live lookup')} from this session could not be added back, so what ${info.liveLost === 1 ? 'it' : 'they'} added is gone. Look the address up again to add it back.`, 'error');
    } else {
      showEngineBanner(`The engine restarted and the snapshot is loaded again${info.liveReplayed ? `, with this session's live additions added back (${F.plural(info.liveReplayed, 'lookup round')})` : ''}. You can search now; fewer hops or one direction will be quicker.`, 'ok', 12000);
    }
    refreshHeader();
  } else if (s === 'failed') {
    showEngineBanner('The engine stopped and could not restart. Reload the page to start again.', 'error');
  }
}

function renderHeader(stats, { loadMs, version, source }) {
  state.header = { loadMs, version, source };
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

async function boot() {
  db.onState(onEngineState);
  wireForm();
  state.console = setupConsole($('#console'), db);
  state.suggest = setupSuggest(els.q, $('#suggestions'), db, (hash) => runSearch(hash));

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
    renderAbout($('#about'), { meta, stats, hubReasons, engineVersion: info.version, liveHost: state.liveCfg.host });

    const examples = await pickExamples(db);
    renderExamples($('#examples'), examples, (hash) => {
      // the settings each example was checked with
      setOpts({ direction: 'either', maxHops: 4, requireTimeOrder: false });
      els.q.value = hash;
      runSearch(hash);
    }, openInConsole);
    setStep('count', 'done', `${F.ms(performance.now() - t0)} in all`);

    state.loaded = true;
    els.btn.disabled = false;
    els.btn.textContent = 'Find paths';
    document.body.dataset.state = 'ready';
    fill(els.results, h('div.results-empty', null,
      h('h2', null, 'Ready'),
      h('p', null, `${F.count(stats.addresses)} addresses are loaded. Paste an address above, pick a suggestion, or try one of the examples.`)));

    if (!runFromHash()) els.q.focus({ preventScroll: true });
  } catch (err) {
    document.body.dataset.state = 'failed';
    const e = $('#load-error');
    e.hidden = false;
    e.textContent = `The snapshot could not be loaded: ${err?.message ?? err}. Reload the page to try again.`;
    els.btn.textContent = 'Not available';
    for (const li of document.querySelectorAll('.load-steps [data-status="active"]')) li.dataset.status = 'failed';
  }
}

// ------------------------------------------------------------------ search

function readOpts() {
  const direction = els.form.elements.direction.value;
  return {
    direction,
    maxHops: Number(els.hops.value),
    requireTimeOrder: direction !== 'either' && els.ordered.checked,
    k: 3,
  };
}

function setOpts({ direction, maxHops, requireTimeOrder }) {
  if (direction) for (const r of els.form.elements.direction) r.checked = r.value === direction;
  if (maxHops) els.hops.value = String(maxHops);
  els.ordered.checked = !!requireTimeOrder;
  syncOptions();
}

function syncOptions() {
  const d = els.form.elements.direction.value;
  $('#options-now').textContent = `${F.DIRECTION[d].short}, up to ${F.plural(Number(els.hops.value), 'hop')}${d !== 'either' && els.ordered.checked ? ', in time order' : ''}`;
  $('#direction-hint').textContent = F.DIRECTION[d].hint;
  els.ordered.disabled = d === 'either';
  if (d === 'either') els.ordered.checked = false;
  $('#ordered-hint').textContent = d === 'either'
    ? 'Choose Received from or Sent to to use this. It keeps only routes where each transfer could have followed the one before.'
    : 'Keeps only routes where each transfer could have followed the one before. The route found may then be longer.';
}

function wireForm() {
  els.form.addEventListener('submit', (e) => {
    e.preventDefault();
    state.suggest?.close();
    runSearch(els.q.value);
  });
  els.form.addEventListener('change', () => syncOptions());
  // Options are open on wide screens and folded on phones.
  const wide = matchMedia('(min-width: 720px)');
  const fold = () => { $('#options-wrap').open = wide.matches; };
  wide.addEventListener('change', fold);
  fold();
  syncOptions();
}

function updateHash(hash, opts) {
  const p = new URLSearchParams({ address: hash, direction: opts.direction, hops: String(opts.maxHops), ordered: opts.requireTimeOrder ? '1' : '0' });
  history.replaceState(null, '', `${location.pathname}${location.search}#${p}`);
}

function runFromHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const address = p.get('address');
  if (!address) return false;
  const direction = ['either', 'received', 'sent'].includes(p.get('direction')) ? p.get('direction') : 'either';
  const hops = Math.min(6, Math.max(1, Number(p.get('hops')) || 4));
  setOpts({ direction, maxHops: hops, requireTimeOrder: p.get('ordered') === '1' && direction !== 'either' });
  els.q.value = address;
  runSearch(address);
  return true;
}

function showResult(el, { reveal = false } = {}) {
  fill(els.results, el);
  releaseDetachedGraphs(); // the graph of the result this one replaced
  els.results.dataset.run = String(++state.renders);
  if (reveal) {
    const r = els.results.getBoundingClientRect();
    if (r.top < 0 || r.top > innerHeight * 0.6) els.results.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'start' });
  }
}

function openInConsole(statement, params) { state.console.open(statement, params); }

// How many counterparties the graph draws around an address ("Show its counterparties",
// and the drawing of an address with no path).
const GRAPH_COUNTERPARTIES = 8;

const resultCtx = () => ({
  meta: state.meta,
  onNeighbours: (hash) => showNeighbours(hash),
  onSearch: (hash) => { els.q.value = hash; runSearch(hash); },
  fetchCounterparties: (hash) => db.neighbourhood(hash, { limit: GRAPH_COUNTERPARTIES }),
  onEdit: openInConsole,
  onMore: () => state.last && runSearch(state.last.hash, { k: 10 }),
  onDirection: (direction) => {
    if (!state.last) return;
    setOpts({ direction, maxHops: state.last.opts.maxHops, requireTimeOrder: false });
    runSearch(state.last.hash, { reveal: false });
  },
  live: {
    cfg: state.liveCfg,
    rules: state.rules,
    busy: !!state.liveBusy,
    info: (hash) => state.live.get(hash),
    onLookup: (hash, { existed }) => startLookup(hash, { existed }),
    onFurther: (hash, candidates) => startFurther(hash, candidates),
  },
});

/**
 * Answers one search: is the address in the snapshot, then the shortest paths.
 * A new search stops a live lookup that is still fetching (nothing is added).
 * @param {string} raw what was typed or picked
 * @param {{k?: number, reveal?: boolean, fromLive?: boolean}} [o]
 */
async function runSearch(raw, { k = 3, reveal = true, fromLive = false } = {}) {
  if (!state.loaded) return;
  const text = String(raw ?? '').trim();
  if (!text) { els.q.focus(); return; }
  if (state.liveBusy && !fromLive) state.liveBusy.ac.abort();
  const opts = { ...readOpts(), k };
  const run = ++state.run;
  els.results.setAttribute('aria-busy', 'true');
  els.btn.disabled = true;
  els.btn.textContent = 'Searching…';
  const t0 = performance.now();
  try {
    let found = await db.findAddress(text);
    if (run !== state.run) return;
    if (!found.valid) {
      // Not an address: treat it as part of a label. One match is searched; several are offered.
      const matches = text.length >= 3 ? await db.suggest(text, { limit: 8 }) : [];
      if (run !== state.run) return;
      if (matches.length !== 1) {
        showResult(renderInvalid(text, matches, (hash) => { els.q.value = hash; runSearch(hash); }), { reveal });
        announce(matches.length ? 'Several addresses match. Pick one.' : 'That is not an Ethereum address.');
        return;
      }
      found = await db.findAddress(matches[0].hash);
      if (run !== state.run) return;
    }
    els.q.value = found.hash;
    const res = found.found ? await db.pathsToFlagged(found.hash, opts) : null;
    const roundTripMs = performance.now() - t0;
    if (run !== state.run) return;
    // The nearest path in the other two directions, so the effect of
    // switching direction is visible at a glance (each is one more query).
    let compare = null;
    if (res) {
      compare = { [opts.direction]: { hops: res.paths[0]?.hops ?? 0 } };
      try {
        for (const d of ['either', 'received', 'sent']) {
          if (d === opts.direction) continue;
          const c = await db.pathsToFlagged(found.hash, { direction: d, maxHops: opts.maxHops, k: 1 });
          compare[d] = { hops: c.paths[0]?.hops ?? 0, engineMs: c.engineMs };
        }
      } catch { compare = null; }
      if (run !== state.run) return;
    }
    // After a first live round that reached nothing: the candidates for one step further.
    let liveNext = null;
    const info = state.live.get(found.hash);
    if (res && !res.paths.length && info && !info.further && found.address.liveLookedUp && found.address.expanded) {
      try {
        const params = { hash: found.hash, limit: 5 };
        const q = await db.query(Q.LIVE_NEXT, params);
        liveNext = { candidates: q.rows, cypher: { statement: Q.LIVE_NEXT, params, engineMs: q.elapsedMs } };
      } catch { liveNext = null; }
      if (run !== state.run) return;
    }
    // No path: the graph shows what is around the address instead (the Neighbours query).
    let around = null;
    if (res && !res.paths.length && found.counterparties > 0) {
      try { around = await db.neighbourhood(found.hash, { limit: GRAPH_COUNTERPARTIES }); } catch { around = null; }
      if (run !== state.run) return;
    }
    state.last = { hash: found.hash, opts };
    updateHash(found.hash, opts);
    showResult(renderResult({ found, res, opts, roundTripMs, compare, liveNext, around }, resultCtx()), { reveal });
    announce(!found.found ? 'This address is not in the snapshot.'
      : res.paths.length ? `${res.paths.length === 1 ? 'Path found' : `${res.paths.length} paths found`}. The nearest is ${F.plural(res.paths[0].hops, 'hop')}.`
        : 'No path in this snapshot.');
  } catch (err) {
    if (run !== state.run) return;
    showResult(renderError(err), { reveal });
    announce('The search failed.');
  } finally {
    if (run === state.run) {
      els.results.removeAttribute('aria-busy');
      els.btn.disabled = false;
      els.btn.textContent = 'Find paths';
    }
  }
}

// ------------------------------------------------------------- live lookup

async function refreshHeader() {
  if (!state.header) return;
  try { renderHeader(await db.stats(), state.header); } catch { /* the header keeps its last counts */ }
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
  els.results.removeAttribute('aria-busy');
  showResult(panel.el, { reveal: true });
  announce(`Live lookup started: reading ${F.shortHash(hash)} from ${state.liveCfg.host}.`);
  const client = new BlockscoutClient({ base: state.liveCfg.base, signal: ac.signal, onRequest: ({ n }) => panel.request(n), onWait: (ms) => panel.wait(ms) });
  try {
    const read = await readAddress(client, hash, state.rules, { expandHubs: true, onStep: panel.step });
    const payload = buildMergePayload([read], { at: nowIso() });
    if (!existed && payload.flows.length === 0) {
      state.liveBusy = null;
      if (run === state.run) {
        showResult(Live.renderNothing(read, { hash, requests: client.requests, cfg: state.liveCfg, R: state.rules, addressLink }));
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
      await runSearch(hash, { reveal: false, fromLive: true }); // it announces the result
    } else {
      showEngineBanner(`Live lookup of ${F.shortHash(hash)} finished and was added to the graph. Search for it to see the result.`, 'ok', 12000);
    }
  } catch (err) {
    state.liveBusy = null;
    if (run === state.run) {
      showResult(Live.renderLiveError(err, { hash, requests: client.requests, cfg: state.liveCfg, mode: 'lookup', onRetry: () => startLookup(hash, { existed }) }), { reveal: true });
      announce('The live lookup stopped. Nothing was added to the graph.');
    } else if (err?.kind === 'aborted') {
      showEngineBanner(`Live lookup of ${F.shortHash(hash)} stopped because you started another search. Nothing was added to the graph.`, 'ok', 10000);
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
  showResult(panel.el, { reveal: true });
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
    if (run === state.run) await runSearch(hash, { reveal: false, fromLive: true });
  } catch (err) {
    state.liveBusy = null;
    if (run === state.run) {
      showResult(Live.renderLiveError(err, { hash, requests: client.requests, cfg: state.liveCfg, mode: 'further', onRetry: () => startFurther(hash, candidates) }), { reveal: true });
      announce('Going one step further stopped. Nothing was added to the graph.');
    } else if (err?.kind === 'aborted') {
      showEngineBanner('Going one step further stopped because you started another search. Nothing was added to the graph.', 'ok', 10000);
    }
  } finally {
    if (state.liveBusy?.ac === ac) state.liveBusy = null;
  }
}

// ------------------------------------------------------------- neighbours

let nbrSeq = 0;
async function showNeighbours(hash, limit = 15) {
  const mine = ++nbrSeq;
  els.neighbours.setAttribute('aria-busy', 'true');
  const t0 = performance.now();
  try {
    const n = await db.neighbourhood(hash, { limit });
    if (mine !== nbrSeq) return;
    const el = renderNeighbourhood(n, {
      onSearch: (x) => { els.q.value = x; runSearch(x); },
      onNeighbours: (x, l) => showNeighbours(x, l),
      onEdit: openInConsole,
    }, { roundTripMs: performance.now() - t0, limit });
    fill(els.neighbours, el);
    els.neighbours.dataset.hash = hash;
    const heading = el.querySelector('h2');
    heading?.focus({ preventScroll: true });
    const r = els.neighbours.getBoundingClientRect();
    if (r.top < 0 || r.top > innerHeight * 0.7) els.neighbours.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'start' });
  } catch (err) {
    if (mine !== nbrSeq) return;
    fill(els.neighbours, h('div.nbr', { dataset: { status: 'error' } }, h('h2', null, 'Neighbours'), h('p', null, `Could not load the neighbours: ${err?.message ?? err}`)));
  } finally {
    if (mine === nbrSeq) els.neighbours.removeAttribute('aria-busy');
  }
}

boot();

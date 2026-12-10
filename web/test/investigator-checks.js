// In-page helpers for the investigator checks (test/investigator-run.mjs drives
// them through the DevTools protocol). They act only through the page's own
// controls: the search box, the hop limit, the question field and its buttons.

import { graphState } from '../ui/graph.js';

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
const idle = () => !$('#inspector').hasAttribute('aria-busy') && ($('#canvas').dataset.view !== 'graph' || ['ready', 'error'].includes($('#canvas').dataset.graph));

/** Searches an address at a hop limit and waits for its answer view. */
export async function search(hash, hops = 4) {
  $('#hops').value = String(hops);
  const q = $('#q');
  q.value = hash;
  q.dispatchEvent(new Event('input', { bubbles: true }));
  const before = $('#inspector').dataset.run;
  $('#search-btn').click();
  await waitFor(() => $('#inspector').dataset.run !== before && idle() && $('#inspector').dataset.view === 'answer', { what: `the answer for ${hash}` });
  await waitFor(() => $('#ask-body .inv') && !['intro', undefined].includes($('#ask-body .inv').dataset.state), { what: 'the investigator panel' });
  return read();
}

/** Waits until the relay probe has answered (the field or the "not available" note). */
export async function ready() {
  await waitFor(() => document.body.dataset.relay && document.body.dataset.relay !== 'pending' && ($('#inv-q') || $('.inv [data-kind="unavailable"]')), { what: 'the probe' });
  await sleep(100);
  return read();
}

/** Types a question and presses Ask. */
export async function ask(question) {
  await ready();
  const input = $('#inv-q');
  input.value = question;
  $('.inv-form button[type="submit"]').click();
  await waitFor(() => $('.inv')?.dataset.state === 'running', { what: 'the investigation to start', timeout: 5000 });
}

/** Waits for the investigation to end, then reads the panel. */
export async function settle(timeout = 60000) {
  await waitFor(() => ['done', 'stopped', 'error', 'idle', 'unavailable'].includes($('.inv')?.dataset.state), { what: 'the investigation to end', timeout });
  return read();
}

/** Waits until `n` steps have finished (done or error). */
export async function steps(n) {
  await waitFor(() => $$('.inv-step').filter((s) => s.dataset.status !== 'running').length >= n, { what: `${n} steps` });
  return read();
}

/** Waits until the screen reader live region says something matching `pattern` (a RegExp source); returns its text or null. */
export async function heard(pattern, timeout = 5000) {
  const re = new RegExp(pattern);
  try { return await waitFor(() => re.test($('#live').textContent) && $('#live').textContent, { timeout, what: 'an announcement' }); } catch { return null; }
}

export function stop() { $('.inv-stop').click(); }

/** Starts keeping everything said in the live region, for said(). */
let saidLog = null;
export function listen() {
  saidLog = [];
  new MutationObserver(() => { const t = $('#live').textContent; if (t) saidLog.push(t); }).observe($('#live'), { childList: true, characterData: true, subtree: true });
}
export const said = () => saidLog ?? [];

/** Changes the hop limit as a visitor would, and waits for the new answer. */
export async function changeHops(hops) {
  const before = $('#inspector').dataset.run;
  const s = $('#hops');
  s.value = String(hops);
  s.dispatchEvent(new Event('change', { bubbles: true }));
  await waitFor(() => $('#inspector').dataset.run !== before && idle() && $('#inspector').dataset.view === 'answer', { what: 'the answer at the new hop limit' });
  return read();
}

/** Clicks one finding; returns the arrows and addresses then highlighted, and the query bar. */
export async function clickFinding(i) {
  $$('.inv-finding-btn')[i].click();
  await sleep(50);
  const g = graphState();
  return { linkedEdges: (g?.edges ?? []).filter((e) => e.linked).map((e) => `${e.from}>${e.to}`), bar: $('#q-line').textContent, barKey: $('#query').dataset.statement ?? '' };
}

const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) }; };

/** Where the parts of the workbench are, and what of the panel is on screen without scrolling. */
export async function layout() {
  await sleep(250); // the canvas re-fits after a resize
  const g = graphState();
  const inView = (el) => { const r = el?.getBoundingClientRect(); return !!r && r.width > 0 && r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth; };
  const ask = $('#ask');
  return {
    vw: innerWidth, vh: innerHeight, scrollY, relay: document.body.dataset.relay, mode: $('#main').dataset.ask,
    askHidden: ask.hidden, showHidden: $('#ask-show').hidden,
    ask: ask.hidden ? null : box(ask), canvas: box($('#canvas')), insp: box($('#inspector')), query: box($('#query')), show: $('#ask-show').hidden ? null : box($('#ask-show')),
    columns: getComputedStyle($('#main')).gridTemplateColumns,
    title: $('#ask-title').textContent, about: $('#ask-about').textContent,
    inView: {
      title: inView($('#ask-title')), privacy: inView($('.inv-privacy')), field: inView($('#inv-q')), ask: inView($('.inv-form button[type="submit"]')),
      suggestions: $$('.inv-suggestion').length > 0 && $$('.inv-suggestion').every(inView),
    },
    pageScrolls: document.documentElement.scrollHeight > document.documentElement.clientHeight + 1,
    askScrollTop: ask.scrollTop,
    graph: g ? { size: g.size, extent: g.extent, zoom: g.zoom, overlaps: g.overlaps.length } : null,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}

/** The stacked (phone) layout: where the closed row is, what it says to a screen reader, and where the answer starts. */
export async function stackedRow() {
  const l = await layout();
  const s = $('#ask-show');
  const verdict = $('#inspector h2');
  return {
    ...l, label: s.getAttribute('aria-label'), expanded: s.getAttribute('aria-expanded'), controls: s.getAttribute('aria-controls'),
    rowText: s.textContent, verdictTop: verdict ? Math.round(verdict.getBoundingClientRect().top + scrollY) : null, showTop: l.show ? l.show.top + scrollY : null,
    stored: sessionStorage.getItem('tracehop.ask'),
  };
}
/** Puts focus on the closed row's button, for a key press. */
export function focusShow() { $('#ask-show').focus(); return document.activeElement?.id; }
export const focused = () => document.activeElement?.id ?? '';

/** Hides the panel with its own button, or brings it back with "Ask Claude"; returns the layout after. */
export async function hide() { $('#ask-hide').click(); await sleep(400); return { ...(await layout()), focus: document.activeElement?.id ?? '' }; }
export async function show() { $('#ask-show').click(); await sleep(400); return { ...(await layout()), focus: document.activeElement?.id ?? '' }; }

/** Selects an address in the side panel (as a reader would), then an arrow; returns what the panel and the side panel show. */
export async function explore() {
  const before = $('#inspector').dataset.run;
  const addr = $$('#inspector .leg .addr')[1] ?? $('#inspector .addr');
  addr.click();
  await waitFor(() => $('#inspector').dataset.run !== before && $('#inspector').dataset.view === 'address', { what: 'the address view' });
  const afterAddress = { view: $('#inspector').dataset.view, ...read() };
  const b2 = $('#inspector').dataset.run;
  $('#inspector [data-flow].amt, #inspector button.amt')?.click();
  await waitFor(() => $('#inspector').dataset.run !== b2, { what: 'the flow view', timeout: 5000 }).catch(() => {});
  return { address: afterAddress, flow: { view: $('#inspector').dataset.view, ...read() } };
}

/**
 * Whether the finished run fits the Ask column: nothing is wider than the column
 * or sticks out of it, and no box scrolls sideways. Also reads the short
 * addresses, and what a copy of the first one gives.
 */
export function fit() {
  const ask = $('#ask');
  const col = ask.getBoundingClientRect();
  const out = $$('#ask *').filter((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && (r.width > col.width + 0.5 || r.left < col.left - 0.5 || r.right > col.right + 0.5);
  }).map((el) => `${el.tagName.toLowerCase()}.${el.className}`);
  const blocks = [ask, ...$$('#ask .inv, #ask .inv-question, #ask .inv-findings, #ask .inv-finding, #ask .inv-finding-btn, #ask .inv-checks, #ask .inv-checks li, #ask .inv-summary')];
  const scrolls = blocks.filter((el) => el.scrollWidth > el.clientWidth).map((el) => `${el.className}: ${el.scrollWidth} > ${el.clientWidth}`);
  const addrs = $$('#ask .inv-addr');
  let copied = null;
  if (addrs[0]) {
    const range = document.createRange();
    range.selectNodeContents(addrs[0]);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    copied = sel.toString();
    sel.removeAllRanges();
  }
  return {
    width: Math.round(col.width), out, scrolls,
    // what is drawn: the start, the CSS ellipsis and the end; the middle is clipped to a 1 px box
    shown: addrs.map((a) => `${a.firstChild.textContent}${getComputedStyle(a.lastChild, '::before').content.match(/"(.*?)"/)?.[1] ?? ''}${a.lastChild.textContent}`),
    middleHidden: addrs.every((a) => a.children[0].getBoundingClientRect().width <= 1),
    titles: addrs.map((a) => a.title), copied,
    inSentence: $$('#ask .inv-finding-btn')[0]?.querySelectorAll('.inv-addr').length ?? 0,
    inChecks: $$('#ask .inv-checks .inv-addr').length, inSummary: $$('#ask .inv-summary .inv-addr').length, inQuestion: $$('#ask .inv-question .inv-addr').length,
    mono: addrs.every((a) => /mono/i.test(getComputedStyle(a).fontFamily)),
  };
}

/** The start screen's panel, or the panel for an address not in the snapshot. */
export function intro() {
  const el = $('#ask-body .inv');
  return {
    state: el?.dataset.state, text: $('.inv-intro', el)?.textContent ?? '', fieldDisabled: !!$('#inv-q-wait', el)?.disabled, activeField: !!$('#inv-q'),
    clickable: $$('.inv-suggestion', el).length, examples: $$('.inv-examples li', el).length, visible: !$('#ask').hidden, about: $('#ask-about').textContent,
    inspectorPanel: !!$('#inspector .inv, #inspector [data-action="ask-jump"]'),
  };
}

/** Searches something that is not in the snapshot and waits for its view. */
export async function searchMissing(hash) {
  const before = $('#inspector').dataset.run;
  $('#q').value = hash;
  $('#search-btn').click();
  await waitFor(() => $('#inspector').dataset.run !== before && idle() && $('#inspector').dataset.view === 'not-found', { what: 'the not-found view' });
  return intro();
}

/** What the investigator panel shows. */
export function read() {
  const el = $('#ask-body .inv');
  if (!el) return { present: false };
  return {
    present: true,
    shown: !$('#ask').hidden,
    inInspector: !!$('#inspector .inv, #inspector [data-action="ask-jump"]'),
    state: el.dataset.state,
    end: el.dataset.end ?? null,
    privacy: $('.inv-privacy', el)?.textContent ?? '',
    field: !!$('#inv-q', el),
    suggestions: $$('.inv-suggestion', el).length,
    steps: $$('.inv-step', el).map((s) => ({ tool: s.dataset.tool, status: s.dataset.status, rows: s.dataset.rows ? Number(s.dataset.rows) : null, text: [...s.children].map((c) => c.textContent).join(' | ') })),
    findings: $$('.inv-finding', el).map((f) => ({ status: f.dataset.status, claim: f.dataset.claim, text: [...$('.inv-finding-btn', f).children].map((c) => c.textContent).join(': '), checks: $$('.inv-checks li', f).map((c) => ({ ok: c.dataset.ok === 'true', text: c.textContent })), button: $('.inv-finding-btn', f).tagName })),
    alerts: $$('.inv-alert', el).map((a) => a.dataset.kind),
    alertText: $$('.inv-alert', el).map((a) => a.textContent).join(' '),
    summary: $('.inv-summary', el)?.textContent ?? null,
    summaryNote: $('.inv-summary-note', el)?.textContent ?? null,
    retryNotes: $$('.inv-note[data-kind="retry"]', el).map((n) => n.textContent),
    usage: $('.inv-usage', el)?.textContent ?? null,
    retrace: !!$('[data-action="retrace"]', el),
    bar: $('#q-line').textContent,
    barKey: $('#query').dataset.statement ?? '',
    how: $('#how').textContent,
    live: $('#live').textContent,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}

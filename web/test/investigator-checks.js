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
  await waitFor(() => $('#inspector .inv') && $('#inspector .inv').dataset.state !== undefined, { what: 'the investigator panel' });
  return read();
}

/** Waits until the relay probe has answered (the field or the "not available" note). */
export async function ready() {
  await waitFor(() => $('#inv-q') || $('.inv [data-kind="unavailable"]'), { what: 'the probe' });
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

/** What the investigator panel shows. */
export function read() {
  const el = $('.inv');
  if (!el) return { present: false };
  return {
    present: true,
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
    usage: $('.inv-usage', el)?.textContent ?? null,
    retrace: !!$('[data-action="retrace"]', el),
    bar: $('#q-line').textContent,
    barKey: $('#query').dataset.statement ?? '',
    how: $('#how').textContent,
    live: $('#live').textContent,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}

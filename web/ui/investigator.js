// The investigator: "Ask Claude", a panel of its own to the left of the canvas
// (a column of the workbench, index.html #ask). It belongs to the current
// search: the page tells it the answer (setAnswer), and a new answer resets it.
// Selecting things on the canvas or in the side panel leaves it alone. The
// visitor asks a question in plain words; Claude answers it in visible steps, each a
// tool call that this page runs against Relate in the tab (src/investigator-tools.js).
// The query bar follows each step's Cypher, the canvas highlights what each step
// touched, and the step list grows as it goes. Claude finishes with typed
// findings, which the page checks against the graph (src/investigator-check.js)
// before showing any of them.
//
// The loop runs here. The browser never calls the model API and holds no key:
// each turn is one POST to this site's relay (api/investigate.js), which streams
// the model's reply back as NDJSON. Only the question and the tool results this
// page sends leave the browser.

import { h, fill } from './dom.js';
import { NARROW_BELOW } from './graph-model.js';
import * as F from './format.js';
import { MAX_TURNS, LOOKUP_BUDGET, firstMessage, echoContent, toolCalls, checkToolInput } from '../src/investigator-spec.js';
import { createTools, describeCall, ToolError } from '../src/investigator-tools.js';
import { checkFindings, AMOUNT_TOLERANCE } from '../src/investigator-check.js';
import { buildMergePayload } from '../src/live-logic.js';
import { BlockscoutClient, readAddress, nowIso } from '../src/live-lookup.js';

export const SUMMARY_NOTE = 'Written by Claude from the findings above. The page does not check this text.';

export const PRIVACY = 'Your question and the graph rows the model reads are sent through this site\'s relay to Anthropic\'s Claude. The database and every query run in this browser.';

const SUGGESTED = [
  'Where could money to this address have come from, and do the dates fit?',
  'Which counterparties connect this address to the sanctions list?',
  'Is there any route to a sanctioned address within the hop limit, and how strong is it?',
];

const MAX_QUESTION = 500;

export const INTRO = [
  'Trace an address, then ask a question about it in plain words.',
  'Claude reads the graph step by step, and every step runs here in this browser, in Relate.',
  'Every finding is checked against the graph before it is shown.',
];

// Three columns (Ask Claude, canvas, side panel) from this width; between the
// workbench's own breakpoint (graph.js WIDE) and this one the panel opens over the
// canvas instead, and starts closed; stacked (narrower or shorter), it starts closed too. The canvas keeps at least 1200 - 340 - 372 = 488 px.
export const ASK_COLUMNS = '(min-width: 1200px) and (min-height: 560px)';
const ASK_OVERLAY = '(min-width: 900px) and (max-width: 1199.98px) and (min-height: 560px)';
// Stacked (phones, short windows): the panel sits under the canvas, so it starts
// closed, as one row, and the answer in the side panel stays near the top.
const ASK_STACKED = 'not ((min-width: 900px) and (min-height: 560px))';
const STORE = 'tracehop.ask'; // "open" or "closed", for this session
// With the column open the canvas is 488 to about 760 px wide on common screens:
// there routes run top to bottom, which draws a long route larger than left to right.
const NARROW_WITH_ASK = 760;

const STOPS = {
  unavailable: 'The investigator is not available on this copy of Tracehop: its relay is switched off, or the page is served without it. Everything else on the page works as before.',
  rate_limited: 'The relay has had too many questions in a short time. Try again in a few minutes.',
  refused: 'Claude declined to answer this question. Try asking about the routes and flows of this address in other words.',
  step_limit: `The investigation reached its limit of ${MAX_TURNS} steps without finishing, so it has no findings. The steps above show what it read.`,
  max_tokens: 'Claude\'s reply was cut off before it finished, so its last step was not run.',
  network: 'The connection to the relay was lost. Check the connection and try again.',
  upstream_network: 'The relay\'s connection to Claude dropped. Try again in a minute.',
  overloaded: 'Claude is busy right now. Try again in a minute.',
  upstream: 'Claude returned an error. Try again in a minute.',
  bad_output: 'Claude\'s reply could not be read, twice. Try again.',
  bad_request: 'The relay refused the request because it did not pass its checks.',
  no_findings: 'Claude finished without findings that the page could check, so none are shown.',
  stopped: 'You stopped the investigation. Nothing more was sent.',
};

class RelayError extends Error {
  constructor(kind, message) { super(message ?? kind); this.kind = kind; }
}

// A dropped connection, between the page and the relay or the relay and Claude,
// is tried once more: the relay keeps nothing, and the page sends the whole
// conversation each time, so the same request can be sent again. Tools run only
// after a complete assistant message, so a retry cannot run one twice.
export const RETRY_NOTE = 'The connection dropped. Trying once more.';
const RETRY_AFTER_MS = 1000;
const DROPPED = new Set(['network', 'upstream_network']);
const pause = (ms, signal) => new Promise((resolve, reject) => {
  if (signal.aborted) { reject(new RelayError('stopped')); return; }
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); reject(new RelayError('stopped')); }, { once: true });
});

const short = F.shortHash;

// A full address (0x and 40 hex digits, not part of a longer hex string).
const FULL_ADDRESS = /(?<![0-9a-fA-Fx])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;

/**
 * Text from the model or the checker, with every full address shown short
 * (0xdb27…a8fe) in the mono font so it fits the column. The middle digits stay
 * in the text, visually hidden, so a screen reader and a copy get the whole
 * address; the ellipsis is drawn by CSS. The full address is also the title.
 */
function withAddresses(text) {
  const s = String(text ?? '');
  const out = [];
  let at = 0;
  for (const m of s.matchAll(FULL_ADDRESS)) {
    const a = m[0];
    out.push(s.slice(at, m.index),
      h('span.mono.inv-addr', { title: a }, a.slice(0, 6), h('span.inv-addr-mid', null, a.slice(6, -4)), h('span.inv-addr-end', null, a.slice(-4))));
    at = m.index + a.length;
  }
  out.push(s.slice(at));
  return out.filter((x) => x !== '');
}

/**
 * @param {object} o
 * @param {object} o.db src/db.js
 * @param {object} o.bar the query bar (setLine)
 * @param {object} o.canvas the canvas (link, has)
 * @param {Function} o.announce speaks to screen readers
 * @param {Function} o.addSteps adds statements to "How this was answered"
 * @param {{cfg: Function, rules: Function, busy: Function, done: Function}} o.live live lookup settings and a callback after a merge
 * @param {Function} o.onRetrace traces the address again (to redraw after lookups)
 * @param {string} [o.endpoint] the relay's URL
 * @param {object} o.ui the panel's elements in index.html: {work, aside, body, about, hide, show}
 */
export function setupInvestigator({ db, bar, canvas, announce, addSteps, live, onRetrace, meta, ui, endpoint = new URL('api/investigate', document.baseURI).href }) {
  let available = null; // null: not asked yet; then true or false
  let cur = null; // the investigation for the current answer: {answer, el, ...}
  const overlay = matchMedia(ASK_OVERLAY);
  const columns = matchMedia(ASK_COLUMNS);
  const stacked = matchMedia(ASK_STACKED);

  // Asked once, at start-up: nothing of the panel takes room until the relay says it is there.
  document.body.dataset.relay = 'pending';
  const probing = fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"probe":true}' })
    .then(async (r) => r.ok && (await r.json().catch(() => ({}))).status === 'available')
    .catch(() => false)
    .then((ok) => {
      available = ok;
      document.body.dataset.relay = ok ? 'available' : 'unavailable';
      layout();
      if (cur && !cur.started) renderIdle(cur);
      return ok;
    });

  // ---------------------------------------------------------- the column: open, closed or absent

  const stored = () => { try { return sessionStorage.getItem(STORE); } catch { return null; } };
  const store = (v) => { try { sessionStorage.setItem(STORE, v); } catch { /* the choice lasts until reload */ } };
  const isOpen = () => available === true && (stored() ? stored() === 'open' : !overlay.matches && !stacked.matches);

  function layout() {
    const open = isOpen();
    ui.work.dataset.ask = available !== true ? 'off' : open ? 'open' : 'closed';
    ui.aside.hidden = !open;
    ui.show.hidden = available !== true || open;
    canvas.setNarrowBelow?.(open && columns.matches ? NARROW_WITH_ASK : NARROW_BELOW);
  }

  ui.hide.addEventListener('click', () => { store('closed'); layout(); ui.show.focus(); announce('The Ask Claude panel is hidden.'); });
  ui.show.addEventListener('click', () => {
    store('open');
    layout();
    (ui.aside.querySelector('#inv-q') ?? ui.hide).focus();
  });
  // over the canvas (middle widths), Escape closes it
  ui.aside.addEventListener('keydown', (e) => { if (e.key === 'Escape' && overlay.matches) { e.preventDefault(); ui.hide.click(); } });
  overlay.addEventListener('change', layout);
  columns.addEventListener('change', layout);
  stacked.addEventListener('change', layout);

  const link = (ids) => canvas.link((ids ?? []).filter((id) => canvas.has(id)));

  /**
   * The answer the panel is about: an answer with a found address gives a fresh
   * question field (the same panel while that answer stands); anything else
   * (no search yet, an address not in the snapshot, an error) the introduction.
   * A running investigation for another answer is stopped.
   */
  function setAnswer(answer) {
    const found = answer?.found?.found ? answer : null;
    if (found && cur?.answer === found) return;
    cancel('search');
    if (found) {
      cur = { answer: found, el: h('div.inv', { dataset: { state: 'idle' } }), started: false };
      renderIdle(cur);
      fill(ui.about, h('span.mono', { title: found.hash }, short(found.hash)), `, up to ${F.plural(found.maxHops, 'hop')}`);
      fill(ui.body, cur.el);
    } else {
      cur = null;
      fill(ui.about);
      fill(ui.body, renderIntro());
    }
  }

  function cancel(reason = 'user') {
    if (!cur?.ac || cur.state !== 'running') return;
    cur.stopReason = reason;
    cur.ac.abort();
  }

  // ---------------------------------------------------------- views

  /** Before an address is traced: what the panel does, with the field shown but not usable yet. */
  function renderIntro() {
    return h('div.inv', { dataset: { state: 'intro' } },
      h('p.inv-intro', null, INTRO.join(' ')),
      h('div.inv-row', null,
        h('label.vh', { for: 'inv-q-wait' }, 'Your question, once you have traced an address'),
        h('input.inv-input', { id: 'inv-q-wait', type: 'text', disabled: true, placeholder: 'Trace an address first' }),
        h('button.btn.btn-go.inv-go', { type: 'button', disabled: true }, 'Ask')),
      h('p.inv-sub', null, 'Questions you could ask'),
      h('ul.inv-examples', null, SUGGESTED.map((q) => h('li', null, q))));
  }

  function head() {
    return [h('p.inv-privacy', null, PRIVACY)];
  }

  function renderIdle(inv) {
    inv.el.dataset.state = available === false ? 'unavailable' : 'idle';
    if (available === false) {
      fill(inv.el, ...head(inv), h('p.inv-alert', { dataset: { kind: 'unavailable' } }, STOPS.unavailable));
      return;
    }
    const input = h('input.inv-input', {
      id: 'inv-q', type: 'text', maxlength: String(MAX_QUESTION), autocomplete: 'off', spellcheck: 'true',
      placeholder: 'Ask a question in plain words', 'aria-describedby': 'inv-hint',
    });
    const go = h('button.btn.btn-go.inv-go', { type: 'submit', dataset: { action: 'investigate' } }, 'Ask');
    const form = h('form.inv-form', { novalidate: true, onsubmit: (e) => { e.preventDefault(); start(inv, input.value); } },
      h('label.vh', { for: 'inv-q' }, 'Your question about this address'),
      h('div.inv-row', null, input, go));
    fill(inv.el, ...head(inv), form,
      h('p.hint', { id: 'inv-hint' }, `Claude reads the graph in up to ${MAX_TURNS} steps and may look up at most ${LOOKUP_BUDGET} addresses live. Every finding is checked against the graph before it is shown.`),
      h('ul.inv-suggest', { 'aria-label': 'Suggested questions' }, SUGGESTED.map((q) => h('li', null,
        h('button.btn.btn-quiet.btn-small.inv-suggestion', { type: 'button', onclick: () => { input.value = q; start(inv, q); } }, q)))),
      inv.error ? h('p.inv-alert', { role: 'alert', dataset: { kind: inv.error } }, STOPS[inv.error] ?? STOPS.upstream) : null);
  }

  function renderRun(inv) {
    inv.el.dataset.state = 'running';
    inv.stepsEl = h('ol.inv-steps', { 'aria-label': 'Steps' });
    inv.statusEl = h('p.inv-status', null, 'Sending the question to Claude.');
    inv.stopBtn = h('button.btn.btn-small.inv-stop', { type: 'button', dataset: { action: 'stop' }, onclick: () => cancel('user') }, 'Stop');
    inv.endEl = h('div.inv-end');
    fill(inv.el, ...head(inv),
      h('p.inv-question', null, h('span.muted', null, 'You asked: '), withAddresses(inv.question)),
      inv.stepsEl,
      h('div.inv-controls', null, inv.statusEl, inv.stopBtn),
      inv.endEl);
  }

  function addStep(inv, { tool, text, code }) {
    const li = h('li.inv-step', { dataset: { tool, status: 'running' } },
      h('span.inv-step-text', null, text),
      code ? h('code.inv-code', null, code) : null,
      h('span.inv-step-meta', null, 'running'));
    inv.stepsEl.append(li);
    return {
      done({ rows, ms, summary }) {
        li.dataset.status = 'done';
        li.dataset.rows = String(rows ?? 0);
        li.querySelector('.inv-step-meta').textContent = `${summary}${ms !== null && ms !== undefined ? `, ${F.ms(ms)} in Relate` : ''}`;
      },
      fail(message) {
        li.dataset.status = 'error';
        li.querySelector('.inv-step-meta').textContent = `Not run: ${message}`;
      },
    };
  }

  function addNote(inv, text) {
    const t = text.trim();
    if (t) inv.stepsEl.append(h('li.inv-note', null, t));
  }

  function setStatus(inv, text) { if (inv.statusEl) inv.statusEl.textContent = text; }

  // ---------------------------------------------------------- the relay

  async function ask(messages, signal, onEvent) {
    let res;
    try {
      res = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages }), signal });
    } catch (err) {
      if (signal.aborted) throw new RelayError('stopped');
      throw new RelayError('network');
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const kind = res.status === 503 || res.status === 404 || res.status === 405 ? 'unavailable' : res.status === 429 ? 'rate_limited' : res.status === 409 ? 'step_limit' : res.status === 400 || res.status === 413 || res.status === 403 || res.status === 415 ? 'bad_request' : 'upstream';
      throw new RelayError(kind, body.error);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '', message = null;
    const line = (l) => {
      if (!l.trim()) return;
      let ev;
      try { ev = JSON.parse(l); } catch { return; }
      if (ev.t === 'message') message = ev.message;
      else if (ev.t === 'error') throw new RelayError(ev.kind === 'network' ? 'upstream_network' : ev.kind);
      else onEvent(ev);
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { line(buf.slice(0, i)); buf = buf.slice(i + 1); }
      }
      line(buf);
    } catch (err) {
      if (err instanceof RelayError) throw err;
      if (signal.aborted) throw new RelayError('stopped');
      throw new RelayError('network');
    }
    if (!message) throw new RelayError(signal.aborted ? 'stopped' : 'network');
    return message;
  }

  // ---------------------------------------------------------- live lookup, for the tool

  async function lookup(hash, { signal }) {
    if (live.busy()) throw new ToolError('A live lookup started from the page is still running.');
    const R = live.rules();
    if (!R?.ok) throw new ToolError('Live lookup is not available for this snapshot.');
    const t0 = performance.now();
    const client = new BlockscoutClient({ base: live.cfg().base, signal });
    let read;
    try {
      read = await readAddress(client, hash, R, { expandHubs: true });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new ToolError(`The lookup stopped: ${err?.message ?? err}. Nothing was added to the graph.`);
    }
    const payload = buildMergePayload([read], { at: nowIso() });
    const merged = payload.flows.length ? await db.liveMerge(payload) : null;
    if (merged) live.done(hash, { at: payload.at, requests: client.requests, ms: performance.now() - t0, merged });
    return { requests: client.requests, merged };
  }

  // ---------------------------------------------------------- the loop

  async function start(inv, raw) {
    const question = String(raw ?? '').trim().slice(0, MAX_QUESTION);
    if (!question || inv.state === 'running') return;
    if (available === false) { renderIdle(inv); return; }
    const a = inv.answer;
    Object.assign(inv, { question, state: 'running', started: true, stopReason: null, ac: new AbortController(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, turns: 0, lookups: 0, added: false, error: null });
    renderRun(inv);
    inv.el.querySelector('.inv-stop')?.focus();
    announce('Investigation started. Claude is reading the graph.');
    const signal = inv.ac.signal;
    const tools = createTools({ access: db, lookup: async (hash, o) => { const r = await lookup(hash, o); inv.added ||= !!r.merged; return r; } });
    const messages = [{ role: 'user', content: [{ type: 'text', text: firstMessage({ address: a.hash, maxHops: a.maxHops, synthetic: !!meta()?.synthetic, question }) }] }];
    let nudged = false, retried = false, reconnected = false, stepNo = 0;
    try {
      for (;;) {
        if (inv.turns >= MAX_TURNS) throw new RelayError('step_limit');
        setStatus(inv, inv.turns ? 'Claude is choosing the next step.' : 'Claude is reading the question.');
        let narration = '';
        let message;
        try {
          message = await ask(messages, signal, (ev) => {
            if (ev.t === 'text') narration += ev.text;
            else if (ev.t === 'block' && ev.type === 'tool_use') setStatus(inv, `Claude is writing a ${ev.name ?? 'tool'} call.`);
          });
        } catch (err) {
          if (err.kind === 'bad_output' && !retried) { retried = true; inv.turns++; continue; } // ask again once
          if (DROPPED.has(err.kind) && !reconnected && !signal.aborted) {
            reconnected = true; // once per request
            inv.stepsEl.append(h('li.inv-note', { dataset: { kind: 'retry' } }, RETRY_NOTE));
            setStatus(inv, 'Sending the same request again.');
            announce(RETRY_NOTE);
            await pause(RETRY_AFTER_MS, signal);
            continue;
          }
          throw err;
        }
        reconnected = false;
        inv.turns++;
        const u = message.usage ?? {};
        inv.usage.input += u.input_tokens ?? 0; inv.usage.output += u.output_tokens ?? 0;
        inv.usage.cacheRead += u.cache_read_input_tokens ?? 0; inv.usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
        if (message.stop_reason === 'refusal') throw new RelayError('refused');
        if (message.stop_reason === 'max_tokens') throw new RelayError('max_tokens');
        addNote(inv, message.content.filter((b, i) => b.type === 'text' && i > message.content.findLastIndex((x) => x.type === 'fallback')).map((b) => b.text).join('\n') || '');
        messages.push({ role: 'assistant', content: echoContent(message.content) });
        if (message.stop_reason === 'pause_turn') continue; // the API paused a long turn: send it back to continue
        const calls = toolCalls(message.content);
        if (!calls.length) {
          if (nudged) throw new RelayError('no_findings');
          nudged = true;
          messages.push({ role: 'user', content: [{ type: 'text', text: 'Please finish now by calling submit_findings with your findings.' }] });
          continue;
        }
        const submit = calls.find((c) => c.name === 'submit_findings' && checkToolInput(c.name, c.input).ok);
        if (submit) { await finish(inv, submit.input, ++stepNo); return; }
        const results = [];
        for (const c of calls) {
          if (signal.aborted) throw new RelayError('stopped');
          stepNo++;
          const s = addStep(inv, { tool: c.name, text: `${stepNo}. ${describeCall(c.name, c.input, { liveHost: live.cfg().host })}`, code: c.name === 'read_cypher' ? String(c.input?.statement ?? '') : null });
          const valid = checkToolInput(c.name, c.input);
          if (!valid.ok) {
            s.fail(`its input did not match the tool (${valid.error})`);
            results.push({ type: 'tool_result', tool_use_id: c.id, is_error: true, content: JSON.stringify({ INVALID_JSON: JSON.stringify(c.input), problem: valid.error }) });
            continue;
          }
          setStatus(inv, c.name === 'lookup_address' ? `Reading ${short(c.input.address)} from ${live.cfg().host}.` : 'Running the step in Relate.');
          try {
            const out = await tools.run(c.name, c.input, { signal });
            const engineMs = out.cypher.reduce((t, x) => t + (x.engineMs ?? 0), 0);
            s.done({ rows: out.rows, ms: out.cypher.length ? engineMs : null, summary: out.summary });
            if (out.cypher.length) { addSteps(out.cypher); bar.setLine({ ...out.cypher.at(-1), key: 'investigator' }); }
            link([...out.highlight.nodes, ...out.highlight.edges]);
            announce(`Step ${stepNo}: ${describeCall(c.name, c.input, { liveHost: live.cfg().host })}. ${out.summary}.`);
            results.push({ type: 'tool_result', tool_use_id: c.id, content: out.text });
          } catch (err) {
            if (signal.aborted) throw new RelayError('stopped');
            const msg = err instanceof ToolError ? err.message : `The step failed: ${String(err?.message ?? err).slice(0, 300)}`;
            s.fail(msg);
            announce(`Step ${stepNo} was not run: ${msg}`);
            results.push({ type: 'tool_result', tool_use_id: c.id, is_error: true, content: msg });
          }
        }
        messages.push({ role: 'user', content: results }); // every result of this turn in one message
      }
    } catch (err) {
      const kind = signal.aborted ? 'stopped' : err instanceof RelayError ? err.kind : 'upstream';
      if (inv.stopReason === 'search') return; // a new search replaced this panel
      end(inv, kind);
    }
  }

  function end(inv, kind) {
    inv.state = kind === 'stopped' ? 'stopped' : 'error';
    if (kind === 'unavailable') { available = false; }
    if (kind === 'unavailable' || (kind === 'rate_limited' && !inv.stepsEl?.children.length)) {
      inv.error = kind;
      inv.state = 'idle';
      renderIdle(inv);
      inv.el.dataset.state = kind === 'unavailable' ? 'unavailable' : 'error';
      announce(STOPS[kind]);
      return;
    }
    inv.el.dataset.state = inv.state;
    inv.el.dataset.end = kind;
    inv.stopBtn?.remove();
    setStatus(inv, '');
    fill(inv.endEl, h('p.inv-alert', { role: 'alert', dataset: { kind } }, STOPS[kind] ?? STOPS.upstream), usageLine(inv), again(inv));
    announce(STOPS[kind] ?? STOPS.upstream);
  }

  function usageLine(inv) {
    const u = inv.usage;
    if (!inv.turns) return null;
    return h('p.inv-usage', null, `${F.plural(inv.turns, 'request')} to Claude: ${F.count(u.input + u.cacheRead + u.cacheWrite)} input tokens (${F.count(u.cacheRead)} read from the prompt cache), ${F.count(u.output)} output tokens.`);
  }

  function again(inv) {
    return h('p.inv-again', null,
      h('button.btn.btn-small', { type: 'button', dataset: { action: 'ask-again' }, onclick: () => { inv.state = 'idle'; inv.started = false; renderIdle(inv); inv.el.querySelector('#inv-q')?.focus(); } }, 'Ask another question'),
      inv.added ? h('button.btn.btn-small.btn-quiet', { type: 'button', dataset: { action: 'retrace' }, onclick: () => onRetrace(inv.answer.hash) }, 'Trace again with what was added') : null);
  }

  async function finish(inv, input, stepNo) {
    const s = addStep(inv, { tool: 'submit_findings', text: `${stepNo}. ${describeCall('submit_findings', input)}` });
    setStatus(inv, 'Checking the findings against the graph.');
    const checked = await checkFindings(input.findings, db);
    const cypher = checked.results.flatMap((r) => r.cypher);
    s.done({ rows: input.findings.length, ms: cypher.reduce((t, x) => t + (x.engineMs ?? 0), 0), summary: `${checked.confirmed} confirmed, ${checked.notConfirmed} not confirmed, ${checked.unchecked} not checked` });
    if (cypher.length) { addSteps(cypher); bar.setLine({ ...cypher.at(-1), key: 'investigator' }); }
    link([]);
    inv.state = 'done';
    inv.el.dataset.state = 'done';
    inv.stopBtn?.remove();
    setStatus(inv, '');
    const checkable = checked.confirmed + checked.notConfirmed;
    const item = (r, i) => {
      const ids = [...r.evidence.nodes, ...r.evidence.edges];
      const label = { confirmed: 'Confirmed', not_confirmed: 'Not confirmed', unchecked: 'Interpretation, not checked' }[r.status];
      return h('li.inv-finding', { dataset: { status: r.status, claim: r.finding.claim?.type ?? 'interpretation' } },
        h('button.inv-finding-btn', {
          type: 'button', 'aria-describedby': `inv-f${i}-checks`,
          onclick: () => { link(ids); if (r.cypher.length) bar.setLine({ ...r.cypher.at(-1), key: 'investigator' }); announce(`${label}. ${r.finding.sentence}`); },
          onmouseenter: () => link(ids), onfocus: () => link(ids),
        },
        h('span.inv-badge', null, label),
        r.status === 'not_confirmed' ? h('span.inv-claimed', null, h('span.muted', null, 'Claude claimed, but the graph does not show: '), withAddresses(r.finding.sentence)) : h('span', null, withAddresses(r.finding.sentence))),
        h('ul.inv-checks', { id: `inv-f${i}-checks` }, r.checks.map((c) => h('li', { dataset: { ok: String(c.ok) } }, withAddresses(c.text)))));
    };
    const facts = checked.results.map((r, i) => [r, i]).filter(([r]) => r.status !== 'unchecked');
    const opinions = checked.results.map((r, i) => [r, i]).filter(([r]) => r.status === 'unchecked');
    fill(inv.endEl,
      h('h3.inv-head', { tabindex: '-1' }, 'Findings'),
      checked.notConfirmed
        ? h('p.inv-alert', { role: 'alert', dataset: { kind: 'not-confirmed' } }, `${checked.notConfirmed} of ${F.plural(checkable, 'checkable finding')} could not be confirmed against the graph. ${checked.notConfirmed === 1 ? 'It is' : 'They are'} marked below and ${checked.notConfirmed === 1 ? 'is' : 'are'} not shown as fact.`)
        : checkable ? h('p.inv-ok', null, `All ${F.plural(checkable, 'checkable finding')} were confirmed against the graph.`) : null,
      facts.length ? h('ol.inv-findings', { dataset: { kind: 'checked' } }, facts.map(([r, i]) => item(r, i))) : h('p.insp-lead', null, 'Claude made no claim that the page could check.'),
      opinions.length ? [h('h3.inv-sub', null, 'Interpretation, not checked'), h('ul.inv-findings', { dataset: { kind: 'interpretation' } }, opinions.map(([r, i]) => item(r, i)))] : null,
      facts.length && input.summary ? [h('h3.inv-sub', null, 'Claude\'s summary'), h('p.inv-summary-note', null, SUMMARY_NOTE), h('p.inv-summary', null, withAddresses(input.summary))] : null,
      h('p.inv-method', null, `How the page checks: a route must have a flow the right way on every leg, no hub between its ends, a sanctioned address at the far end, the claimed hop count and the claimed date fit. A flow must exist in that asset with the same first and last dates, an amount within ${AMOUNT_TOLERANCE.relative * 100}% or ${AMOUNT_TOLERANCE.absolute} units, and the stated transaction hash among the up to three stored. An absence is checked by running the page's own route search again. Select a finding to highlight its evidence.`),
      usageLine(inv), again(inv));
    inv.endEl.querySelector('.inv-head')?.focus();
    announce(`Findings: ${checked.confirmed} confirmed, ${checked.notConfirmed} not confirmed, ${checked.unchecked} not checked.`);
  }

  return { setAnswer, cancel, probe: () => probing, get state() { return cur?.state ?? 'idle'; } };
}

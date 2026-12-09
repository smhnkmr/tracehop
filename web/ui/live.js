// Live lookup on the page: the opt-in button and what it says it will send,
// the progress while fetching, what to say when it stops, and the marks on
// everything a lookup added. The fetching is src/live-lookup.js, the crawler's
// rules are src/live-logic.js, and the write is db.liveMerge (Cypher, in the worker).
//
// Nothing here makes a request. A request happens only from a click on a
// button made here, and only to the configured API base:
//   default            https://eth.blockscout.com
//   ?liveApi=<url>     tests only: honoured for this page's own host or a
//                      loopback address, so a shared link cannot send the
//                      visitor's lookups anywhere else.

import { h } from './dom.js';
import * as F from './format.js';
import { answered } from './cypher.js';
import { DEFAULT_API_BASE, maxRequestsPerAddress } from '../src/live-lookup.js';

export function liveConfig(loc = location) {
  const raw = new URLSearchParams(loc.search).get('liveApi');
  if (raw) {
    try {
      const u = new URL(raw, loc.href);
      const local = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || u.host === loc.host;
      if (local && /^https?:$/.test(u.protocol) && !u.search && !u.hash) {
        return { base: (u.origin + u.pathname).replace(/\/+$/, ''), host: u.host, override: true };
      }
    } catch { /* not a URL: the default is used */ }
  }
  return { base: DEFAULT_API_BASE, host: new URL(DEFAULT_API_BASE).host, override: false };
}

const seconds = (requests) => Math.max(1, Math.round(requests / 2));
const short = F.shortHash;
const took = (ms) => `${(ms / 1000).toFixed(1)} s`;
const were = (n) => (n === 1 ? 'was' : 'were');

/** "Read by live lookup at 14:32" and so on, for an address. Null when it was not touched. */
export function liveText(a) {
  if (!a?.live) return null;
  const t = F.clock(a.liveAt);
  if (a.liveLookedUp) return a.expanded ? `Read by live lookup at ${t}` : `Checked by live lookup at ${t}`;
  return `Added by live lookup at ${t}`;
}

/** The tag that marks an address a live lookup added or read. */
export function liveTag(a) {
  const text = liveText(a);
  if (!text) return null;
  return h('span.tag.tag-live', {
    dataset: { live: a.liveLookedUp ? 'read' : 'added' },
    title: `Fetched from Blockscout during this session (${F.dateTime(a.liveAt)}). It is gone when you reload the page.`,
  }, text);
}

/** The mark on a flow a live lookup added or updated. */
export function flowLiveMark(f) {
  if (!f?.live) return null;
  return h('span.flow-live', { dataset: { live: f.liveReplaced ? 'updated' : 'added' }, title: `Fetched from Blockscout during this session (${F.dateTime(f.liveAt)})` },
    `${f.liveReplaced ? 'updated' : 'added'} by live lookup at ${F.clock(f.liveAt)}`);
}

// ------------------------------------------------------------------ the offer

/**
 * The button, and the line beside it saying what pressing it sends.
 * @param {{hash: string, address: object|null, cfg, R, busy: boolean, onStart: (hash) => void}} o
 */
export function renderOffer({ hash, address, cfg, R, busy, onStart }) {
  if (!R?.ok) {
    return h('div.live-offer', { dataset: { liveOffer: hash, available: 'false' } },
      h('p', null, 'Live lookup is not available with this snapshot: it does not record every threshold the crawl used, so live data could not be read the same way.'));
  }
  const id = `live-why-${hash.slice(2, 12)}`;
  const n = maxRequestsPerAddress(R);
  let lead;
  if (!address) {
    lead = [h('strong', null, 'You can read this address\'s own transfers live. '),
      'Tracehop fetches its largest ETH and stablecoin transfers from the Blockscout explorer, applies the same thresholds as the snapshot, adds them to the graph in this browser, and searches again. If one of its counterparties is in the snapshot, a route may appear.'];
  } else if (address.hub) {
    lead = [h('strong', null, 'The crawler never reads the transfers of a hub, so this address\'s own counterparties are not in the snapshot. '),
      'You can read its largest transfers live from the Blockscout explorer, with the same thresholds as the snapshot. Routes will still never pass through it.'];
  } else {
    lead = [h('strong', null, 'The crawler did not read this address\'s own transfers. '),
      'It is in the snapshot only because addresses the crawler did read traded with it, so some of its counterparties are missing. You can read them live from the Blockscout explorer, with the same thresholds as the snapshot, and search again.'];
  }
  return h('div.live-offer', { dataset: { liveOffer: hash } },
    h('p.live-offer-lead', null, ...lead),
    h('div.live-offer-row', null,
      h('button.btn.btn-live', { type: 'button', 'aria-describedby': id, dataset: { action: 'live-lookup', hash }, disabled: busy || null, onclick: () => onStart(hash) },
        'Look up this address on Blockscout'),
      h('p.live-privacy', { id },
        'This sends this one address to ', h('strong', null, cfg.host), ' and nothing else. ',
        `At most ${n} requests, no more than two a second; Blockscout can take a few seconds to answer each. What it adds stays in this browser until you reload the page.`)));
}

/** The offer to go one step further, with the candidates and the number of requests. */
export function renderFurther({ hash, candidates, cfg, R, busy, onStart, cypher }) {
  const per = maxRequestsPerAddress(R);
  const max = candidates.length * per;
  const id = `live-further-${hash.slice(2, 12)}`;
  const list = h('ul.live-candidates', null, candidates.map((c) => h('li', { dataset: { hash: c.hash } },
    h('span.mono', null, short(c.hash)), c.label ? h('span.data-label', null, ` ${c.label}`) : null, h('span.muted', null, ` ≈ ${F.usd(c.usd)} with this address`))));
  let how = null;
  if (cypher) {
    how = answered({ steps: [{ ...cypher, title: 'Counterparties not yet read, largest first' }], intro: 'Relate picked these addresses with this statement, against the graph in this page.' });
    how.classList.add('answered-quiet');
    how.querySelector('.answered-title').textContent = 'How these were picked';
  }
  return h('div.live-offer.live-further', { dataset: { liveFurther: hash, requests: max } },
    h('p.live-offer-lead', null, h('strong', null, 'Go one step further? '),
      `Nothing on the list is reachable yet. Tracehop can also read the transfers of this address's ${candidates.length === 1 ? 'largest counterparty' : `${F.word(candidates.length)} largest counterparties`} that are not hubs and have not been read, the way the crawler's second round does:`),
    list,
    h('div.live-offer-row', null,
      h('button.btn.btn-live', { type: 'button', 'aria-describedby': id, dataset: { action: 'live-further', hash }, disabled: busy || null, onclick: () => onStart(hash, candidates) },
        `Go one step further: up to ${max} requests`),
      h('p.live-privacy', { id },
        `This sends ${candidates.length === 1 ? 'that address' : `these ${F.word(candidates.length)} addresses`} to `, h('strong', null, cfg.host), ' and nothing else. ',
        `At most ${max} requests (${per} per address), no more than two a second, so at least ${seconds(max)} seconds if all are needed; fewer if some turn out to be hubs, which are not read.`)),
    how);
}

// ------------------------------------------------------------------ progress

/**
 * The panel shown while a round runs.
 * @returns {{el: HTMLElement, step(s), request(n), wait(ms), address(i), addressDone(i, read)}}
 */
export function renderProgress({ hash, mode, candidates = [], cfg, R, onStop }) {
  const task = (key, name) => h('li', { dataset: { step: key, status: 'waiting' } },
    h('span.load-dot', { 'aria-hidden': 'true' }), h('span.load-name', null, name), h('span.load-detail'));
  const tasks = mode === 'further'
    ? [...candidates.map((c, i) => task(`a${i}`, short(c.hash))), task('write', 'Add to the graph in Relate')]
    : [task('profile', 'Profile and activity counts'), task('eth', 'ETH transfers, largest first'),
      task('tokens', `Stablecoin transfers (${R.tokens.map((t) => t.symbol).join(', ')}), newest first`), task('write', 'Add to the graph in Relate')];
  const list = h('ol.load-steps.live-steps', null, tasks);
  const count = h('span.live-count-n', null, '0 requests so far');
  const waiting = h('span.live-wait');
  const stop = h('button.btn', { type: 'button', dataset: { action: 'live-stop' }, onclick: () => { stop.disabled = true; onStop(); } }, 'Stop the lookup');
  const el = h('section.insp-view.live-progress', { dataset: { view: 'live-running', hash, mode } },
    h('header.insp-head', null,
      h('h2', { tabindex: '-1' }, mode === 'further' ? `Going one step further from ${short(hash)}` : `Looking up ${short(hash)} on Blockscout`),
      h('p', null, `Reading from ${cfg.host}, one request at a time and no more than two a second. Nothing is added to the graph until every step has finished, so stopping part-way changes nothing.`)),
    list,
    h('p.live-count', { 'aria-live': 'polite' }, count, waiting),
    h('p', null, stop));
  const set = (key, status, detail) => {
    const li = list.querySelector(`[data-step="${key}"]`);
    if (!li) return;
    li.dataset.status = status;
    if (detail !== undefined) li.querySelector('.load-detail').textContent = detail;
  };
  let current = 0, ethPages = 0, tokenPages = 0;
  const phaseText = (s) => (s.phase === 'profile' ? 'profile' : s.phase === 'counters' ? 'activity counts'
    : s.phase === 'eth' ? `ETH page ${s.page} of up to ${s.cap}` : s.phase === 'token' ? `${s.symbol} page ${s.page} of up to ${s.cap}` : '');
  return {
    el,
    step(s) {
      if (s.phase === 'write') {
        for (const li of list.children) if (li.dataset.status !== 'done' && li.dataset.step !== 'write') { li.dataset.status = 'done'; }
        set('write', 'active', '');
        stop.disabled = true;
        return;
      }
      if (mode === 'further') { if (s.phase !== 'done') set(`a${current}`, 'active', phaseText(s)); return; }
      const pages = (n) => F.plural(n, 'page');
      if (s.phase === 'profile' || s.phase === 'counters') set('profile', 'active', phaseText(s));
      else if (s.phase === 'eth') { ethPages = s.page; set('profile', 'done', '2 requests'); set('eth', 'active', phaseText(s)); }
      else if (s.phase === 'token') { tokenPages += 1; set('eth', 'done', `${pages(ethPages)} read`); set('tokens', 'active', phaseText(s)); }
      else if (s.phase === 'done') {
        set('profile', 'done', '2 requests');
        set('eth', 'done', ethPages ? `${pages(ethPages)} read` : 'not read: a hub');
        const tl = list.querySelector('[data-step="tokens"]');
        if (tl.dataset.status === 'waiting') set('tokens', 'done', ethPages ? 'none: the profile lists no token transfers' : 'not read');
        else set('tokens', 'done', `${pages(tokenPages)} read`);
      }
    },
    address(i) { current = i; set(`a${i}`, 'active', 'starting'); },
    addressDone(i, read) { set(`a${i}`, 'done', read.expanded ? `read: ${F.plural(read.result.top.length, 'counterparty', 'counterparties')} kept` : `a hub (${F.hubReasonText(read.hubReason)}): not read`); },
    request(n) { count.textContent = `${F.plural(n, 'request')} so far`; waiting.textContent = ''; },
    wait(ms) { waiting.textContent = `, then waiting ${(ms / 1000).toFixed(1)} s, as Blockscout's rate-limit headers ask`; },
  };
}

// ------------------------------------------------------------------ endings

/** A round that stopped: in plain words, and that nothing was added. */
export function renderLiveError(err, { hash, requests, cfg, mode, onRetry, busy }) {
  const n = F.plural(requests ?? err?.requests ?? 0, 'request');
  const host = cfg.host;
  let title, body;
  const later = err?.resetMs ? ` Blockscout says its limit resets in about ${Math.max(1, Math.ceil(err.resetMs / 60000))} ${Math.ceil(err.resetMs / 60000) === 1 ? 'minute' : 'minutes'}.` : '';
  switch (err?.kind) {
    case 'rate-limited':
      title = 'Live lookup stopped: Blockscout asked for fewer requests';
      body = `After ${n}, ${host} answered “too many requests” (HTTP 429), so the lookup stopped there instead of trying again.${later} You can try again later.`;
      break;
    case 'rate-limit-wait':
      title = 'Live lookup stopped: Blockscout asked this page to wait';
      body = `After ${n}, the rate-limit headers from ${host} asked for a pause longer than this page waits.${later} You can try again later.`;
      break;
    case 'network':
      title = `Live lookup stopped: ${host} could not be reached`;
      body = `After ${n}, a request failed: the connection dropped, the site did not answer, or it refused the request${err.lowBudget ? ' (its rate limit was nearly used up)' : ''}. Check your connection and try again later.`;
      break;
    case 'http':
      title = 'Live lookup stopped: Blockscout returned an error';
      body = `After ${n}, ${host} answered with an error (HTTP ${err.status}). You can try again later.`;
      break;
    case 'bad-response':
      title = 'Live lookup stopped: an answer was not what Tracehop expected';
      body = `After ${n}, ${host} sent an answer in a form this page does not read. You can try again later.`;
      break;
    case 'aborted':
      title = 'Live lookup stopped';
      body = `You stopped it after ${n}.`;
      break;
    default:
      title = 'Live lookup stopped: the data could not be added';
      body = `Everything was fetched (${n}), but Relate could not add it to the graph: ${err?.message ?? err}.`;
  }
  return h('section.insp-view.live-ended', { dataset: { view: 'live-error', kind: err?.kind ?? 'merge', hash } },
    h('header.insp-head', null,
      h('h2', { tabindex: '-1' }, title),
      h('p.insp-lead', null, body),
      h('p', null, h('strong', null, 'Nothing was added to the graph. '),
        'A lookup is added only when every request has succeeded, so the graph is exactly as it was before.')),
    h('div.live-offer-row', null,
      h('button.btn.btn-live', { type: 'button', 'aria-describedby': `live-retry-${hash.slice(2, 12)}`, dataset: { action: mode === 'further' ? 'live-further' : 'live-lookup', hash }, disabled: busy || null, onclick: onRetry },
        mode === 'further' ? 'Try one step further again' : 'Try the lookup again'),
      h('p.live-privacy', { id: `live-retry-${hash.slice(2, 12)}` }, 'This sends the same ', mode === 'further' ? 'addresses' : 'address', ' to ', h('strong', null, host), ' again, and nothing else.')));
}

/** A round that finished with nothing to add for an address not in the graph. */
export function renderNothing(read, { hash, requests, cfg, R, addressLink }) {
  const unknown = read.profile === null && read.counters === null;
  const tx = Number(read.counters?.transactions_count ?? 0), tt = Number(read.counters?.token_transfers_count ?? 0);
  return h('section.insp-view.live-ended', { dataset: { view: 'live-empty', hash } },
    h('header.insp-head', null,
      h('h2', { tabindex: '-1' }, unknown ? 'Blockscout has no record of this address' : 'Nothing to add'),
      h('p.insp-lead', null, addressLink(hash), unknown
        ? ` is not known to ${cfg.host}: it answered “not found”, which usually means the address has never sent or received a transaction.`
        : ` has ${F.plural(tx, 'transaction')} and ${F.plural(tt, 'token transfer')} on ${cfg.host}, but none of its ETH or stablecoin transfers meets the snapshot's thresholds (${R.minEth} ETH, ${F.count(R.minStable)} of a stablecoin), so there was nothing to add.`),
      h('p', null, `The graph is unchanged. ${F.plural(requests, 'request')} ${requests === 1 ? 'was' : 'were'} made.`)));
}

/**
 * The notice on a result for an address a live lookup touched.
 * @param {object} a the address (with live fields)
 * @param {object|undefined} info this page's record of the lookup: {requests, ms, merged, further}
 */
export function liveNotice(a, info, { cfg, R }) {
  if (!a?.live) return null;
  const t = F.clock(a.liveAt);
  const parts = [];
  if (a.liveLookedUp && a.expanded) {
    parts.push(h('strong', null, `Read by live lookup at ${t}. `));
    const m = info?.merged;
    parts.push(`Tracehop read this address's own transfers from ${cfg.host}${info ? ` (${F.plural(info.requests, 'request')} in ${took(info.ms)})` : ''}, under the snapshot's thresholds, and kept its ${F.count(R?.topCounterparties ?? 15)} largest counterparties`);
    parts.push(m ? `: that added ${F.plural(m.nodesCreated, 'address', 'addresses')} and ${F.plural(m.flowsCreated, 'flow')} to the graph${m.flowsReplaced ? `, and updated ${F.plural(m.flowsReplaced, 'flow')} it saw more transfers of` : ''}${m.flowsKept ? `; ${F.plural(m.flowsKept, 'flow')} ${were(m.flowsKept)} already in the snapshot and ${m.flowsKept === 1 ? 'was' : 'were'} kept as ${m.flowsKept === 1 ? 'it was' : 'they were'}` : ''}.` : '.');
    if (a.hub) parts.push(` It is a hub (${F.hubReasonText(a.hubReason)}), which the crawler does not read; it was read because you asked for it. Routes still never pass through it.`);
    if (a.truncated) parts.push(` It has more transfers than a lookup reads (${R?.ethPages ?? 4} pages of ETH, ${R?.tokenPages ?? 2} per stablecoin), so smaller or older ones may be missing.`);
  } else if (a.liveLookedUp) {
    parts.push(h('strong', null, `Checked by live lookup at ${t}. `), `Its profile and activity counts make it a hub (${F.hubReasonText(a.hubReason)}), so, as in the crawl, its transfers were not read.`);
  } else {
    parts.push(h('strong', null, `Added by live lookup at ${t}. `), 'An address you looked up traded with it. Its own transfers were not read.');
  }
  parts.push(' Live additions last until you reload the page.');
  const f = info?.further;
  const further = f ? h('p.notice.notice-live', { dataset: { notice: 'live-further' } },
    h('strong', null, `Went one step further at ${F.clock(f.at)}. `),
    `Looked up ${F.word(f.candidates)} of this address's largest counterparties that were not hubs: ${F.word(f.expanded)} ${were(f.expanded)} read`,
    f.hubs ? `, and ${F.word(f.hubs)} turned out to be ${f.hubs === 1 ? 'a hub, so it was' : 'hubs, so they were'} not read, as in the crawl` : '',
    `. ${F.plural(f.requests, 'request')} in ${took(f.ms)}, adding ${F.plural(f.merged.nodesCreated, 'address', 'addresses')} and ${F.plural(f.merged.flowsCreated, 'flow')}.`) : null;
  const steps = [...(info?.merged?.cypher ?? []), ...(f?.merged?.cypher ?? [])];
  const how = steps.length ? answered({
    steps: steps.map((s, i) => ({ ...s, title: ['Add or update the address that was read, and set its role label', 'Add its counterparties that were not in the graph', 'Add its flows, never twice', 'Check every role label, before committing'][i % 4] })),
    intro: 'Relate ran these statements in one transaction in this page to add what Blockscout returned. If any of them had failed, none of it would have been added.',
  }) : null;
  if (how) { how.classList.add('answered-quiet'); how.querySelector('.answered-title').textContent = 'How the live data was added'; }
  return [h('p.notice.notice-live', { dataset: { notice: 'live' } }, ...parts), further, how];
}

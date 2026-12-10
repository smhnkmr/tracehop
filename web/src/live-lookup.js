// live-lookup.js: reads one address's own transfers from the Blockscout v2 API,
// the way crawler/crawl.py does (same endpoints, same order, same page caps and
// stopping rule), one request at a time, about two a second.
//
//   const client = new BlockscoutClient({ base: 'https://eth.blockscout.com', signal });
//   const read = await readAddress(client, hash, rules, { expandHubs: true, onStep });
//   const payload = buildMergePayload([read], { at });      // live-logic.js
//   await db.liveMerge(payload);                             // Cypher, in the worker
//
// Nothing here writes anywhere: a round is fetched completely before anything is
// added to the graph, so a failure part-way leaves the graph as it was.
// No dependencies on the DOM: test/live-logic-test.mjs runs it under Node with
// a fake fetch, and replays the crawler's cached responses through it.

import * as L from './live-logic.js';

export const DEFAULT_API_BASE = 'https://eth.blockscout.com';

export class LiveError extends Error {
  /**
   * @param {'rate-limited'|'rate-limit-wait'|'network'|'http'|'bad-response'|'aborted'} kind
   */
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'LiveError';
    this.kind = kind;
    Object.assign(this, extra);
  }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(new LiveError('aborted', 'stopped')); return; }
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(t); reject(new LiveError('aborted', 'stopped')); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

let latestStarts = [];
/** Read-only, for the tests: the start times (ms, monotonic) of the latest client's requests. */
export const lastRequestStarts = () => [...latestStarts];

/**
 * One request at a time, at least `intervalMs` apart (500 ms: two a second).
 * Obeys the x-ratelimit-* headers like the crawler: when the remaining budget
 * is at or under `lowRemaining`, waits for the reset (up to `maxWaitMs`, else
 * stops). Stops at once on 429, a network failure, any other HTTP error or an
 * unexpected body: there are no retries, so a lookup never hammers the API.
 */
export class BlockscoutClient {
  constructor({
    base = DEFAULT_API_BASE, intervalMs = 500, lowRemaining = 5, maxWaitMs = 30000, signal = null,
    fetchImpl = (...a) => globalThis.fetch(...a), now = () => performance.now(), wait = sleep,
    onRequest = () => {}, onWait = () => {},
  } = {}) {
    Object.assign(this, { base: base.replace(/\/+$/, ''), intervalMs, lowRemaining, maxWaitMs, signal, fetchImpl, now, wait, onRequest, onWait });
    this.requests = 0;
    this.last = -Infinity;
    this.limit = null;
    this.remaining = null;
    this.resetMs = null;
    this.log = []; // {url, status, ms}
    this.starts = []; // now() at each request start
    latestStarts = this.starts;
  }

  noteHeaders(headers) {
    const num = (k) => { const v = headers?.get?.(k); return v && /^\d+$/.test(v) ? Number(v) : null; };
    this.limit = num('x-ratelimit-limit');
    this.remaining = num('x-ratelimit-remaining');
    this.resetMs = num('x-ratelimit-reset');
  }

  /**
   * GET a URL under the API base. Returns the parsed body, or null for a 404
   * when `accept404` (an address Blockscout has never seen).
   */
  async get(url, { accept404 = false, list = false } = {}) {
    if (!url.startsWith(this.base + '/')) throw new Error(`refusing to fetch outside the API base: ${url}`);
    // Measured on the monotonic clock and checked again after each timer: a
    // timer can fire a little early, and the gap is between request starts.
    for (let gap; (gap = this.intervalMs - (this.now() - this.last)) > 0;) await this.wait(gap, this.signal);
    if (this.remaining !== null && this.remaining <= this.lowRemaining) {
      const ms = (this.resetMs ?? 3000) + 300;
      if (ms > this.maxWaitMs) throw new LiveError('rate-limit-wait', `the rate limit asks for a wait of ${Math.round(ms / 1000)} s`, { resetMs: this.resetMs, requests: this.requests });
      this.onWait(ms);
      await this.wait(ms, this.signal);
      this.remaining = null;
    }
    if (this.signal?.aborted) throw new LiveError('aborted', 'stopped', { requests: this.requests });
    this.last = this.now();
    this.starts.push(this.last);
    this.requests++;
    this.onRequest({ url, n: this.requests });
    const t0 = this.now();
    let res;
    try {
      res = await this.fetchImpl(url, { method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit', referrerPolicy: 'no-referrer', signal: this.signal ?? undefined });
    } catch (err) {
      if (this.signal?.aborted) throw new LiveError('aborted', 'stopped', { requests: this.requests });
      this.log.push({ url, status: 'network', ms: this.now() - t0 });
      throw new LiveError('network', `request failed: ${err?.message ?? err}`, { requests: this.requests, url, lowBudget: this.remaining !== null && this.remaining <= this.lowRemaining * 2 });
    }
    this.noteHeaders(res.headers);
    this.log.push({ url, status: res.status, ms: this.now() - t0 });
    if (res.status === 429) throw new LiveError('rate-limited', 'HTTP 429 Too Many Requests', { status: 429, resetMs: this.resetMs, requests: this.requests, url });
    if (res.status === 404 && accept404) return null;
    if (!res.ok) throw new LiveError('http', `HTTP ${res.status}`, { status: res.status, requests: this.requests, url });
    let body;
    try { body = await res.json(); } catch {
      if (this.signal?.aborted) throw new LiveError('aborted', 'stopped', { requests: this.requests });
      throw new LiveError('bad-response', 'the answer was not JSON', { requests: this.requests, url });
    }
    if (list && !(body && Array.isArray(body.items))) throw new LiveError('bad-response', 'the answer had no list of items', { requests: this.requests, url });
    return body;
  }
}

/** The most requests reading one address can take: profile, counters, ETH pages, token pages. */
export const maxRequestsPerAddress = (R) => 2 + R.ethPages + R.tokens.length * R.tokenPages;

const EMPTY_PAGE = { items: [], next_page_params: null };

/**
 * Reads one address as crawl.py's work() + expand() do.
 * @param {BlockscoutClient} client
 * @param {string} hash lower-case address
 * @param {object} R live-logic.rulesFromMeta(meta)
 * @param {object} o
 * @param {boolean} [o.expandHubs] read the transfers even when the profile and
 *   counters make it a hub (true for the address the visitor asked for; false
 *   for "one step further", which skips hubs as the crawler does)
 * @param {number} [o.ethPages] page caps (default: the snapshot's "other address" caps)
 * @param {number} [o.tokenPages]
 * @param {(t: {symbol, address}) => string} [o.tokenFilter] the token= value (the crawler sent checksummed addresses; Blockscout accepts lower case)
 * @param {(s: object) => void} [o.onStep] progress: {phase: 'profile'|'counters'|'eth'|'token'|'done', page, cap, symbol}
 * @returns {Promise<{hash, profile, counters, hubReason, expanded, result, pages}>}
 */
export async function readAddress(client, hash, R, { expandHubs = false, ethPages = R.ethPages, tokenPages = R.tokenPages, tokenFilter = (t) => t.address, onStep = () => {} } = {}) {
  const api = `${client.base}/api/v2/addresses/${hash}`;
  onStep({ phase: 'profile' });
  const profile = await client.get(api, { accept404: true });
  onStep({ phase: 'counters' });
  const counters = await client.get(`${api}/counters`, { accept404: true });
  const hubReason = L.hubDecision(profile, counters, R.hubTransferThreshold);
  const read = { hash, profile, counters, hubReason, expanded: false, result: null, pages: { eth: 0, tokens: {} } };
  if (hubReason && !expandHubs) { onStep({ phase: 'done' }); return read; }

  // ETH, largest first; stop at the first page that reaches the dust threshold, or at the cap.
  const ethBase = `${api}/transactions?sort=value&order=desc`;
  let url = ethBase, ethTruncated = false;
  const ethItems = [];
  for (let page = 1; page <= ethPages; page++) {
    onStep({ phase: 'eth', page, cap: ethPages });
    const body = (await client.get(url, { accept404: true, list: true })) ?? EMPTY_PAGE;
    ethItems.push(...body.items);
    read.pages.eth = page;
    if (L.pageHasDust(body.items, R)) break;
    url = L.nextUrl(ethBase, body);
    if (url === null) break;
    if (page === ethPages) ethTruncated = true;
  }

  // Each whitelisted stablecoin, newest first, up to the cap. Only when the
  // profile says the address has token transfers (and a profile exists), as crawl.py.
  const tokens = [];
  if (L.pyBool(profile) && L.pyBool(profile.has_token_transfers)) {
    for (const t of R.tokens) {
      const base = `${api}/token-transfers?type=ERC-20&token=${tokenFilter(t)}`;
      let turl = base, truncated = false;
      const items = [];
      for (let page = 1; page <= tokenPages; page++) {
        onStep({ phase: 'token', symbol: t.symbol, page, cap: tokenPages });
        const body = (await client.get(turl, { accept404: true, list: true })) ?? EMPTY_PAGE;
        items.push(...body.items);
        read.pages.tokens[t.symbol] = page;
        turl = L.nextUrl(base, body);
        if (turl === null) break;
        if (page === tokenPages) truncated = true;
      }
      tokens.push({ symbol: t.symbol, items, truncated });
    }
  }
  read.expanded = true;
  read.result = L.expandFromPages(hash, { ethItems, ethTruncated, tokens }, R);
  read.rows = { eth: ethItems.length, tokens: tokens.reduce((s, t) => s + t.items.length, 0) };
  onStep({ phase: 'done' });
  return read;
}

/** ISO 8601 UTC at whole seconds, the snapshot's time format. */
export const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

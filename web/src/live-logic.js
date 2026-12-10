// live-logic.js: the crawler's rules (crawler/crawl_logic.py and the expand()
// step of crawler/crawl.py), ported to plain JavaScript for live lookup.
//
// Pure functions: no network, DOM or engine, so the browser and the Node tests
// run exactly the same code. Every threshold comes from the loaded snapshot's
// meta.rules (rulesFromMeta); the only constants here are the two that
// crawl_logic.py hardcodes and the snapshot does not record: the exchange
// keywords used by the hub decision, and the 3 evidence hashes per flow.
//
// Parity with the Python is checked by test/live-logic-test.mjs:
//   - every test in crawler/test_crawl.py, with the same fixtures and expected values;
//   - test-data/live-parity-golden.json, outputs of crawl_logic.py itself on
//     hand-made and random inputs (made by tools/parity/make_golden.py), compared exactly;
//   - a replay of the crawler's own cached Blockscout responses (data/cache), when present.
//
// Number handling follows Python exactly: raw amounts are BigInt (wei exceed
// 2^53), `raw / 10**decimals` is the correctly rounded quotient (as Python's
// int true division is), and round(usd, 2) rounds half to even on exact ties.

export const MAX_TX_HASHES = 3;

export const EXCHANGE_KEYWORDS = [
  'deposit', 'exchange', 'cex', 'binance', 'coinbase', 'kraken', 'okx', 'okex',
  'bybit', 'huobi', 'htx', 'kucoin', 'bitfinex', 'gate-io', 'gate.io', 'crypto.com',
  'crypto-com', 'bitget', 'mexc', 'poloniex', 'bittrex', 'gemini', 'bitstamp',
  // added with crawl_logic.py; see the comment there
  'hot wallet', 'hot-wallet', 'cold wallet', 'cold-wallet', 'custody', 'payment',
  'market maker', 'market-maker', 'otc desk', 'otc-desk', 'relayer', 'mining',
  'shakepay', 'bitpanda', 'latoken', 'btcturk', 'exmo', 'nobitex', 'swapster',
  'changenow', 'changehero', 'tezro', 'kuna ', 'kuna-', 'kuna.io',
  'near intents', 'near-intents', 'pmm',
];

// Page caps for an address that is not on the sanctions list. Older snapshots
// do not record them; these are the values SNAPSHOT_FORMAT.md documents.
export const PAGE_DEFAULTS = { ethPagesOther: 4, tokenPagesOther: 2 };

// ------------------------------------------------------------ Python semantics

/** Python truthiness: None, False, 0, '', [] and {} are false. */
export function pyBool(v) {
  if (v === null || v === undefined || v === false || v === 0 || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}
/** Python `a or b`. */
export const pyOr = (a, b) => (pyBool(a) ? a : b);
/** crawl_logic._low: (s or "").strip().lower() */
export const low = (s) => String(pyOr(s, '')).trim().toLowerCase();

/** Python int() of a JSON value, as BigInt; null where Python would raise. */
export function pyInt(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1n : 0n;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? BigInt(Math.trunc(v)) : null;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!/^[+-]?\d+(?:_\d+)*$/.test(s)) return null;
  return BigInt(s.replace(/_/g, ''));
}

/** A decimal amount (number or string, as in meta.rules) in integer units of 10^-decimals, exactly. */
export function decimalToUnits(value, decimals) {
  const m = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?\s*$/i.exec(String(value));
  if (!m || (m[2] === '' && !m[3])) throw new Error(`not a decimal number: ${value}`);
  const digits = (m[2] || '') + (m[3] || '');
  const exp = Number(m[4] || 0) - (m[3] || '').length + decimals;
  let n = BigInt(digits || '0');
  if (exp >= 0) n *= 10n ** BigInt(exp);
  else n /= 10n ** BigInt(-exp); // below one unit: truncated (never the case for the snapshot's rules)
  return m[1] === '-' ? -n : n;
}

/** total_raw / 10**decimals as Python computes it: the correctly rounded quotient. */
export function unitsToAmount(raw, decimals) {
  const neg = raw < 0n;
  let s = (neg ? -raw : raw).toString();
  if (decimals > 0) {
    s = s.padStart(decimals + 1, '0');
    s = `${s.slice(0, -decimals)}.${s.slice(-decimals)}`;
  }
  // The decimal string is the exact quotient; parsing it rounds once, to nearest even.
  return Number((neg ? '-' : '') + s);
}

/** Python round(x, 2) for a float: exact decimal rounding, half to even on exact ties. */
export function round2(x) {
  if (!Number.isFinite(x)) return x;
  const y = x * 8; // x*100 ends in exactly .5 only when x is an odd multiple of 1/8
  if (Number.isInteger(y) && Math.abs(y % 2) === 1) {
    const lo = Math.floor(x * 100); // exact: x*100 = 12.5 * y
    const n = lo % 2 === 0 ? lo : lo + 1;
    return n / 100;
  }
  if (Math.abs(x) >= 1e21) return x;
  return Number(x.toFixed(2));
}

/** crawl_logic.iso: unix seconds -> "2026-11-08T03:28:23Z" */
export function iso(ts) {
  return new Date(Number(ts) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** crawl_logic.parse_iso: '2024-12-02T09:40:59.000000Z' -> unix seconds (int(), so truncated). */
export function parseIso(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(String(s ?? '').trim());
  if (!m) return null;
  let secs = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0)) / 1000;
  const tz = m[8];
  if (tz && tz !== 'Z') {
    const t = /^([+-])(\d{2}):?(\d{2})$/.exec(tz);
    secs -= (t[1] === '-' ? -1 : 1) * (Number(t[2]) * 3600 + Number(t[3]) * 60);
  }
  const frac = m[7] ? Number(m[7].slice(0, 6).padEnd(6, '0')) : 0;
  if (secs < 0 && frac > 0) secs += 1; // int() truncates toward zero
  return secs;
}

// ------------------------------------------------------------ rules

/**
 * The thresholds live lookup applies, read from the loaded snapshot's meta.
 * @returns {{ok: boolean, missing: string[], defaulted: string[], ...}}
 */
export function rulesFromMeta(meta) {
  const r = meta?.rules ?? {};
  const missing = [];
  const defaulted = [];
  const num = (k) => { if (typeof r[k] !== 'number' || !Number.isFinite(r[k]) || r[k] < 0) missing.push(k); return r[k]; };
  const minEth = num('minEth');
  const minStable = num('minStable');
  const topCounterparties = num('topCounterparties');
  const hubTransferThreshold = num('hubTransferThreshold');
  const ethPriceUsd = meta?.ethPriceUsd;
  if (typeof ethPriceUsd !== 'number' || !(ethPriceUsd > 0)) missing.push('ethPriceUsd');
  const tokens = [];
  if (!r.tokens || typeof r.tokens !== 'object') missing.push('tokens');
  else {
    for (const [symbol, t] of Object.entries(r.tokens)) {
      const address = low(t?.address);
      if (!/^0x[0-9a-f]{40}$/.test(address) || !Number.isInteger(t?.decimals)) { missing.push(`tokens.${symbol}`); continue; }
      tokens.push({ symbol, address, decimals: t.decimals });
    }
  }
  const pages = (k) => {
    if (Number.isInteger(r[k]) && r[k] > 0) return r[k];
    defaulted.push(k);
    return PAGE_DEFAULTS[k];
  };
  const out = {
    ok: missing.length === 0, missing, defaulted,
    minEth, minStable, topCounterparties, hubTransferThreshold, ethPriceUsd, tokens,
    ethPages: pages('ethPagesOther'),
    tokenPages: pages('tokenPagesOther'),
  };
  if (out.ok) {
    out.minEthWei = decimalToUnits(minEth, 18);
    out.tokenByAddress = new Map(tokens.map((t) => [t.address, [t.symbol, t.decimals]]));
  }
  return out;
}

// ------------------------------------------------------------ crawl_logic.py

export function makeTransfer(from, to, asset, raw, decimals, ts, hash) {
  return { from, to, asset, raw, decimals, ts: Math.trunc(Number(ts)), hash };
}

/** Lowercase address of a v2 from/to object, or '' when absent (contract creation). */
export function party(obj) {
  if (!pyBool(obj)) return '';
  return low(obj.hash);
}

/** Profile-shaped object from a v2 from/to object. */
export function partyInfo(obj) {
  return { is_contract: pyBool(obj.is_contract), name: obj.name ?? null, ens_domain_name: obj.ens_domain_name ?? null, metadata: obj.metadata ?? null };
}

/** v2 transaction succeeded: anything but status 'ok' / result 'success' is dropped. */
export function txOk(item) {
  if (item.status !== null && item.status !== undefined && item.status !== 'ok') return false;
  if (item.result !== null && item.result !== undefined && item.result !== 'success') return false;
  return true;
}

/** v2 /transactions items -> transfers surviving the rules. */
export function cleanEthItems(items, R) {
  const out = [];
  for (const r of items) {
    if (!txOk(r)) continue;
    const frm = party(r.from), to = party(r.to);
    if (!to || !frm || frm === to) continue;
    const raw = pyInt('value' in r ? r.value : '0');
    if (raw === null) continue;
    if (raw < R.minEthWei) continue;
    const ts = parseIso(r.timestamp);
    if (ts === null) continue; // the crawler would stop on such a row; live lookup skips it
    out.push(makeTransfer(frm, to, 'ETH', raw, 18, ts, low(r.hash)));
  }
  return out;
}

/** v2 /token-transfers items -> transfers. Tokens are accepted by contract address only. */
export function cleanTokenItems(items, R) {
  const out = [];
  for (const r of items) {
    const tk = pyOr(r.token, {});
    const known = R.tokenByAddress.get(low(pyOr(tk.address_hash, tk.address)));
    if (!known) continue;
    const [asset, defaultDec] = known;
    let decimals = defaultDec;
    if (tk.decimals !== null && tk.decimals !== undefined) {
      const d = pyInt(tk.decimals);
      decimals = d === null ? defaultDec : Number(d);
    }
    const frm = party(r.from), to = party(r.to);
    if (!to || !frm || frm === to) continue;
    const total = pyOr(r.total, {});
    const raw = pyInt('value' in total ? total.value : '0');
    if (raw === null) continue;
    if (raw < decimalToUnits(R.minStable, decimals)) continue;
    const ts = parseIso(r.timestamp);
    if (ts === null) continue;
    out.push(makeTransfer(frm, to, asset, raw, decimals, ts, low(pyOr(r.transaction_hash, r.tx_hash))));
  }
  return out;
}

/** address -> profile-shaped info, from the from/to objects of v2 rows (a Map, in first-seen order). */
export function collectParties(items) {
  const out = new Map();
  for (const r of items) {
    for (const side of ['from', 'to']) {
      const o = r[side];
      if (pyBool(o) && pyBool(o.hash)) out.set(low(o.hash), partyInfo(o));
    }
  }
  return out;
}

/** One flow per (from, to, asset). Returns a Map id -> flow, in first-seen order. */
export function combineTransfers(transfers, ethPrice) {
  const groups = new Map();
  for (const t of transfers) {
    const k = `${t.from}|${t.to}|${t.asset}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  const flows = new Map();
  for (const ts of groups.values()) {
    const { from, to, asset, decimals } = ts[0];
    const totalRaw = ts.reduce((s, t) => s + t.raw, 0n);
    const amount = unitsToAmount(totalRaw, decimals);
    const usd = asset === 'ETH' ? amount * ethPrice : amount;
    const hashes = [];
    const sorted = [...ts].sort((a, b) => (a.raw > b.raw ? -1 : a.raw < b.raw ? 1 : a.ts - b.ts || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0)));
    for (const t of sorted) {
      if (!hashes.includes(t.hash)) hashes.push(t.hash);
      if (hashes.length === MAX_TX_HASHES) break;
    }
    const id = `${from}-${to}-${asset}`;
    flows.set(id, {
      id, from, to, asset, amount, usd: round2(usd), count: ts.length,
      firstAt: iso(Math.min(...ts.map((t) => t.ts))),
      lastAt: iso(Math.max(...ts.map((t) => t.ts))),
      txs: hashes,
    });
  }
  return flows;
}

/** The n counterparties of `address` with the largest total USD (both directions, all assets). */
export function rankCounterparties(address, flows, n) {
  const totals = new Map();
  for (const f of flows.values()) {
    let other;
    if (f.from === address) other = f.to;
    else if (f.to === address) other = f.from;
    else continue;
    if (other === address) continue;
    totals.set(other, (totals.get(other) ?? 0) + f.usd);
  }
  const ranked = [...totals].sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return ranked.slice(0, n).map(([a]) => a);
}

/** Flows between `address` and its top n counterparties: {kept: Map, top: string[]}. */
export function keepTopFlows(address, flows, n) {
  const top = rankCounterparties(address, flows, n);
  const topset = new Set(top);
  const kept = new Map();
  for (const [id, f] of flows) {
    const other = f.from === address ? f.to : f.to === address ? f.from : null;
    if (topset.has(other)) kept.set(id, f);
  }
  return { kept, top };
}

export function isExchangeLabelled(profile) {
  if (!pyBool(profile)) return false;
  const texts = [low(profile.name)];
  const meta = pyOr(profile.metadata, {});
  for (const t of pyOr(meta.tags, [])) {
    texts.push(low(t?.name));
    texts.push(low(t?.slug));
  }
  return texts.some((txt) => txt && EXCHANGE_KEYWORDS.some((k) => txt.includes(k)));
}

export function activityTotal(counters) {
  if (!pyBool(counters)) return 0;
  const a = pyInt(pyOr(counters.transactions_count, 0)) ?? 0n;
  const b = pyInt(pyOr(counters.token_transfers_count, 0)) ?? 0n;
  return Number(a + b);
}

/** hubReason ('contract', 'exchange-label', 'high-activity') or null. */
export function hubDecision(profile, counters, threshold) {
  if (pyBool(profile) && pyBool(profile.is_contract)) return 'contract';
  if (isExchangeLabelled(profile)) return 'exchange-label';
  if (activityTotal(counters) > threshold) return 'high-activity';
  return null;
}

/** label, tags, isContract from a Blockscout profile (or null). */
export function profileSummary(profile) {
  if (!pyBool(profile)) return { isContract: null, label: null, tags: [] };
  const meta = pyOr(profile.metadata, {});
  const tags = pyOr(meta.tags, []).map((t) => t?.name).filter(pyBool);
  const label = pyOr(pyOr(profile.name, profile.ens_domain_name), tags.length ? tags[0] : null);
  return { isContract: pyBool(profile.is_contract), label: pyBool(label) ? label : null, tags };
}

/** Two views of the same flow id: keep the one that saw more transfers. */
export function mergeFlow(a, b) {
  if (a === null || a === undefined) return b;
  return b.count > a.count ? b : a;
}

// ------------------------------------------------------------ crawl.py, network-free parts

/** The stop rule of crawl.fetch_eth: a page with any value under the ETH threshold is the last one read. */
export function pageHasDust(items, R) {
  return items.some((i) => (pyInt(pyOr(i.value, 0)) ?? 0n) < R.minEthWei);
}

/** Python urllib.parse.quote_plus of str(v). */
function quotePlus(v) {
  const s = typeof v === 'boolean' ? (v ? 'True' : 'False') : String(v);
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).replace(/%20/g, '+');
}

/** crawl.next_url: the base URL plus next_page_params (None values dropped), or null on the last page. */
export function nextUrl(base, body) {
  const nxt = body?.next_page_params;
  if (!pyBool(nxt)) return null;
  const q = Object.entries(nxt).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => `${quotePlus(k)}=${quotePlus(v)}`).join('&');
  return `${base}&${q}`;
}

/**
 * crawl.expand, after the network: clean, combine, rank.
 * @param {string} address
 * @param {{ethItems: object[], ethTruncated: boolean, tokens: Array<{items: object[], truncated: boolean}>}} pages
 * @returns {{flows: Map, top: string[], truncated: boolean, parties: Map, transfers: number}}
 */
export function expandFromPages(address, { ethItems, ethTruncated = false, tokens = [] }, R) {
  const transfers = cleanEthItems(ethItems, R);
  const parties = collectParties(ethItems);
  let truncated = !!ethTruncated;
  for (const t of tokens) {
    transfers.push(...cleanTokenItems(t.items, R));
    for (const [k, v] of collectParties(t.items)) parties.set(k, v);
    truncated = truncated || !!t.truncated;
  }
  const all = combineTransfers(transfers, R.ethPriceUsd);
  const { kept, top } = keepTopFlows(address, all, R.topCounterparties);
  const topParties = new Map();
  for (const a of top) if (parties.has(a)) topParties.set(a, parties.get(a));
  return { flows: kept, top, truncated, parties: topParties, transfers: transfers.length, flowsBeforeTop: all.size };
}

/** Role labels, as queries.roleLabels sets them at load. */
export function roleLabels({ flagged, hub }) {
  if (flagged) return hub ? ['Flagged', 'Hub'] : ['Flagged'];
  return hub ? ['Hub'] : ['Transit'];
}

/**
 * What one lookup round writes, from the reads of its addresses (see live-lookup.js).
 * Applies crawl.py's bookkeeping: apply_profile to each address read, add_flows
 * with merge_flow, and apply_parties to counterparties (later reads overwrite
 * earlier ones, as in the crawler; an address read in this round keeps its profile).
 * @param {Array<object>} reads results of readAddress()
 * @param {{at: string}} o fetch time, ISO 8601 UTC
 */
export function buildMergePayload(reads, { at }) {
  const centers = [];
  const centerSet = new Set(reads.map((r) => r.hash));
  const nodes = new Map();
  const flows = new Map();
  for (const r of reads) {
    const s = profileSummary(r.profile);
    centers.push({
      hash: r.hash,
      profiled: r.profile !== null && r.profile !== undefined,
      isContract: s.isContract, label: s.label, tags: s.tags,
      txCount: pyBool(r.counters) ? Number(pyInt(pyOr(r.counters.transactions_count, 0)) ?? 0n) : null,
      tokenTransferCount: pyBool(r.counters) ? Number(pyInt(pyOr(r.counters.token_transfers_count, 0)) ?? 0n) : null,
      hub: r.hubReason !== null, hubReason: r.hubReason,
      expanded: !!r.expanded, truncated: !!(r.expanded && r.result?.truncated),
    });
    if (!r.expanded) continue;
    for (const f of r.result.flows.values()) flows.set(f.id, mergeFlow(flows.get(f.id), f));
    for (const [a, info] of r.result.parties) {
      if (centerSet.has(a)) continue;
      const ps = profileSummary(info);
      const reason = hubDecision(info, null, Infinity);
      nodes.set(a, { hash: a, isContract: ps.isContract, label: ps.label, tags: ps.tags, hub: reason !== null, hubReason: reason, labels: roleLabels({ flagged: false, hub: reason !== null }) });
    }
    // a top counterparty with no from/to object (not seen in practice) still needs a node
    for (const a of r.result.top) {
      if (!centerSet.has(a) && !nodes.has(a)) nodes.set(a, { hash: a, isContract: null, label: null, tags: [], hub: false, hubReason: null, labels: ['Transit'] });
    }
  }
  return { at, centers, nodes: [...nodes.values()], flows: [...flows.values()] };
}

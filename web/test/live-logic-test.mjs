#!/usr/bin/env node
// Parity of src/live-logic.js and src/live-lookup.js with the crawler.
//   node test/live-logic-test.mjs
//
// 1. Every test in crawler/test_crawl.py, ported line by line: the same fixture
//    builders (eth, tok, _obj) and the same expected values.
// 2. test-data/live-parity-golden.json: outputs of crawl_logic.py itself (and
//    crawl.next_url) on the test_crawl fixtures and on random edge-case inputs,
//    made by tools/parity/make_golden.py. Compared exactly, floats included.
// 3. The fetch loop (readAddress) against a fake API: page caps from meta.rules,
//    the dust stop, truncation, pacing, rate-limit headers, 429, network errors, stop.
// 4. When ../data/cache exists (the crawler's own cached Blockscout responses):
//    every address the crawler expanded is read again through readAddress from
//    that cache. Every URL it asks for must be one the crawler asked for, and the
//    flows, hub decision and truncation must match data/snapshot.json.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as L from '../src/live-logic.js';
import { publicLabel } from '../src/label-policy.js';
import { BlockscoutClient, LiveError, readAddress, maxRequestsPerAddress } from '../src/live-lookup.js';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const record = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); };
const step = async (name, fn) => { try { await fn(); } catch (e) { record(name, false, `threw: ${e?.stack ?? e}`); } };

/** Deep equality with exact numbers (Object.is) and key order ignored. */
function same(a, b) {
  if (typeof a === 'number' || typeof b === 'number') return Object.is(a, b);
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && same(a[k], b[k]));
}
const tjson = (ts) => ts.map((t) => ({ ...t, raw: t.raw.toString() }));
const flowsList = (m) => [...m.values()];

// The crawler's constants, as a snapshot records them in meta.rules.
const CRAWLER_META = {
  ethPriceUsd: 1,
  rules: {
    minEth: 0.05, minStable: 100, topCounterparties: 15, hubTransferThreshold: 2000,
    tokens: {
      USDT: { address: '0xdac17f958d2ee523a2206206994597c13d831ec7', decimals: 6 },
      USDC: { address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 },
      DAI: { address: '0x6b175474e89094c44da98b954eedeac495271d0f', decimals: 18 },
    },
    ethPagesOther: 4, tokenPagesOther: 2,
  },
};
const R = L.rulesFromMeta(CRAWLER_META);

// ===================================================================== 1. test_crawl.py, ported
await step('test_crawl.py port', async () => {
  const A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40), C = '0x' + 'c'.repeat(40), D = '0x' + 'd'.repeat(40);
  const USDT = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
  const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
  const DAI = '0x6B175474E89094C44Da98b954EedeAC495271d0F';
  const ETH = 10n ** 18n;
  const isoUs = (ts) => L.iso(ts).replace('Z', '.000000Z');
  const obj = (a) => (a ? { hash: a, is_contract: false, name: null, metadata: null } : null);
  const eth = (frm, to, wei, ts = 1700000000, h = '0x1', err = '0') => ({
    from: obj(frm), to: obj(to), value: String(wei), timestamp: isoUs(ts), hash: h,
    status: err === '1' ? 'error' : 'ok', result: err === '1' ? 'execution reverted' : 'success',
  });
  const tok = (frm, to, raw, contract, { ts = 1700000000, h = '0x1', sym = 'USDT', decimals = null } = {}) => {
    const d = decimals ?? ({ [USDT]: 6, [USDC]: 6, [DAI]: 18 }[contract] ?? 18);
    return { from: obj(frm), to: obj(to), timestamp: isoUs(ts), transaction_hash: h, token: { address_hash: contract, symbol: sym, decimals: String(d) }, total: { decimals: String(d), value: String(raw) } };
  };
  const hashes = (ts) => ts.map((t) => t.hash);
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const t = (name, ok, detail) => record(`test_crawl.${name}`, ok, ok ? '' : detail);

  // CleanEth
  t('CleanEth.test_threshold_exact', eq(hashes(L.cleanEthItems([eth(A, B, 5n * 10n ** 16n - 1n), eth(A, B, 5n * 10n ** 16n, undefined, '0x2')], R)), ['0x2']));
  t('CleanEth.test_failed_self_and_creation', eq(hashes(L.cleanEthItems([eth(A, B, ETH, undefined, undefined, '1'), eth(A, A, ETH), eth(A, null, ETH), eth(A, B, ETH, undefined, '0x9')], R)), ['0x9']));
  {
    const out = L.cleanEthItems([eth('0xAB' + '0'.repeat(38), B.toUpperCase().replace('0X', '0x'), ETH)], R);
    t('CleanEth.test_lowercases', out[0].from === '0xab' + '0'.repeat(38) && out[0].to === B);
  }
  // V2Shape
  t('V2Shape.test_iso_timestamp_parsed', L.cleanEthItems([eth(A, B, ETH, 1700000123)], R)[0].ts === 1700000123 && L.parseIso('2024-12-02T09:40:59.000000Z') === 1733132459);
  {
    const bad = eth(A, B, ETH, undefined, '0xbad'); bad.status = 'error'; bad.result = 'out of gas';
    const odd = eth(A, B, ETH, undefined, '0xodd'); odd.status = 'ok'; odd.result = 'reverted';
    const good = eth(A, B, ETH, undefined, '0xgood');
    t('V2Shape.test_status_handling', eq(hashes(L.cleanEthItems([bad, odd, good], R)), ['0xgood']));
  }
  t('V2Shape.test_contract_creation_to_null', eq(L.cleanEthItems([eth(A, null, ETH)], R), []));
  t('V2Shape.test_decimals_taken_from_token_object',
    L.cleanTokenItems([tok(A, B, 150n * 10n ** 6n, USDC, { sym: 'USDC', decimals: 6 })], R)[0].decimals === 6
    && L.cleanTokenItems([tok(A, B, 150n * 10n ** 18n, DAI, { sym: 'DAI', decimals: 18 })], R)[0].decimals === 18);
  {
    const row = eth(A, B, ETH); row.to.is_contract = true; row.to.name = 'Router';
    const info = L.collectParties([row]);
    t('V2Shape.test_parties_collected', info.get(B).is_contract === true && L.hubDecision(info.get(B), null, 2000) === 'contract' && L.hubDecision(info.get(A), null, 2000) === null);
  }
  // CleanToken
  {
    const out = L.cleanTokenItems([tok(A, B, 99_999_999, USDT), tok(A, B, 100_000_000, USDT, { h: '0x2' })], R);
    t('CleanToken.test_threshold_6_decimals', eq(hashes(out), ['0x2']) && out[0].decimals === 6);
  }
  {
    const out = L.cleanTokenItems([tok(A, B, 100n * 10n ** 18n - 1n, DAI, { sym: 'DAI' }), tok(A, B, 100n * 10n ** 18n, DAI, { h: '0x2', sym: 'DAI' })], R);
    t('CleanToken.test_threshold_18_decimals', eq(hashes(out), ['0x2']) && out[0].asset === 'DAI');
  }
  t('CleanToken.test_6_decimal_value_not_mistaken_for_18', L.cleanTokenItems([tok(A, B, 10n ** 8n, USDC, { sym: 'USDC' })], R).length === 1);
  t('CleanToken.test_spam_token_with_whitelisted_symbol_rejected', eq(L.cleanTokenItems([tok(A, B, 10n ** 12n, '0x' + '9'.repeat(40), { sym: 'USDT' })], R), []));
  t('CleanToken.test_case_insensitive_address', L.cleanTokenItems([tok(A, B, 10n ** 9n, USDT.toLowerCase(), { decimals: 6 }), tok(A, B, 10n ** 9n, USDT.toUpperCase().replace('0X', '0x'), { decimals: 6 })], R).length === 2);
  t('CleanToken.test_self_and_empty_to', eq(L.cleanTokenItems([tok(A, A, 10n ** 9n, USDT), tok(A, null, 10n ** 9n, USDT)], R), []));
  // Combine
  {
    const ts = L.cleanEthItems([eth(A, B, 1n * ETH, 1700000100, '0xa'), eth(A, B, 3n * ETH, 1700000000, '0xb'), eth(A, B, 2n * ETH, 1700000200, '0xc'), eth(A, B, 1n * ETH + 1n, 1700000300, '0xd')], R);
    const f = L.combineTransfers(ts, 2000.0).get(`${A}-${B}-ETH`);
    t('Combine.test_amounts_count_times_hashes', Math.abs(f.amount - 7.0) < 1e-9 && f.usd === L.round2(f.amount * 2000) && f.count === 4
      && f.firstAt === L.iso(1700000000) && f.lastAt === L.iso(1700000300) && eq(f.txs, ['0xb', '0xc', '0xd']), JSON.stringify(f));
  }
  {
    const ts = [...L.cleanEthItems([eth(A, B, ETH), eth(B, A, ETH)], R), ...L.cleanTokenItems([tok(A, B, 500n * 10n ** 6n, USDC, { sym: 'USDC' })], R)];
    const flows = L.combineTransfers(ts, 1000.0);
    t('Combine.test_separate_by_direction_and_asset', eq([...flows.keys()].sort(), [`${A}-${B}-ETH`, `${B}-${A}-ETH`, `${A}-${B}-USDC`].sort())
      && flows.get(`${A}-${B}-USDC`).usd === 500.0 && flows.get(`${A}-${B}-USDC`).amount === 500.0);
  }
  t('Combine.test_dai_amount', L.combineTransfers(L.cleanTokenItems([tok(A, B, 250n * 10n ** 18n, DAI, { sym: 'DAI' })], R), 1.0).get(`${A}-${B}-DAI`).amount === 250.0);
  {
    const f = L.combineTransfers(L.cleanTokenItems([tok(A, B, 200n * 10n ** 6n, USDT, { h: '0x1' }), tok(A, B, 300n * 10n ** 6n, USDT, { h: '0x1' })], R), 1.0).get(`${A}-${B}-USDT`);
    t('Combine.test_duplicate_hash_listed_once', eq(f.txs, ['0x1']) && f.count === 2);
  }
  // Ranking
  const rankFlows = () => L.combineTransfers([
    ...L.cleanEthItems([eth(A, B, 1n * ETH), eth(C, A, 1n * ETH)], R),
    ...L.cleanTokenItems([tok(A, B, 600n * 10n ** 6n, USDT), tok(D, A, 5000n * 10n ** 6n, USDC, { sym: 'USDC' }), tok(B, C, 10n ** 12n, USDT)], R),
  ], 1000.0);
  t('Ranking.test_sum_across_directions_and_assets', eq(L.rankCounterparties(A, rankFlows(), 15), [D, B, C]));
  {
    const { kept, top } = L.keepTopFlows(A, rankFlows(), 2);
    t('Ranking.test_top_n_and_only_flows_with_subject', eq(top, [D, B]) && [...kept.values()].every((f) => [f.from, f.to].includes(A)) && ![...kept.values()].some((f) => [f.from, f.to].includes(C)));
  }
  {
    const flows = new Map();
    for (let i = 0; i < 20; i++) {
      const other = '0x' + i.toString(16).padStart(40, '0');
      for (const [k, v] of L.combineTransfers(L.cleanEthItems([eth(A, other, BigInt(i + 1) * ETH)], R), 1.0)) flows.set(k, v);
    }
    const { kept, top } = L.keepTopFlows(A, flows, 15);
    t('Ranking.test_top_15_cap', top.length === 15 && kept.size === 15 && !top.includes('0x' + '0'.repeat(40)));
  }
  // Hubs
  t('Hubs.test_contract', L.hubDecision({ is_contract: true }, {}, 2000) === 'contract');
  t('Hubs.test_exchange_tag', L.hubDecision({ is_contract: false, metadata: { tags: [{ name: 'DEPOSIT ADDRESS', slug: 'binance-deposit' }] } }, { transactions_count: '1', token_transfers_count: '1' }, 2000) === 'exchange-label');
  t('Hubs.test_exchange_name', L.hubDecision({ is_contract: false, name: 'Kraken 4', metadata: null }, null, 2000) === 'exchange-label');
  {
    const p = { is_contract: false, metadata: null };
    t('Hubs.test_high_activity_boundary', L.hubDecision(p, { transactions_count: '1500', token_transfers_count: '500' }, 2000) === null
      && L.hubDecision(p, { transactions_count: '1500', token_transfers_count: '501' }, 2000) === 'high-activity');
  }
  t('Hubs.test_ordinary', L.hubDecision({ is_contract: false, metadata: null }, { transactions_count: '5', token_transfers_count: '0' }, 2000) === null);
  t('Hubs.test_no_profile', L.hubDecision(null, null, 2000) === null);
  {
    const service = [
      ['Circle: Hot Wallet', 'circle-hot-wallet'], ['changehero: Hot Wallet', 'changehero-hot-wallet'],
      ['HOT WALLET', 'hot-wallet'], ['CoinPayments.net 1', 'coinpaymentsnet-1'], ['Payments', 'payments'],
      ['Native: PMM 1', 'native-pmm-1'], ['NEAR Intents', 'near-intents'], ['Shakepay 7', 'shakepay-7'],
      ['Tezro 1', 'tezro-1'], ['Kuna 2', 'kuna-2'], ['Bitpanda 12', 'bitpanda-12'], ['LAToken 11', 'latoken-11'],
      ['BtcTurk Deprecated 1', 'btcturk-deprecated-1'], ['EXMO.me 1', 'exmome-1'], ['Nobitex 3', 'nobitex-3'],
      ['Swapster', 'swapster'], ['Mining', 'mining'], ['Cobo: Custody 1', 'cobo-custody-1'],
      ['Across Protocol: Relayer 2', 'across-protocol-relayer-2'], ['Market Maker', 'market-maker'],
    ];
    const other = [
      ['Ronin Bridge Exploiter 30', 'ronin-bridge-exploiter-30'], ['Gitcoin Grants: ZeroPool', 'gitcoin-grants-zeropool'],
      ['Farcaster', 'warpcast-account'], ['Metamask User', 'metamask-user'], ['Contract Deployer', 'contract-deployer'],
      ['Kunal', 'kunal'], ['DAO Voter', 'dao-voter'], ['Alameda Research', 'alameda-research'],
    ];
    t('Hubs.test_service_tags_are_hubs', service.every(([name, slug]) => [
      { is_contract: false, name, metadata: null },
      { is_contract: false, name: null, metadata: { tags: [{ name, slug }] } },
      { is_contract: false, name: null, metadata: { tags: [{ name: null, slug }] } },
    ].every((p) => L.hubDecision(p, null, 2000) === 'exchange-label')));
    t('Hubs.test_other_tags_are_not_hubs', other.every(([name, slug]) => L.hubDecision({ is_contract: false, name, metadata: { tags: [{ name, slug }] } }, { transactions_count: '5', token_transfers_count: '0' }, 2000) === null));
  }
});

// ===================================================================== 2. golden outputs of crawl_logic.py
await step('golden', async () => {
  const g = JSON.parse(readFileSync(join(web, 'test-data', 'live-parity-golden.json'), 'utf8'));
  const GR = L.rulesFromMeta({ ethPriceUsd: 1, rules: g.rules });
  const tally = {};
  const bad = {};
  const note = (kind, ok, why) => { (tally[kind] ??= { n: 0, ok: 0 }).n++; if (ok) tally[kind].ok++; else (bad[kind] ??= []).push(why); };
  let skippedPythonErrors = 0;
  for (const c of g.cases) {
    switch (c.kind) {
      case 'cleanEth':
        note('cleanEth', same(tjson(L.cleanEthItems(c.items, GR)), c.out) && same([...L.collectParties(c.items)], c.parties), JSON.stringify(c.items).slice(0, 200));
        break;
      case 'cleanToken':
        note('cleanToken', same(tjson(L.cleanTokenItems(c.items, GR)), c.out) && same([...L.collectParties(c.items)], c.parties), JSON.stringify(c.items).slice(0, 200));
        break;
      case 'combine': {
        const flows = L.combineTransfers([...L.cleanEthItems(c.eth, GR), ...L.cleanTokenItems(c.tokens, GR)], c.price);
        const { kept, top } = L.keepTopFlows(c.subject, flows, c.n);
        note('combine', same(flowsList(flows), c.flows) && same(L.rankCounterparties(c.subject, flows, c.n), c.rank) && same(flowsList(kept), c.kept) && same(top, c.top), c.subject);
        break;
      }
      case 'scenario': {
        if (c.cleanEth.ok) note('scenario.cleanEth', same(tjson(L.cleanEthItems(c.eth, GR)), c.cleanEth.ok), `seed ${c.seed}`); else skippedPythonErrors++;
        if (c.cleanToken.ok) note('scenario.cleanToken', same(tjson(L.cleanTokenItems(c.tokens, GR)), c.cleanToken.ok), `seed ${c.seed}`); else skippedPythonErrors++;
        const parties = L.collectParties(c.eth);
        for (const [k, v] of L.collectParties(c.tokens)) parties.set(k, v);
        note('scenario.parties', same([...parties], c.parties), `seed ${c.seed}`);
        if ('ok' in c.dust) note('scenario.dustStop', L.pageHasDust(c.eth, GR) === c.dust.ok, `seed ${c.seed}`); else skippedPythonErrors++;
        const flows = L.combineTransfers([...L.cleanEthItems(c.goodEth, GR), ...L.cleanTokenItems(c.goodTokens, GR)], c.price);
        const { kept, top } = L.keepTopFlows(c.subject, flows, c.n);
        note('scenario.combine', same(flowsList(flows), c.flows), `seed ${c.seed}: ${flowsList(flows).length} vs ${c.flows.length} flows`);
        note('scenario.rankAndKeep', same(L.rankCounterparties(c.subject, flows, c.n), c.rank) && same(flowsList(kept), c.kept) && same(top, c.top), `seed ${c.seed}`);
        break;
      }
      case 'hub':
        note('hub', L.hubDecision(c.profile, c.counters, g.rules.hubTransferThreshold) === c.reason && same(L.profileSummary(c.profile), c.summary)
          && L.isExchangeLabelled(c.profile) === c.exchange && L.activityTotal(c.counters) === c.activity, JSON.stringify([c.profile, c.counters]).slice(0, 200));
        break;
      case 'merge': note('mergeFlow', same(L.mergeFlow(c.a, c.b), c.out)); break;
      case 'div': note('raw / 10**decimals', Object.is(L.unitsToAmount(BigInt(c.raw), c.decimals), c.out), `${c.raw}/10^${c.decimals}: ${L.unitsToAmount(BigInt(c.raw), c.decimals)} vs ${c.out}`); break;
      case 'round2': note('round(x, 2)', Object.is(L.round2(c.x), c.out), `${c.x}: ${L.round2(c.x)} vs ${c.out}`); break;
      case 'iso': note('iso', L.iso(c.ts) === c.out, `${c.ts}`); break;
      case 'parseIso':
        if ('ok' in c) note('parse_iso', L.parseIso(c.s) === c.ok, `${c.s}: ${L.parseIso(c.s)} vs ${c.ok}`);
        else note('parse_iso (Python rejects)', true); // JS skips such a row; Python would stop the address
        break;
      case 'nextUrl': note('crawl.next_url', L.nextUrl(c.base, c.body) === c.out, `${L.nextUrl(c.base, c.body)} vs ${c.out}`); break;
      default: note(`unknown kind ${c.kind}`, false, '');
    }
  }
  for (const [kind, x] of Object.entries(tally)) record(`golden (crawl_logic.py ${g.python}): ${kind} ${x.ok}/${x.n} identical`, x.ok === x.n, (bad[kind] ?? []).slice(0, 3).join(' | '));
  console.log(`  (${skippedPythonErrors} golden comparisons skipped where the Python raised: the crawler would fail that address)`);
});

// ===================================================================== 3. the fetch loop
function fakeApi(routes, { base = 'https://api.test' } = {}) {
  let clock = 0;
  const calls = [];
  const waits = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, at: clock, init });
    const r = typeof routes === 'function' ? routes(url) : routes[url.slice(base.length)];
    if (r === 'network') throw new TypeError('Failed to fetch');
    if (!r) return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? r), { status: r.status ?? 200, headers: r.headers ?? {} });
  };
  const client = (o = {}) => new BlockscoutClient({
    base, fetchImpl, now: () => clock, wait: async (ms, signal) => { if (signal?.aborted) throw new LiveError('aborted', 'stopped'); waits.push(ms); clock += ms; }, ...o,
  });
  return { client, calls, waits, base, tick: (ms) => { clock += ms; } };
}
const W = (n) => (BigInt(Math.round(n * 1000)) * 10n ** 15n).toString();
const party = (h) => ({ hash: h, is_contract: false, name: null, metadata: null });
const ethRow = (from, to, ethAmount, day = 1) => ({ hash: `0x${from.slice(2, 6)}${to.slice(2, 6)}${day}`, from: party(from), to: party(to), value: W(ethAmount), timestamp: `2025-01-${String(day).padStart(2, '0')}T00:00:00.000000Z`, status: 'ok', result: 'success' });
const X = '0x' + '1'.repeat(40), Y = '0x' + '2'.repeat(40), Z = '0x' + '3'.repeat(40);

await step('fetch loop', async () => {
  const api = `/api/v2/addresses/${X}`;
  const ethBase = `${api}/transactions?sort=value&order=desc`;
  const pages = (n, { dustOn = 0 } = {}) => {
    const r = {};
    for (let p = 1; p <= n; p++) {
      r[p === 1 ? ethBase : `${ethBase}&page=${p}`] = { body: { items: [ethRow(X, p % 2 ? Y : Z, p === dustOn ? 0.01 : 10 - p, p)], next_page_params: p < n ? { page: p + 1 } : null } };
    }
    return r;
  };
  const base = { [api]: { body: { is_contract: false, has_token_transfers: false } }, [`${api}/counters`]: { body: { transactions_count: '10', token_transfers_count: '0' } } };

  // page caps come from meta.rules
  for (const cap of [2, 3]) {
    const Rc = L.rulesFromMeta({ ...CRAWLER_META, rules: { ...CRAWLER_META.rules, ethPagesOther: cap } });
    const f = fakeApi({ ...base, ...pages(3) });
    const read = await readAddress(f.client({ intervalMs: 0 }), X, Rc, { expandHubs: true });
    record(`ETH page cap ${cap} from meta.rules.ethPagesOther: reads ${cap} pages, truncated=${cap < 3}`, read.pages.eth === cap && read.result.truncated === (cap < 3) && f.calls.length === 2 + cap, `${f.calls.length} calls, truncated ${read.result.truncated}`);
  }
  {
    const f = fakeApi({ ...base, ...pages(4, { dustOn: 2 }) });
    const read = await readAddress(f.client({ intervalMs: 0 }), X, R, { expandHubs: true });
    record('ETH pages stop after the first page that reaches the dust threshold (crawl.fetch_eth)', read.pages.eth === 2 && !read.result.truncated && !f.calls.some((c) => c.url.endsWith('&page=3')), f.calls.map((c) => c.url.slice(-8)).join(' '));
  }
  {
    // tokens: only with has_token_transfers; per token, newest first, the cap from meta.rules
    const tb = (t) => `${api}/token-transfers?type=ERC-20&token=${t}`;
    const routes = { ...base, [api]: { body: { is_contract: false, has_token_transfers: true } }, ...pages(1) };
    for (const t of R.tokens) {
      routes[tb(t.address)] = { body: { items: [], next_page_params: { page: 2 } } };
      routes[`${tb(t.address)}&page=2`] = { body: { items: [], next_page_params: t.symbol === 'USDT' ? { page: 3 } : null } };
    }
    const f = fakeApi(routes);
    const read = await readAddress(f.client({ intervalMs: 0 }), X, R, { expandHubs: true });
    const tokenCalls = f.calls.filter((c) => c.url.includes('token-transfers')).map((c) => c.url);
    record('stablecoins: each whitelisted contract in meta order, 2 pages each (tokenPagesOther), truncated when the cap is hit with more',
      tokenCalls.length === 6 && tokenCalls[0].endsWith(`token=${R.tokens[0].address}`) && tokenCalls[2].includes(R.tokens[1].address) && read.result.truncated === true && f.calls.length === 2 + 1 + 6, tokenCalls.length);
    record('requests per address are bounded by 2 + ethPages + tokens x tokenPages', maxRequestsPerAddress(R) === 12 && f.calls.length <= maxRequestsPerAddress(R));
  }
  {
    const f = fakeApi({ ...pages(1) }); // profile and counters 404: an address Blockscout never saw
    const read = await readAddress(f.client({ intervalMs: 0 }), X, R, { expandHubs: true });
    record('a 404 profile reads ETH but no tokens, as crawl.py (no profile, no token check)', read.profile === null && read.expanded && f.calls.length === 3);
  }
  {
    const f = fakeApi({ ...base, [`${api}/counters`]: { body: { transactions_count: '1999', token_transfers_count: '2' } }, ...pages(1) });
    const read = await readAddress(f.client({ intervalMs: 0 }), X, R, { expandHubs: false });
    record('a hub by profile and counters is not read further when expandHubs is false (crawler round 2)', read.hubReason === 'high-activity' && !read.expanded && f.calls.length === 2);
    const f2 = fakeApi({ ...base, [`${api}/counters`]: { body: { transactions_count: '1999', token_transfers_count: '2' } }, ...pages(1) });
    const read2 = await readAddress(f2.client({ intervalMs: 0 }), X, R, { expandHubs: true });
    record('…and is read when it is the address asked for (expandHubs)', read2.hubReason === 'high-activity' && read2.expanded && f2.calls.length === 3);
  }
  {
    const f = fakeApi({ ...base, ...pages(3) });
    await readAddress(f.client(), X, R, { expandHubs: true });
    const gaps = f.calls.slice(1).map((c, i) => c.at - f.calls[i].at);
    record('requests are paced: at least 500 ms between starts (two a second)', gaps.every((g) => g >= 500), JSON.stringify(gaps));
    const init = f.calls[0].init;
    record('requests carry no credentials and no referrer', init.credentials === 'omit' && init.referrerPolicy === 'no-referrer' && init.method === 'GET');
  }
  {
    const f = fakeApi({ ...base, [`${api}/counters`]: { body: { transactions_count: '1', token_transfers_count: '0' }, headers: { 'x-ratelimit-remaining': '3', 'x-ratelimit-reset': '2500' } }, ...pages(1) });
    await readAddress(f.client(), X, R, { expandHubs: true });
    record('x-ratelimit-remaining at or under 5: waits x-ratelimit-reset + 300 ms before the next request', f.waits.includes(2800) && f.calls[2].at - f.calls[1].at >= 2800, JSON.stringify(f.waits));
  }
  {
    const f = fakeApi({ ...base, [`${api}/counters`]: { body: { transactions_count: '1', token_transfers_count: '0' }, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '600000' } }, ...pages(1) });
    let err = null;
    try { await readAddress(f.client(), X, R, { expandHubs: true }); } catch (e) { err = e; }
    record('a rate-limit wait longer than 30 s stops the lookup instead of waiting', err?.kind === 'rate-limit-wait' && f.calls.length === 2, err?.kind);
  }
  {
    const f = fakeApi({ ...base, [ethBase]: { status: 429, body: { message: 'Too Many Requests' }, headers: { 'x-ratelimit-reset': '61000' } } });
    let err = null;
    try { await readAddress(f.client({ intervalMs: 0 }), X, R, { expandHubs: true }); } catch (e) { err = e; }
    record('HTTP 429 stops at once (no retry), with the reset time', err instanceof LiveError && err.kind === 'rate-limited' && err.resetMs === 61000 && err.requests === 3 && f.calls.length === 3, `${err?.kind} after ${f.calls.length}`);
  }
  {
    const f = fakeApi({ ...base, [`${api}/counters`]: 'network' });
    let err = null;
    try { await readAddress(f.client({ intervalMs: 0 }), X, R, { expandHubs: true }); } catch (e) { err = e; }
    record('a network failure stops at once', err?.kind === 'network' && f.calls.length === 2);
  }
  {
    const f = fakeApi({ ...base, [`${api}/counters`]: { status: 503, body: 'down' } });
    let err = null;
    try { await readAddress(f.client({ intervalMs: 0 }), X, R, { expandHubs: true }); } catch (e) { err = e; }
    record('another HTTP error stops at once', err?.kind === 'http' && err.status === 503 && f.calls.length === 2);
  }
  {
    const f = fakeApi({ ...base, [ethBase]: { body: 'not json at all' } });
    let err = null;
    try { await readAddress(f.client({ intervalMs: 0 }), X, R, { expandHubs: true }); } catch (e) { err = e; }
    record('an answer that is not JSON stops the lookup', err?.kind === 'bad-response');
  }
  {
    const ac = new AbortController();
    const f = fakeApi((url) => { if (url.endsWith('/counters')) ac.abort(); return base[url.slice('https://api.test'.length)] ?? pages(1)[url.slice('https://api.test'.length)]; });
    let err = null;
    try { await readAddress(f.client({ signal: ac.signal }), X, R, { expandHubs: true }); } catch (e) { err = e; }
    record('Stop (abort) ends the lookup before the next request', err?.kind === 'aborted' && f.calls.length === 2, `${err?.kind} ${f.calls.length}`);
  }
  {
    const f = fakeApi({});
    let err = null;
    try { await f.client().get('https://elsewhere.example/api/v2/x'); } catch (e) { err = e; }
    record('the client refuses any URL outside its API base', /outside the API base/.test(err?.message ?? '') && f.calls.length === 0);
  }
  {
    // rules: thresholds read from meta, not hardcoded
    const Rm = L.rulesFromMeta({ ethPriceUsd: 2, rules: { ...CRAWLER_META.rules, minEth: 1, minStable: 1000 } });
    const items = [ethRow(X, Y, 0.99), ethRow(X, Y, 1)];
    record('thresholds come from meta.rules (minEth 1 keeps 1 ETH, drops 0.99)', L.cleanEthItems(items, Rm).length === 1 && L.cleanEthItems(items, R).length === 2);
    const missing = L.rulesFromMeta({ rules: { minEth: 0.05 } });
    record('missing rules are reported, not guessed', !missing.ok && missing.missing.includes('tokens') && missing.missing.includes('ethPriceUsd'), missing.missing.join(','));
    const synth = L.rulesFromMeta(JSON.parse(readFileSync(join(web, 'test-data', 'synthetic-snapshot.json'), 'utf8')).meta);
    record('the synthetic snapshot lacks the page caps: the documented defaults are used and named', synth.ok && synth.defaulted.join() === 'ethPagesOther,tokenPagesOther' && synth.ethPages === 4 && synth.tokenPages === 2);
  }
  {
    // buildMergePayload: crawl.py's bookkeeping across two reads in one round
    const flowsA = L.combineTransfers(L.cleanEthItems([ethRow(X, Y, 5), ethRow(Y, Z, 2)], R), 1);
    const readX = { hash: X, profile: { name: 'Ex', is_contract: false }, counters: { transactions_count: '3', token_transfers_count: '1' }, hubReason: null, expanded: true,
      result: { flows: new Map([...flowsA].filter(([, f]) => f.from === X || f.to === X)), top: [Y], truncated: true, parties: new Map([[Y, { is_contract: false, name: 'Why', metadata: null, ens_domain_name: null }]]) } };
    const yFlows = L.combineTransfers(L.cleanEthItems([ethRow(X, Y, 5), ethRow(X, Y, 1, 2), ethRow(Y, Z, 2)], R), 1);
    const readY = { hash: Y, profile: null, counters: null, hubReason: null, expanded: true,
      result: { flows: yFlows, top: [X, Z], truncated: false, parties: new Map([[X, { is_contract: false, name: null, metadata: null }], [Z, { is_contract: true, name: 'Pool', metadata: null }]]) } };
    const p = L.buildMergePayload([readX, readY], { at: '2026-12-09T10:00:00Z' });
    const fxy = p.flows.find((f) => f.id === `${X}-${Y}-ETH`);
    record('payload: an address read in the round is a center, not a counterparty; flows merged with merge_flow (more transfers wins)',
      p.centers.length === 2 && p.nodes.length === 1 && p.nodes[0].hash === Z && p.nodes[0].hub && p.nodes[0].hubReason === 'contract' && same(p.nodes[0].labels, ['Hub'])
      && fxy.count === 2 && p.flows.length === 2 && p.centers[0].txCount === 3 && p.centers[0].truncated && p.centers[1].profiled === false && p.centers[1].txCount === null, JSON.stringify(p).slice(0, 300));
  }
});

// ===================================================================== 4. replay of the crawler's cache
await step('cache replay', async () => {
  const cacheDir = join(web, '..', 'data', 'cache');
  const snapFile = join(web, '..', 'data', 'snapshot.json');
  if (!existsSync(cacheDir) || !existsSync(snapFile)) { console.log('SKIP  cache replay: ../data/cache or ../data/snapshot.json not present'); return; }
  const snap = JSON.parse(readFileSync(snapFile, 'utf8'));
  const RS = L.rulesFromMeta(snap.meta);
  const CHECKSUM = { USDT: '0xdAC17F958D2ee523a2206206994597C13D831ec7', USDC: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', DAI: '0x6B175474E89094C44Da98b954EedeAC495271d0F' };
  const base = snap.meta.transactions.baseUrl;
  const missing = [];
  const fetchImpl = async (url) => {
    const h = createHash('sha1').update(url, 'utf8').digest('hex');
    const file = join(cacheDir, h.slice(0, 2), `${h}.json`);
    if (!existsSync(file)) { missing.push(url); return new Response('{"message":"not in cache"}', { status: 404 }); }
    const j = JSON.parse(readFileSync(file, 'utf8'));
    if (j.url !== url) missing.push(`hash collision? ${url}`);
    return new Response(JSON.stringify(j.body), { status: 200 });
  };
  const byHash = new Map(snap.addresses.map((a) => [a.hash, a]));
  const snapFlows = new Map(snap.flows.map((f) => [f.id, f]));
  const expanded = snap.addresses.filter((a) => a.expanded);
  const cmp = { exact: 0, mergedFromOtherSide: 0, sameCountOtherView: 0, wrong: [] };
  const meta = { hub: 0, hubWrong: [], truncWrong: [], labelWrong: [], countWrong: [] };
  const jsIds = new Map();
  const t0 = performance.now();
  let calls = 0;
  for (const a of expanded) {
    const client = new BlockscoutClient({ base, intervalMs: 0, fetchImpl });
    const seed = a.flagged;
    const read = await readAddress(client, a.hash, RS, {
      expandHubs: true, tokenFilter: (t) => CHECKSUM[t.symbol],
      ethPages: seed ? snap.meta.rules.ethPagesSeed : RS.ethPages, tokenPages: seed ? snap.meta.rules.tokenPagesSeed : RS.tokenPages,
    });
    calls += client.requests;
    if ((read.hubReason ?? null) !== (a.hubReason ?? null)) meta.hubWrong.push(`${a.hash} ${read.hubReason} vs ${a.hubReason}`);
    if (read.result.truncated !== a.truncated) meta.truncWrong.push(a.hash);
    const s = L.profileSummary(read.profile);
    // the snapshot stores the label policy's view of the profile: no tags, a name only for hubs
    if (!a.control && (publicLabel(s.label, a.hub) !== a.label || a.tags.length !== 0 || s.isContract !== a.isContract)) meta.labelWrong.push(a.hash);
    if (read.counters && (Number(read.counters.transactions_count) !== a.txCount || Number(read.counters.token_transfers_count) !== a.tokenTransferCount)) meta.countWrong.push(a.hash);
    for (const f of read.result.flows.values()) {
      (jsIds.get(f.id) ?? jsIds.set(f.id, []).get(f.id)).push(f);
      const sf = snapFlows.get(f.id);
      if (!sf) cmp.wrong.push(`${f.id} missing from the snapshot`);
      else if (same(f, sf)) cmp.exact++;
      else if (sf.count > f.count) cmp.mergedFromOtherSide++;
      else if (sf.count === f.count && byHash.get(f.from === a.hash ? f.to : f.from)?.expanded) cmp.sameCountOtherView++;
      else cmp.wrong.push(`${f.id}: ${JSON.stringify(f).slice(0, 160)} vs ${JSON.stringify(sf).slice(0, 160)}`);
    }
  }
  // Every snapshot flow came from an expansion: one with a single expanded end must be exactly that read's.
  const single = snap.flows.filter((f) => byHash.get(f.from).expanded !== byHash.get(f.to).expanded);
  const singleBad = single.filter((f) => !(jsIds.get(f.id) ?? []).some((j) => same(j, f)));
  const both = snap.flows.filter((f) => byHash.get(f.from).expanded && byHash.get(f.to).expanded);
  const bothBad = both.filter((f) => { const js = jsIds.get(f.id) ?? []; return !js.length || js.reduce((m, x) => L.mergeFlow(m, x), null).count !== f.count; });
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  record(`cache replay: all ${calls} URLs that readAddress asked for were URLs the crawler fetched (${expanded.length} expanded addresses, ${secs} s)`, missing.length === 0, missing.slice(0, 3).join(' | '));
  record('cache replay: hub decision, truncation, profile label (after the label policy), empty tags and counters match the snapshot for every expanded address',
    !meta.hubWrong.length && !meta.truncWrong.length && !meta.labelWrong.length && !meta.countWrong.length,
    JSON.stringify({ hub: meta.hubWrong.slice(0, 3), truncated: meta.truncWrong.slice(0, 3), label: meta.labelWrong.slice(0, 3), counts: meta.countWrong.slice(0, 3) }));
  record(`cache replay: every flow the JS kept is in the snapshot (${cmp.exact} identical, ${cmp.mergedFromOtherSide} where the other end's read saw more transfers, ${cmp.sameCountOtherView} same count from the other end)`,
    cmp.wrong.length === 0, cmp.wrong.slice(0, 3).join(' | '));
  record(`cache replay: all ${single.length} snapshot flows with one expanded end are reproduced exactly by that end's read`, singleBad.length === 0, singleBad.slice(0, 3).map((f) => f.id).join(' | '));
  record(`cache replay: all ${both.length} snapshot flows between two expanded addresses equal merge_flow of the two reads`, bothBad.length === 0, bothBad.slice(0, 3).map((f) => f.id).join(' | '));
  record(`cache replay: the snapshot has no flow the JS did not produce (${snap.flows.length} flows)`, snap.flows.every((f) => jsIds.has(f.id)), `${snap.flows.filter((f) => !jsIds.has(f.id)).length} not produced`);
});

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

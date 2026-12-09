#!/usr/bin/env node
// Writes test-data/live-fixtures.json: Blockscout v2 responses for the live
// lookup tests, shaped like the real API (field names as crawler/crawl.py reads
// them), plus an `expect` section the tests check against.
//
//   node tools/make-live-fixtures.mjs
//
// The responses are served by tools/serve.mjs (startFixtureApi) on a second
// origin, so the page's live lookup talks to them exactly as it would to
// https://eth.blockscout.com. Counterparties that must connect to the graph are
// planted addresses of the synthetic snapshot (P1, one hop from F1), so the
// expected paths follow from synthetic-expected.json.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WEB_ROOT } from './serve.mjs';
import { decimalToUnits } from '../src/live-logic.js';

const snapshot = JSON.parse(readFileSync(join(WEB_ROOT, 'test-data', 'synthetic-snapshot.json'), 'utf8'));
const expected = JSON.parse(readFileSync(join(WEB_ROOT, 'test-data', 'synthetic-expected.json'), 'utf8'));
const inSnapshot = new Map(snapshot.addresses.map((a) => [a.hash, a]));
const P = expected.hashes;

const TOKENS = Object.fromEntries(Object.entries(snapshot.meta.rules.tokens).map(([s, t]) => [s, t.address]));
const SPAM = '0x9999999999999999999999999999999999999999';

// Fixture addresses: 0xcafeâ€¦ is not in the synthetic snapshot (checked below).
const cafe = (n) => `0xcafe${n.toString(16).padStart(36, '0')}`;
const H = {
  NEW1: cafe(0x1), X: cafe(0x11), Y: cafe(0x12), DUST: cafe(0x13), FAILED: cafe(0x14), SPAM_CP: cafe(0x15), SMALL: cafe(0x16), PAGE2: cafe(0x17),
  NEW2: cafe(0x2), CONTRACT: cafe(0x20), EXCH: cafe(0x2e),
  NEW404: cafe(0x4), NEW429: cafe(0x5), NEWNET: cafe(0x6), NEWSTOP: cafe(0x7), NEWLINK: cafe(0x8), NEWZERO: cafe(0x9),
  E_NEW: cafe(0xe1), A_NEW: cafe(0xa1), E2_NEW: cafe(0xe2),
};
const N2 = 'abcdefghijklmnopq'.split('').map((c, i) => [c, cafe(0x2a0 + i)]);
for (const [c, h] of N2) H[`N2${c}`] = h;

// An existing, unexpanded, ordinary synthetic address with an ETH flow in each
// direction: the "already in the snapshot but never read" case.
const E = '0xb6b2e76c5fff3e886d683525d2bd97e4ff88cb9b';
const eRec = inSnapshot.get(E);
const eIn = snapshot.flows.find((f) => f.to === E && f.asset === 'ETH' && f.count === 1);
const eOut = snapshot.flows.find((f) => f.from === E && f.asset === 'ETH' && f.count > 1 && f.count < 30);
if (!eRec || eRec.expanded || eRec.hub || eRec.flagged || !eIn || !eOut) throw new Error('the chosen existing address no longer fits; pick another');
for (const [k, h] of Object.entries(H)) if (inSnapshot.has(h)) throw new Error(`${k} ${h} is in the synthetic snapshot`);
if (!inSnapshot.get(P.P1) || inSnapshot.get(P.P1).hub) throw new Error('P1 must be an ordinary address');

// ------------------------------------------------------------ builders

let txn = 0;
const txHash = () => `0x${(++txn).toString(16).padStart(64, 'f')}`;
// Mixed case on purpose: the rules lower-case every hash.
const mixed = (h) => `0x${[...h.slice(2)].map((c, i) => (i % 3 === 0 ? c.toUpperCase() : c)).join('')}`;
const partyObj = (hash, o = {}) => (hash === null ? null : { hash: mixed(hash), is_contract: false, name: null, metadata: null, ens_domain_name: null, ...o });
const when = (day, hour = 10) => `2025-03-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000000Z`;

function eth(from, to, amountEth, { day = 1, hour = 10, status = 'ok', result = 'success', fromInfo = {}, toInfo = {} } = {}) {
  return {
    hash: txHash(), from: partyObj(from, fromInfo), to: partyObj(to, toInfo),
    value: decimalToUnits(amountEth, 18).toString(), timestamp: when(day, hour),
    status, result, transaction_types: ['coin_transfer'], method: null,
  };
}
function tok(from, to, amount, symbol, { contract = TOKENS[symbol], decimals = symbol === 'DAI' ? 18 : 6, day = 2, fromInfo = {}, toInfo = {} } = {}) {
  return {
    transaction_hash: txHash(), from: partyObj(from, fromInfo), to: partyObj(to, toInfo), timestamp: when(day),
    token: { address_hash: mixed(contract), symbol, decimals: String(decimals), type: 'ERC-20' },
    total: { decimals: String(decimals), value: decimalToUnits(amount, decimals).toString() },
    type: 'token_transfer',
  };
}
const profile = (hash, o = {}) => ({ hash: mixed(hash), is_contract: false, name: null, ens_domain_name: null, metadata: null, has_token_transfers: false, ...o });
const counters = (tx, tt = 0) => ({ transactions_count: String(tx), token_transfers_count: String(tt), gas_usage_count: '0', validations_count: '0' });
const page = (items, next = null) => ({ items, next_page_params: next });
const NOT_FOUND = { __status: 404, body: { message: 'Not found' } };

const fixtures = {};

// ---- NEW1: not in the snapshot; one counterparty (P1) is, so a 2-hop path appears.
// Its rows exercise every exclusion rule: failed, self, contract creation, dust,
// a spam token that copies a whitelisted symbol, and a stablecoin under 100.
fixtures[H.NEW1] = {
  // A name and a tag of the kind the label policy keeps out of the graph and the page.
  profile: profile(H.NEW1, { has_token_transfers: true, name: 'Fixture Looked-Up Name', metadata: { tags: [{ name: 'LAUNDERING', slug: 'laundering' }] } }),
  counters: counters(40, 12),
  headers: { counters: { 'x-ratelimit-remaining': '2', 'x-ratelimit-reset': '1200' } }, // nearly used up: the page must wait
  transactions: [
    page([
      eth(H.NEW1, H.FAILED, 5, { status: 'error', result: 'Reverted' }),
      eth(H.NEW1, H.NEW1, 3, { day: 2 }),
      eth(H.NEW1, null, 2, { day: 3 }),
      eth(H.NEW1, P.P1, 1.5, { day: 4 }),
      eth(H.NEW1, P.P1, 0.8, { day: 6 }),
      eth(H.NEW1, H.DUST, 0.01, { day: 7 }),
    ], { page: 2, items_count: 50 }),
    page([eth(H.NEW1, H.PAGE2, 0.04, { day: 8 })]), // never read: page 1 already reached the dust threshold
  ],
  tokens: {
    [TOKENS.USDT]: [
      page([
        tok(H.NEW1, H.Y, 100, 'USDT', { day: 10, toInfo: { ens_domain_name: 'fixture-y.eth' } }),
        tok(H.NEW1, H.SMALL, 99.99, 'USDT', { day: 9 }),
        tok(H.NEW1, H.SPAM_CP, 1000000, 'USDT', { contract: SPAM, day: 9 }),
      ], { page: 2, items_count: 50 }),
      page([tok(H.NEW1, H.Y, 200, 'USDT', { day: 5, toInfo: { ens_domain_name: 'fixture-y.eth' } })], { page: 3, items_count: 100 }),
      page([tok(H.NEW1, H.Y, 300, 'USDT', { day: 1 })]), // beyond the page cap
    ],
    [TOKENS.USDC]: [page([
      tok(H.X, H.NEW1, 1500, 'USDC', { day: 12, fromInfo: { name: 'Fixture X', metadata: { tags: [{ name: 'Fixture tag', slug: 'fixture-tag' }, { name: 'LAUNDERING', slug: 'laundering' }] } } }),
      tok(H.X, H.NEW1, 1000, 'USDC', { day: 11, fromInfo: { name: 'Fixture X', metadata: { tags: [{ name: 'Fixture tag', slug: 'fixture-tag' }, { name: 'LAUNDERING', slug: 'laundering' }] } } }),
    ])],
    [TOKENS.DAI]: [page([tok(H.NEW1, H.X, 150, 'DAI', { day: 13, toInfo: { name: 'Fixture X', metadata: { tags: [{ name: 'Fixture tag', slug: 'fixture-tag' }, { name: 'LAUNDERING', slug: 'laundering' }] } } })])],
  },
};

// ---- NEW2: not in the snapshot, no counterparty in it: no path after round 1.
// 19 counterparties: a contract and an exchange (hubs), then N2aâ€¦ by size. The
// 15 largest are kept; "one step further" reads the 5 largest that are not
// hubs: N2a to N2e. N2c turns out to be a hub (very active), so only its
// profile and counters are read. N2b traded with P1: a 3-hop path appears.
const n2amounts = { a: 30, b: 25, c: 20, d: 15, e: 12, f: 10, g: 9, h: 8, i: 7, j: 6, k: 5, l: 4, m: 3, n: 2, o: 1.5, p: 1, q: 0.5 };
fixtures[H.NEW2] = {
  profile: profile(H.NEW2),
  counters: counters(60, 0),
  transactions: [page([
    eth(H.NEW2, H.CONTRACT, 50, { toInfo: { is_contract: true, name: 'FixtureRouter' } }),
    eth(H.EXCH, H.NEW2, 40, { fromInfo: { name: 'Kraken Deposit 7' } }),
    ...N2.map(([c, h], i) => (i % 2 === 0 ? eth(h, H.NEW2, n2amounts[c], { day: 1 + i }) : eth(H.NEW2, h, n2amounts[c], { day: 1 + i }))),
  ])],
};
const n2 = (c) => H[`N2${c}`];
fixtures[n2('a')] = { profile: profile(n2('a')), counters: counters(9), transactions: [page([eth(n2('a'), H.NEW2, 30, { day: 1 }), eth(n2('a'), H.A_NEW, 5, { day: 20 })])] };
fixtures[n2('b')] = { profile: profile(n2('b')), counters: counters(7), transactions: [page([eth(H.NEW2, n2('b'), 25, { day: 2 }), eth(n2('b'), P.P1, 7, { day: 21 })])] };
fixtures[n2('c')] = { profile: profile(n2('c')), counters: counters(2500, 600) }; // a hub: never read further
fixtures[n2('d')] = { profile: profile(n2('d')), counters: counters(4), transactions: [page([eth(H.NEW2, n2('d'), 15, { day: 4 })])] };
fixtures[n2('e')] = { profile: profile(n2('e')), counters: counters(5), transactions: [page([eth(n2('e'), H.NEW2, 12, { day: 5 }), eth(n2('e'), H.E2_NEW, 1, { day: 22 }), eth(n2('e'), H.DUST, 0.001, { day: 23 })])] };
// N2f exists only to show it is NOT read (6th non-hub counterparty)
fixtures[n2('f')] = { profile: profile(n2('f')), counters: counters(3), transactions: [page([])] };

// ---- E: already in the snapshot, never expanded. Its profile and counters make
// it a hub (very active): it is read anyway because it was asked for, and its
// role label changes from :Transit to :Hub. One live flow repeats a snapshot
// flow with the same number of transfers (kept as it is), one has more transfers
// than the snapshot's (replaced, as crawl_logic.merge_flow does), one is new.
const ePerTx = 0.1;
fixtures[E] = {
  profile: profile(E),
  counters: counters(2400, 200),
  transactions: [page([
    eth(eIn.from, E, 300, { day: 14 }),
    eth(E, H.E_NEW, 2, { day: 15 }),
    ...Array.from({ length: eOut.count + 1 }, (_, i) => eth(E, eOut.to, ePerTx, { day: 16, hour: i % 24 })),
  ])],
};

// ---- failures
fixtures[H.NEW404] = { profile: NOT_FOUND, counters: NOT_FOUND, transactions: NOT_FOUND };
fixtures[H.NEW429] = {
  profile: profile(H.NEW429), counters: counters(300),
  transactions: [page(Array.from({ length: 50 }, (_, i) => eth(H.NEW429, cafe(0x500 + i), 10 - i * 0.1, { day: 1 + (i % 27) })), { page: 2, items_count: 50 }),
    page([eth(H.NEW429, cafe(0x600), 1)])],
  fail: { endpoint: 'transactions', page: 2, status: 429, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '120000' }, body: { message: 'Too Many Requests' } },
};
fixtures[H.NEWNET] = { profile: profile(H.NEWNET), counters: counters(3), fail: { endpoint: 'counters', network: true } };
fixtures[H.NEWSTOP] = {
  profile: profile(H.NEWSTOP), counters: counters(3), transactions: [page([eth(H.NEWSTOP, cafe(0x700), 1)])],
  headers: { counters: { 'x-ratelimit-remaining': '1', 'x-ratelimit-reset': '8000' } }, // a long wait, during which the test presses Stop
};
fixtures[H.NEWZERO] = { profile: profile(H.NEWZERO), counters: counters(2), transactions: [page([eth(H.NEWZERO, cafe(0x900), 0.01)])] };

const flowId = (a, b, asset) => `${a}-${b}-${asset}`;
const out = {
  note: 'Made by tools/make-live-fixtures.mjs. Blockscout v2 response shapes; served by tools/serve.mjs startFixtureApi().',
  addresses: fixtures,
  expect: {
    P1: P.P1, F1: P.F1,
    NEW1: {
      hash: H.NEW1, requests: 7, waitAfter: 'counters', waitMs: 1500,
      added: [H.NEW1, H.X, H.Y], absent: [H.DUST, H.FAILED, H.SPAM_CP, H.SMALL, H.PAGE2],
      flows: {
        [flowId(H.NEW1, P.P1, 'ETH')]: { amount: 2.3, count: 2 },
        [flowId(H.NEW1, H.Y, 'USDT')]: { amount: 300, count: 2 },
        [flowId(H.X, H.NEW1, 'USDC')]: { amount: 2500, count: 2 },
        [flowId(H.NEW1, H.X, 'DAI')]: { amount: 150, count: 1 },
      },
      // names and tags the fixture API serves for these, none of which may reach the graph or the page (label policy)
      hiddenFor: [H.NEW1, H.X, H.Y],
      hiddenText: ['Fixture Looked-Up Name', 'Fixture X', 'fixture-y.eth', 'Fixture tag', 'LAUNDERING'],
      path: [H.NEW1, P.P1, P.F1], truncated: true,
      notRequested: [`/api/v2/addresses/${H.NEW1}/transactions?sort=value&order=desc&page=2`, `token=${TOKENS.USDT}&page=3`],
    },
    NEW2: {
      hash: H.NEW2, requests: 3,
      candidates: ['a', 'b', 'c', 'd', 'e'].map(n2), notCandidates: [H.CONTRACT, H.EXCH, n2('f')],
      dropped: ['n', 'o', 'p', 'q'].map(n2), hubCandidate: n2('c'),
      furtherRequests: 14, furtherMax: 60,
      path: [H.NEW2, n2('b'), P.P1, P.F1],
      addedByFurther: [H.A_NEW, H.E2_NEW],
    },
    E: {
      hash: E, requests: 3,
      kept: { id: eIn.id, amount: eIn.amount, count: eIn.count },
      replaced: { id: eOut.id, count: eOut.count + 1, amount: +(ePerTx * (eOut.count + 1)).toFixed(10), before: eOut.count },
      added: { id: flowId(E, H.E_NEW, 'ETH'), node: H.E_NEW },
    },
    NEW404: { hash: H.NEW404, requests: 3 },
    NEW429: { hash: H.NEW429, requests: 4 },
    NEWNET: { hash: H.NEWNET, requests: 2 },
    NEWSTOP: { hash: H.NEWSTOP, requests: 2 },
    NEWZERO: { hash: H.NEWZERO, requests: 3 },
    NEWLINK: { hash: H.NEWLINK },
  },
};
const file = join(WEB_ROOT, 'test-data', 'live-fixtures.json');
writeFileSync(file, JSON.stringify(out, null, 1));
console.log(`wrote ${file}: ${Object.keys(fixtures).length} addresses`);

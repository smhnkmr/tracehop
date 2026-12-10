#!/usr/bin/env node
// Writes a synthetic snapshot in the format of ../../SNAPSHOT_FORMAT.md, plus the
// answers the planted scenarios must produce.
//
//   node tools/make-synthetic.mjs [--seed 42] [--addresses 5000] [--flows 12000]
//
// Output (both deterministic for a given seed):
//   test-data/synthetic-snapshot.json   the snapshot
//   test-data/synthetic-expected.json   planted addresses and their expected paths
//
// Layout of the synthetic graph
//   - a "dirty" random region that holds the random flagged addresses;
//   - a "clean" random region with no flagged address, holding the control
//     addresses; it touches the dirty region only through hubs, so a control has
//     no hub-free route to any flagged address;
//   - about 25 hubs (exchanges, contracts, high-activity) wired into both regions;
//   - small planted islands whose only links are the ones listed in PLANTED below,
//     so their shortest paths are known in advance.
// Flagged addresses are endpoints only: the client never routes through one.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'test-data');

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const SEED = Number(args.seed ?? 42);
const N_ADDRESSES = Number(args.addresses ?? 5000);
const N_FLOWS = Number(args.flows ?? 12000);
const N_FLAGGED = 123;
const N_HUBS = 25;
const N_CONTROLS = 5;
const ETH_PRICE = 3000;
const CRAWL_END = Date.parse('2026-11-30T00:00:00Z');
const TIME_START = Date.parse('2023-01-01T00:00:00Z');

// ---------- deterministic randomness ----------
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(SEED);
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const skewedPick = (arr, power = 2.2) => arr[Math.floor(arr.length * Math.pow(rnd(), power))];
const hex = (n) => { let s = ''; for (let i = 0; i < n; i++) s += '0123456789abcdef'[Math.floor(rnd() * 16)]; return s; };
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

// ---------- addresses ----------
const addresses = new Map(); // hash -> address record
function addAddress(hash, props = {}) {
  if (addresses.has(hash)) throw new Error(`duplicate address ${hash}`);
  const a = {
    hash, flagged: false, hop: null, control: false, isContract: false, hub: false, hubReason: null,
    label: null, tags: [], expanded: false, truncated: false, txCount: int(1, 400), tokenTransferCount: int(0, 200),
    ...props,
  };
  addresses.set(hash, a);
  return a;
}
const randomHash = () => { let h; do h = '0x' + hex(40); while (addresses.has(h)); return h; };

// ---------- flows ----------
const ASSETS = ['ETH', 'USDT', 'USDC', 'DAI'];
const flows = new Map(); // id -> flow
function amountFor(asset) {
  if (asset === 'ETH') return +(0.05 * Math.exp(rnd() * 9)).toFixed(4); // 0.05 .. ~400
  return +(100 * Math.exp(rnd() * 9)).toFixed(2); // 100 .. ~800k
}
function addFlow(from, to, asset, opts = {}) {
  if (from === to) throw new Error('self flow');
  const id = `${from}-${to}-${asset}`;
  if (flows.has(id)) return null;
  const amount = opts.amount ?? amountFor(asset);
  const first = opts.firstAt ? Date.parse(opts.firstAt) : TIME_START + Math.floor(rnd() * (CRAWL_END - TIME_START - 86400e3));
  const last = opts.lastAt ? Date.parse(opts.lastAt) : Math.min(CRAWL_END, first + Math.floor(rnd() * rnd() * 120 * 86400e3));
  const count = opts.count ?? (first === last ? 1 : int(1, 40));
  const f = {
    id, from, to, asset, amount,
    usd: +(asset === 'ETH' ? amount * ETH_PRICE : amount).toFixed(2),
    count, firstAt: iso(first), lastAt: iso(last),
    txs: Array.from({ length: Math.min(3, count) }, () => '0x' + hex(64)),
  };
  flows.set(id, f);
  return f;
}

// ---------- planted scenarios (hashes are readable on purpose) ----------
// P = queried address, M/A/B/X/... = intermediates, F = flagged endpoint.
const plantedHash = (prefix, n) => '0x' + prefix + n.toString(16).padStart(40 - prefix.length, '0');
const P = {}; // name -> hash
let plantedCounter = 0;
function planted(name, props = {}) {
  const prefix = props.flagged ? 'bad0' : props.control ? 'c0de' : 'feed';
  const hash = plantedHash(prefix, ++plantedCounter);
  addAddress(hash, { tags: ['synthetic-planted'], label: `planted ${name}`, expanded: true, ...props });
  P[name] = hash;
  return hash;
}
const F = (name, extra = {}) => planted(name, { flagged: true, hop: 0, ...extra });

// Hubs first, so planted scenarios can use them.
const hubs = [];
for (let i = 0; i < N_HUBS; i++) {
  const reason = i < 10 ? 'exchange-label' : i < 18 ? 'contract' : 'high-activity';
  const label = reason === 'exchange-label' ? `Synthetic Exchange ${i + 1} Hot Wallet` : reason === 'contract' ? `Synthetic Router ${i - 9}` : null;
  const a = addAddress(randomHash(), {
    hub: true, hubReason: reason, isContract: reason === 'contract', label, truncated: true,
    txCount: int(50000, 5000000), tokenTransferCount: int(20000, 2000000), tags: reason === 'exchange-label' ? ['Exchange'] : [],
  });
  hubs.push(a.hash);
}
const HUB_A = hubs[0];
const HUB_B = hubs[1];

// S1: one hop, two parallel flows in different assets. F1 also touches the dirty region,
// which must not create longer paths through it (flagged nodes are endpoints only).
planted('P1'); F('F1');
addFlow(P.P1, P.F1, 'ETH', { firstAt: '2025-01-10T10:00:00Z', lastAt: '2025-02-01T10:00:00Z', amount: 12.5, count: 3 });
addFlow(P.P1, P.F1, 'USDT', { firstAt: '2025-03-01T10:00:00Z', lastAt: '2025-03-05T10:00:00Z', amount: 25000, count: 2 });

// S2: two hops, received from flagged, in time order; three parallel flows on the second hop.
planted('P2'); planted('M2'); F('F2');
addFlow(P.F2, P.M2, 'USDC', { firstAt: '2024-03-01T00:00:00Z', lastAt: '2024-03-02T00:00:00Z', amount: 50000, count: 2 });
addFlow(P.M2, P.P2, 'ETH', { firstAt: '2024-03-05T00:00:00Z', lastAt: '2024-04-01T00:00:00Z', amount: 9.75, count: 4 });
addFlow(P.M2, P.P2, 'DAI', { firstAt: '2024-03-06T00:00:00Z', lastAt: '2024-03-06T00:00:00Z', amount: 1200, count: 1 });
addFlow(P.M2, P.P2, 'USDC', { firstAt: '2024-03-07T00:00:00Z', lastAt: '2024-03-08T00:00:00Z', amount: 30000, count: 2 });

// S3: two hops, received from flagged, but the second hop happened before the first.
planted('P3'); planted('M3'); F('F3');
addFlow(P.F3, P.M3, 'ETH', { firstAt: '2025-06-01T00:00:00Z', lastAt: '2025-06-10T00:00:00Z', amount: 40, count: 2 });
addFlow(P.M3, P.P3, 'ETH', { firstAt: '2024-01-01T00:00:00Z', lastAt: '2024-02-01T00:00:00Z', amount: 39, count: 3 });

// S4: three hops sent to flagged, plus a two-hop shortcut through a hub that must be ignored.
planted('P4'); planted('A4'); planted('B4'); F('F4');
addFlow(P.P4, P.A4, 'ETH', { firstAt: '2024-05-01T00:00:00Z', lastAt: '2024-05-01T00:00:00Z', amount: 5, count: 1 });
addFlow(P.A4, P.B4, 'ETH', { firstAt: '2024-05-03T00:00:00Z', lastAt: '2024-05-03T00:00:00Z', amount: 2, count: 1 });
addFlow(P.A4, P.B4, 'DAI', { firstAt: '2024-05-04T00:00:00Z', lastAt: '2024-05-04T00:00:00Z', amount: 8000, count: 1 });
addFlow(P.B4, P.F4, 'USDT', { firstAt: '2024-05-10T00:00:00Z', lastAt: '2024-05-12T00:00:00Z', amount: 14000, count: 2 });
addFlow(P.P4, HUB_A, 'ETH', { firstAt: '2024-04-01T00:00:00Z', lastAt: '2024-04-02T00:00:00Z', amount: 1, count: 1 });
addFlow(HUB_A, P.F4, 'ETH', { firstAt: '2024-04-03T00:00:00Z', lastAt: '2024-04-03T00:00:00Z', amount: 1, count: 1 });

// S5: directions differ. Received 1 hop from F5a; sent 2 hops to F5b.
planted('P5'); planted('X5'); F('F5a'); F('F5b');
addFlow(P.F5a, P.P5, 'ETH', { firstAt: '2025-02-01T00:00:00Z', lastAt: '2025-02-01T00:00:00Z', amount: 3, count: 1 });
addFlow(P.P5, P.X5, 'USDC', { firstAt: '2025-02-02T00:00:00Z', lastAt: '2025-02-02T00:00:00Z', amount: 9000, count: 1 });
addFlow(P.X5, P.F5b, 'USDC', { firstAt: '2025-02-03T00:00:00Z', lastAt: '2025-02-03T00:00:00Z', amount: 8900, count: 1 });

// S6: mixed directions: P6 sent to Y6, and F6 also sent to Y6. Connected, but not a flow of funds.
planted('P6'); planted('Y6'); F('F6');
addFlow(P.P6, P.Y6, 'ETH', { firstAt: '2025-04-01T00:00:00Z', lastAt: '2025-04-01T00:00:00Z', amount: 2, count: 1 });
addFlow(P.F6, P.Y6, 'ETH', { firstAt: '2025-04-02T00:00:00Z', lastAt: '2025-04-02T00:00:00Z', amount: 2, count: 1 });

// S7: a flagged address that is also a hub (a sanctioned contract). Endpoints may be hubs.
planted('P7'); F('F7', { hub: true, hubReason: 'contract', isContract: true, label: 'planted F7 (flagged hub contract)', truncated: true, txCount: 900000 });
addFlow(P.P7, P.F7, 'ETH', { firstAt: '2024-08-01T00:00:00Z', lastAt: '2024-08-01T00:00:00Z', amount: 10, count: 1 });
hubs.push(P.F7); // wired into the regions like the other hubs

// S8: the only route goes through a hub, so there is no path at all.
planted('P8');
addFlow(P.P8, HUB_B, 'ETH', { firstAt: '2025-01-01T00:00:00Z', lastAt: '2025-01-02T00:00:00Z', amount: 4, count: 2 });

// S9: k ordering: 1, 2 and 3 hop routes to three different flagged addresses. The 1-hop pair
// has flows both ways (ETH and USDT out, DAI back in).
planted('P9'); F('F9a'); planted('Z9'); F('F9b'); planted('W9'); planted('V9'); F('F9c');
addFlow(P.P9, P.F9a, 'ETH', { firstAt: '2024-09-01T00:00:00Z', lastAt: '2024-09-03T00:00:00Z', amount: 1.5, count: 2 });
addFlow(P.P9, P.F9a, 'USDT', { firstAt: '2024-09-04T00:00:00Z', lastAt: '2024-09-04T00:00:00Z', amount: 700, count: 1 });
addFlow(P.F9a, P.P9, 'DAI', { firstAt: '2024-09-10T00:00:00Z', lastAt: '2024-09-10T00:00:00Z', amount: 650, count: 1 });
addFlow(P.P9, P.Z9, 'ETH', { firstAt: '2024-10-01T00:00:00Z', lastAt: '2024-10-01T00:00:00Z', amount: 2, count: 1 });
addFlow(P.Z9, P.F9b, 'ETH', { firstAt: '2024-10-02T00:00:00Z', lastAt: '2024-10-02T00:00:00Z', amount: 2, count: 1 });
addFlow(P.P9, P.W9, 'USDC', { firstAt: '2024-11-01T00:00:00Z', lastAt: '2024-11-01T00:00:00Z', amount: 5000, count: 1 });
addFlow(P.W9, P.V9, 'USDC', { firstAt: '2024-11-02T00:00:00Z', lastAt: '2024-11-02T00:00:00Z', amount: 5000, count: 1 });
addFlow(P.V9, P.F9c, 'USDC', { firstAt: '2024-11-03T00:00:00Z', lastAt: '2024-11-03T00:00:00Z', amount: 5000, count: 1 });

// S10: a 5-hop chain: nothing within 4 hops, one path within 5.
planted('P10'); planted('L1'); planted('L2'); planted('L3'); planted('L4'); F('F10');
const chain = [P.P10, P.L1, P.L2, P.L3, P.L4, P.F10];
for (let i = 0; i < chain.length - 1; i++) {
  addFlow(chain[i], chain[i + 1], 'ETH', { firstAt: iso(Date.parse('2025-05-01T00:00:00Z') + i * 86400e3), lastAt: iso(Date.parse('2025-05-01T00:00:00Z') + i * 86400e3), amount: 1, count: 1 });
}

// S11: the shortest route (2 hops) is out of time order; a longer one (3 hops) is in order.
planted('P11'); planted('X11'); planted('Y11'); planted('Z11'); F('F11');
addFlow(P.P11, P.X11, 'ETH', { firstAt: '2025-03-01T00:00:00Z', lastAt: '2025-03-01T00:00:00Z', amount: 3, count: 1 });
addFlow(P.X11, P.F11, 'ETH', { firstAt: '2025-01-01T00:00:00Z', lastAt: '2025-01-01T00:00:00Z', amount: 3, count: 1 });
addFlow(P.P11, P.Y11, 'USDT', { firstAt: '2025-01-01T00:00:00Z', lastAt: '2025-01-01T00:00:00Z', amount: 9000, count: 1 });
addFlow(P.Y11, P.Z11, 'USDT', { firstAt: '2025-01-05T00:00:00Z', lastAt: '2025-01-05T00:00:00Z', amount: 9000, count: 1 });
addFlow(P.Z11, P.F11, 'USDT', { firstAt: '2025-01-09T00:00:00Z', lastAt: '2025-01-09T00:00:00Z', amount: 9000, count: 1 });

const plantedFlagged = Object.keys(P).filter((n) => addresses.get(P[n]).flagged).map((n) => P[n]);

// ---------- random regions ----------
const nControls = N_CONTROLS;
const remaining = N_ADDRESSES - addresses.size - nControls;
const nDirty = Math.round(remaining * 0.52);
const nClean = remaining - nDirty;
const dirty = Array.from({ length: nDirty }, () => addAddress(randomHash()).hash);
const clean = Array.from({ length: nClean }, () => addAddress(randomHash()).hash);
const controls = [];
for (let i = 0; i < nControls; i++) {
  const h = plantedHash('c0de', ++plantedCounter);
  addAddress(h, { control: true, tags: ['synthetic-control'], label: `control C${i + 1}`, expanded: true });
  controls.push(h);
  P[`C${i + 1}`] = h;
}
// random flagged addresses live in the dirty region only
const nRandomFlagged = N_FLAGGED - plantedFlagged.length;
const shuffledDirty = [...dirty].sort(() => rnd() - 0.5);
for (let i = 0; i < nRandomFlagged; i++) {
  const a = addresses.get(shuffledDirty[i]);
  a.flagged = true; a.hop = 0; a.expanded = true; a.label = `Synthetic sanctioned #${i + 1}`; a.tags = ['OFAC (synthetic)'];
}
// a few non-hub contracts
for (const h of dirty.concat(clean)) if (rnd() < 0.03 && !addresses.get(h).flagged) addresses.get(h).isContract = true;

const randomAsset = () => { const r = rnd(); return r < 0.5 ? 'ETH' : r < 0.75 ? 'USDT' : r < 0.9 ? 'USDC' : 'DAI'; };
function randomFlowsIn(region, n) {
  let made = 0;
  while (made < n) {
    const a = skewedPick(region), b = rnd() < 0.5 ? pick(region) : skewedPick(region, 1.6);
    if (a === b) continue;
    const [from, to] = rnd() < 0.5 ? [a, b] : [b, a];
    const asset = randomAsset();
    if (!addFlow(from, to, asset)) continue;
    made++;
    if (rnd() < 0.15) { const other = ASSETS.find((x) => x !== asset && rnd() < 0.5); if (other && addFlow(from, to, other)) made++; } // parallel asset
    if (rnd() < 0.08 && addFlow(to, from, randomAsset())) made++; // flow back
  }
}

const plantedFlows = flows.size;
const hubFlowBudget = Math.round((N_FLOWS - plantedFlows) * 0.42);
const dirtyBudget = Math.round((N_FLOWS - plantedFlows) * 0.32);
const cleanBudget = N_FLOWS - plantedFlows - hubFlowBudget - dirtyBudget;

// Wire planted flagged endpoints F1/F2/F4 into the dirty region (they stay endpoints).
for (const name of ['F1', 'F2', 'F4']) for (let i = 0; i < 3; i++) addFlow(P[name], pick(dirty), randomAsset());

// Controls: flows to clean addresses and hubs only.
for (const c of controls) {
  for (let i = 0; i < 4; i++) {
    const other = pick(clean);
    if (rnd() < 0.5) addFlow(c, other, randomAsset()); else addFlow(other, c, randomAsset());
  }
  addFlow(c, pick(hubs.slice(0, N_HUBS)), 'ETH'); // never F7, which is flagged
}
// make sure every control has at least one flow in each direction with the clean region
for (const c of controls) { addFlow(c, pick(clean), 'USDT'); addFlow(pick(clean), c, 'ETH'); }

// Hubs: each hub links to many addresses in both regions (degree is skewed per hub).
{
  let made = 0;
  const weights = hubs.map((_, i) => 1 / (i + 1) + 0.15);
  const wsum = weights.reduce((x, y) => x + y, 0);
  while (made < hubFlowBudget) {
    let r = rnd() * wsum, hi = 0;
    while ((r -= weights[hi]) > 0) hi++;
    const hub = hubs[Math.min(hi, hubs.length - 1)];
    // A flagged hub (F7) is an endpoint, so it must never touch the clean region:
    // a clean address next to it would give the controls a hub-free route.
    const region = addresses.get(hub).flagged ? dirty : rnd() < 0.5 ? dirty : clean;
    const other = rnd() < 0.03 ? pick(hubs) : pick(region);
    if (other === hub) continue;
    const [from, to] = rnd() < 0.5 ? [hub, other] : [other, hub];
    if (addFlow(from, to, randomAsset())) made++;
  }
}
randomFlowsIn(dirty, dirtyBudget);
randomFlowsIn(clean, cleanBudget);
// No address may be left without a flow.
const degree = new Map();
for (const f of flows.values()) { degree.set(f.from, (degree.get(f.from) ?? 0) + 1); degree.set(f.to, (degree.get(f.to) ?? 0) + 1); }
for (const h of dirty) if (!degree.has(h)) addFlow(h, pick(dirty.filter((x) => x !== h)), randomAsset());
for (const h of clean) if (!degree.has(h)) addFlow(pick(clean.filter((x) => x !== h)), h, randomAsset());

// ---------- crawl distance ("hop") by BFS from flagged, not expanding hubs ----------
const adj = new Map();
for (const f of flows.values()) {
  (adj.get(f.from) ?? adj.set(f.from, new Set()).get(f.from)).add(f.to);
  (adj.get(f.to) ?? adj.set(f.to, new Set()).get(f.to)).add(f.from);
}
let frontier = [...addresses.values()].filter((a) => a.flagged).map((a) => a.hash);
for (let d = 1; d <= 2; d++) {
  const next = [];
  for (const h of frontier) {
    if (addresses.get(h).hub && !addresses.get(h).flagged) continue;
    for (const n of adj.get(h) ?? []) {
      const a = addresses.get(n);
      if (a.hop === null && !a.control) { a.hop = d; next.push(n); if (d === 1) a.expanded = true; }
    }
  }
  frontier = next;
}
for (const a of addresses.values()) if (!a.expanded && rnd() < 0.3) { a.isContract = null; }

// S12: five equally short (2-hop) routes from P12 to F12, added after every random
// choice above so the rest of the graph is unchanged. Sent, in time order: A12
// (smallest hop 1,000 USD), B12 (9,000; total 18,000), C12 and D12 (9,000; total
// 29,000; the same amounts, so address order decides: C12 sorts first). E12
// carries 100,000 on both hops but its second hop is a month before its first.
// The strongest in-order route is C12, of 4; ignoring dates it is E12, of 5.
planted('P12', { hop: 2 }); F('F12');
for (const x of ['A12', 'B12', 'C12', 'D12', 'E12']) planted(x, { hop: 1 });
const s12 = (x, outUsd, inUsd, out = '2025-07-01', inn = '2025-07-05') => {
  addFlow(P.P12, P[x], 'USDT', { firstAt: `${out}T00:00:00Z`, lastAt: `${out}T00:00:00Z`, amount: outUsd, count: 1 });
  addFlow(P[x], P.F12, 'USDT', { firstAt: `${inn}T00:00:00Z`, lastAt: `${inn}T00:00:00Z`, amount: inUsd, count: 1 });
};
s12('A12', 1000, 50000);
s12('B12', 9000, 9000);
s12('C12', 20000, 9000);
s12('D12', 20000, 9000);
s12('E12', 100000, 100000, '2025-08-01', '2025-07-01');

// ---------- snapshot ----------
const addrList = [...addresses.values()];
const flowList = [...flows.values()];
const snapshot = {
  meta: {
    schemaVersion: 1,
    generatedAt: '2026-11-30T00:00:00Z',
    chain: 'ethereum-mainnet',
    synthetic: true,
    seed: SEED,
    sanctions: { source: 'Synthetic test list (not real data)', listUrl: 'about:blank', listUpdatedAt: '2026-11-29', count: N_FLAGGED },
    transactions: { source: 'synthetic', baseUrl: 'about:blank' },
    ethPriceUsd: ETH_PRICE,
    latestBlock: 21000000,
    rules: {
      minEth: 0.05, minStable: 100,
      tokens: {
        USDT: { address: '0xdac17f958d2ee523a2206206994597c13d831ec7', decimals: 6 },
        USDC: { address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 },
        DAI: { address: '0x6b175474e89094c44da98b954eedeac495271d0f', decimals: 18 },
      },
      topCounterparties: 15, hubTransferThreshold: 2000, rounds: 2, maxHop1Expansions: 600, seedMaxRowsPerStream: 10000,
    },
    counts: {
      addresses: addrList.length,
      flows: flowList.length,
      flagged: addrList.filter((a) => a.flagged).length,
      hubs: addrList.filter((a) => a.hub).length,
      expanded: addrList.filter((a) => a.expanded).length,
      controls: addrList.filter((a) => a.control).length,
    },
    limitations: ['This is synthetic test data generated by tools/make-synthetic.mjs. No address in it is real.'],
  },
  addresses: addrList,
  flows: flowList,
};

// ---------- expected answers for the planted scenarios ----------
// Each path is listed from the queried address to the flagged address.
const n = (...names) => names.map((x) => P[x]);
const expected = {
  seed: SEED,
  hashes: P,
  hubs: { HUB_A, HUB_B },
  cases: [
    { name: 'S1 one hop, parallel assets', address: P.P1, direction: 'either', k: 3, paths: [{ nodes: n('P1', 'F1'), flowsPerHop: [2] }] },
    { name: 'S1 sent', address: P.P1, direction: 'sent', k: 3, paths: [{ nodes: n('P1', 'F1'), timeOrdered: true }] },
    { name: 'S1 received', address: P.P1, direction: 'received', k: 3, paths: [] },
    { name: 'S2 two hops received, in time order', address: P.P2, direction: 'either', k: 3, paths: [{ nodes: n('P2', 'M2', 'F2'), flowsPerHop: [3, 1] }] },
    { name: 'S2 received', address: P.P2, direction: 'received', k: 3, paths: [{ nodes: n('P2', 'M2', 'F2'), timeOrdered: true }] },
    { name: 'S2 sent', address: P.P2, direction: 'sent', k: 3, paths: [] },
    { name: 'S3 two hops received, out of time order', address: P.P3, direction: 'received', k: 3, paths: [{ nodes: n('P3', 'M3', 'F3'), timeOrdered: false }] },
    { name: 'S4 three hops, hub shortcut ignored', address: P.P4, direction: 'either', k: 3, paths: [{ nodes: n('P4', 'A4', 'B4', 'F4'), flowsPerHop: [1, 2, 1] }] },
    { name: 'S4 sent', address: P.P4, direction: 'sent', k: 3, paths: [{ nodes: n('P4', 'A4', 'B4', 'F4'), timeOrdered: true }] },
    { name: 'S4 received', address: P.P4, direction: 'received', k: 3, paths: [] },
    { name: 'S5 either, k=1', address: P.P5, direction: 'either', k: 1, paths: [{ nodes: n('P5', 'F5a') }] },
    { name: 'S5 either, k=3', address: P.P5, direction: 'either', k: 3, paths: [{ nodes: n('P5', 'F5a') }, { nodes: n('P5', 'X5', 'F5b') }] },
    { name: 'S5 received', address: P.P5, direction: 'received', k: 3, paths: [{ nodes: n('P5', 'F5a'), timeOrdered: true }] },
    { name: 'S5 sent', address: P.P5, direction: 'sent', k: 3, paths: [{ nodes: n('P5', 'X5', 'F5b'), timeOrdered: true }] },
    { name: 'S6 mixed directions, either', address: P.P6, direction: 'either', k: 3, paths: [{ nodes: n('P6', 'Y6', 'F6'), timeOrdered: null }] },
    { name: 'S6 sent', address: P.P6, direction: 'sent', k: 3, paths: [] },
    { name: 'S6 received', address: P.P6, direction: 'received', k: 3, paths: [] },
    { name: 'S7 flagged hub as endpoint', address: P.P7, direction: 'either', k: 3, paths: [{ nodes: n('P7', 'F7') }] },
    { name: 'S8 only route through a hub', address: P.P8, direction: 'either', k: 3, paths: [] },
    { name: 'S9 k=3 ordering', address: P.P9, direction: 'either', k: 3, paths: [{ nodes: n('P9', 'F9a'), flowsPerHop: [3] }, { nodes: n('P9', 'Z9', 'F9b') }, { nodes: n('P9', 'W9', 'V9', 'F9c') }] },
    { name: 'S9 k=1', address: P.P9, direction: 'either', k: 1, paths: [{ nodes: n('P9', 'F9a') }] },
    { name: 'S9 sent', address: P.P9, direction: 'sent', k: 3, paths: [{ nodes: n('P9', 'F9a'), flowsPerHop: [2] }, { nodes: n('P9', 'Z9', 'F9b') }, { nodes: n('P9', 'W9', 'V9', 'F9c') }] },
    { name: 'S9 received', address: P.P9, direction: 'received', k: 3, paths: [{ nodes: n('P9', 'F9a'), flowsPerHop: [1] }] },
    { name: 'S10 five hops, maxHops 4', address: P.P10, direction: 'either', k: 3, maxHops: 4, paths: [] },
    { name: 'S10 five hops, maxHops 5', address: P.P10, direction: 'either', k: 3, maxHops: 5, paths: [{ nodes: n('P10', 'L1', 'L2', 'L3', 'L4', 'F10'), timeOrdered: true }] },
    { name: 'S11 shortest route is out of time order (flagged, not dropped)', address: P.P11, direction: 'sent', k: 3, paths: [{ nodes: n('P11', 'X11', 'F11'), timeOrdered: false }] },
    { name: 'S11 requireTimeOrder finds the longer in-order route', address: P.P11, direction: 'sent', k: 3, requireTimeOrder: true, paths: [{ nodes: n('P11', 'Y11', 'Z11', 'F11'), timeOrdered: true }] },
    { name: 'S3 requireTimeOrder: no in-order route', address: P.P3, direction: 'received', k: 3, requireTimeOrder: true, paths: [] },
    { name: 'S2 requireTimeOrder keeps the in-order route', address: P.P2, direction: 'received', k: 3, requireTimeOrder: true, paths: [{ nodes: n('P2', 'M2', 'F2'), timeOrdered: true }] },
    { name: 'S12 requireTimeOrder: the strongest of 4 equally short in-order routes (smallest hop, then total, then address order)', address: P.P12, direction: 'sent', k: 3, requireTimeOrder: true, paths: [{ nodes: n('P12', 'C12', 'F12'), timeOrdered: true, equalRoutes: 4, bottleneckUsd: 9000 }] },
    { name: 'S12 sent: the strongest of 5 equally short routes, dates not considered', address: P.P12, direction: 'sent', k: 3, paths: [{ nodes: n('P12', 'E12', 'F12'), timeOrdered: false, equalRoutes: 5, bottleneckUsd: 100000 }] },
    { name: 'S12 either: the strongest of 5', address: P.P12, direction: 'either', k: 3, paths: [{ nodes: n('P12', 'E12', 'F12'), equalRoutes: 5 }] },
    { name: 'S12 received', address: P.P12, direction: 'received', k: 3, paths: [] },
    { name: 'S1 one route only: equalRoutes is 1', address: P.P1, direction: 'either', k: 3, paths: [{ nodes: n('P1', 'F1'), equalRoutes: 1 }] },
    ...controls.flatMap((c, i) => ['either', 'sent', 'received'].map((d) => ({ name: `control C${i + 1} ${d}`, address: c, direction: d, k: 3, paths: [] }))),
  ],
  // Addresses from which at least one path exists but whose answers are not pinned:
  // used to check the hub rule on real search output.
  probes: [HUB_A, P.F7, ...dirty.slice(0, 40)],
};

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'synthetic-snapshot.json'), JSON.stringify(snapshot));
writeFileSync(join(outDir, 'synthetic-expected.json'), JSON.stringify(expected, null, 2));
console.log(`wrote ${join(outDir, 'synthetic-snapshot.json')}`);
console.log(JSON.stringify(snapshot.meta.counts), `parallel pairs: ${countParallel(flowList)}`);

function countParallel(list) {
  const pairs = new Map();
  for (const f of list) { const k = f.from < f.to ? f.from + f.to : f.to + f.from; pairs.set(k, (pairs.get(k) ?? 0) + 1); }
  return [...pairs.values()].filter((c) => c > 1).length;
}

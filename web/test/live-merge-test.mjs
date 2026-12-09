#!/usr/bin/env node
// Live lookup end to end without a browser: the fixture API (tools/serve.mjs,
// on a real port, through Node's fetch) -> readAddress -> buildMergePayload ->
// GraphStore.liveMerge (the Cypher, on the same WASM engine as the page) ->
// the path search. Then checks the enlarged graph against the reference
// breadth-first search of test/suite.js.
//   node test/live-merge-test.mjs

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GraphStore } from '../src/graph-store.js';
import * as Q from '../src/queries.js';
import * as L from '../src/live-logic.js';
import { BlockscoutClient, readAddress } from '../src/live-lookup.js';
import { startFixtureApi } from '../tools/serve.mjs';
import { indexSnapshot, referenceDistances } from './suite.js';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const relate = await import(pathToFileURL(join(web, 'vendor', 'relate', 'relate.js')).href);
relate.initSync({ module: readFileSync(join(web, 'vendor', 'relate', 'relate_bg.wasm')) });
const snapshot = JSON.parse(readFileSync(join(web, 'test-data', 'synthetic-snapshot.json'), 'utf8'));
const fx = JSON.parse(readFileSync(join(web, 'test-data', 'live-fixtures.json'), 'utf8')).expect;
const store = new GraphStore(relate);
store.load(snapshot);
const R = L.rulesFromMeta(snapshot.meta);
const api = await startFixtureApi();

const results = [];
const record = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  ' + detail : ''}`); };
const step = async (name, fn) => { try { await fn(); } catch (e) { record(name, false, `threw: ${e?.stack ?? e}`); } };
const q = (s, p = null) => store.query(s, p).rows;
const stats = () => store.stats();
const at = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const round = async (hashes, { expandHubs }) => {
  const client = new BlockscoutClient({ base: api.url, intervalMs: 0 });
  const reads = [];
  for (const h of hashes) reads.push(await readAddress(client, h, R, { expandHubs }));
  return { reads, payload: L.buildMergePayload(reads, { at: at() }), requests: client.requests };
};
const nodes = (r) => r.paths[0]?.nodes.map((n) => n.hash);
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const roleMismatches = () => q(`MATCH (a:Address)
WHERE (a:Flagged) <> a.flagged OR (a:Hub) <> a.hub OR (a:Transit) <> (NOT a.flagged AND NOT a.hub)
RETURN count(a) AS n`)[0].n;

const s0 = stats();

await step('NEW1', async () => {
  const e = fx.NEW1;
  const { reads, payload, requests } = await round([e.hash], { expandHubs: true });
  record(`NEW1: ${requests} requests (profile, counters, 1 ETH page, 2 USDT pages, USDC, DAI)`, requests === e.requests, requests);
  const m = store.liveMerge(payload);
  record('NEW1: merge reports 3 new addresses and 4 new flows', m.nodesCreated === 3 && m.flowsCreated === 4 && m.flowsReplaced === 0 && m.flowsKept === 0, JSON.stringify({ n: m.nodesCreated, c: m.flowsCreated, r: m.flowsReplaced, k: m.flowsKept }));
  const s = stats();
  record('NEW1: stats grow by exactly 3 addresses and 4 flows, and count them as live', s.addresses === s0.addresses + 3 && s.flows === s0.flows + 4 && s.liveAdded === 3 && s.liveFlowsAdded === 4 && s.liveLookedUp === 1);
  const flows = Object.fromEntries(q('MATCH ()-[s:SENT]->() WHERE s.id IN $ids RETURN s.id AS id, s.amount AS amount, s.count AS count, s.live AS live, s.liveAt AS liveAt', { ids: Object.keys(e.flows) }).map((r) => [r.id, r]));
  record('NEW1: each flow combined as the crawler does (amount, count) and marked live with its fetch time',
    Object.entries(e.flows).every(([id, w]) => flows[id] && Math.abs(flows[id].amount - w.amount) < 1e-9 && flows[id].count === w.count && flows[id].live === true && flows[id].liveAt === payload.at), JSON.stringify(flows));
  const absent = e.absent.filter((h) => store.findAddress(h).found);
  record('NEW1: failed, self, creation, dust, spam-token and under-100 stablecoin transfers left nothing behind', absent.length === 0, absent.join());
  const a = store.findAddress(e.hash).address;
  record('NEW1: the address is expanded, truncated (USDT cap hit), live, read live, an ordinary address', a.expanded && a.truncated && a.live && a.liveLookedUp && a.liveAdded && !a.hub && a.txCount === 40 && a.tokenTransferCount === 12, JSON.stringify(a));
  const hiddenRows = e.hiddenFor.map((h) => q('MATCH (a:Address {hash: $h}) RETURN a.tags AS tags, a.label AS label', { h })[0]);
  record('NEW1: the looked-up address and its counterparties store no tags and no non-hub name, although the fixture API served them (label policy)', hiddenRows.length === 3 && hiddenRows.every((r) => r && eq(r.tags, []) && r.label === null), JSON.stringify(hiddenRows));
  const dump = JSON.stringify(q('MATCH (a:Address) RETURN a {.*} AS a'));
  record('NEW1: none of the served names or tags is anywhere in the graph', e.hiddenText.every((t) => !dump.includes(t)), e.hiddenText.filter((t) => dump.includes(t)).join());
  const r = store.pathsToFlagged(e.hash, { direction: 'either', maxHops: 4, k: 3 });
  record('NEW1: path found, 2 hops, NEW1 > P1 > F1', r.paths.length === 1 && eq(nodes(r), e.path), JSON.stringify(nodes(r)));
  const r2 = store.pathsToFlagged(e.hash, { direction: 'sent', maxHops: 4, k: 3 });
  record('NEW1: also with direction "sent" (NEW1 sent ETH to P1, P1 sent to F1)', eq(nodes(r2), e.path));
  const again = store.liveMerge(L.buildMergePayload(reads, { at: at() }));
  const s2 = stats();
  record('NEW1: merging the same data again adds nothing (MERGE, no duplicate flow ids)', again.nodesCreated === 0 && again.flowsCreated === 0 && again.flowsKept === 4 && s2.addresses === s.addresses && s2.flows === s.flows);
});

await step('E', async () => {
  const e = fx.E;
  const before = store.findAddress(e.hash);
  const labelsBefore = q('MATCH (a:Address {hash: $h}) RETURN labels(a) AS l', { h: e.hash })[0].l;
  const s1 = stats();
  const { payload, requests } = await round([e.hash], { expandHubs: true });
  const m = store.liveMerge(payload);
  record(`E (in the snapshot, not expanded): ${requests} requests; 1 new flow, 1 replaced, 1 kept; 1 new address`, requests === e.requests && m.flowsCreated === 1 && m.flowsReplaced === 1 && m.flowsKept === 1 && m.nodesCreated === 1, JSON.stringify(m.centers));
  const ids = q('MATCH ()-[s:SENT]->() WHERE s.id IN $ids RETURN s.id AS id, count(*) AS n, collect(s {.amount, .count, .live, .liveReplaced})[0] AS s', { ids: [e.kept.id, e.replaced.id, e.added.id] });
  const by = Object.fromEntries(ids.map((r) => [r.id, r]));
  record('E: no flow id is duplicated', ids.length === 3 && ids.every((r) => r.n === 1), JSON.stringify(ids));
  record('E: a snapshot flow with the same number of transfers is left exactly as it was', by[e.kept.id].s.amount === e.kept.amount && by[e.kept.id].s.count === e.kept.count && !by[e.kept.id].s.live);
  record('E: a snapshot flow the live read saw more transfers of is replaced and marked (merge_flow)', by[e.replaced.id].s.count === e.replaced.count && Math.abs(by[e.replaced.id].s.amount - e.replaced.amount) < 1e-9 && by[e.replaced.id].s.liveReplaced === true);
  const a = store.findAddress(e.hash).address;
  const labels = q('MATCH (a:Address {hash: $h}) RETURN labels(a) AS l', { h: e.hash })[0].l.sort();
  record('E: counters make it a hub (very active); it was read anyway; :Transit became :Hub', before.address.hub === false && eq(labelsBefore.sort(), ['Address', 'Transit']) && a.hub && a.hubReason === 'high-activity' && a.expanded && a.liveLookedUp && !a.liveAdded && eq(labels, ['Address', 'Hub']), JSON.stringify(labels));
  const s2 = stats();
  record('E: stats: +1 address, +1 flow, one more hub', s2.addresses === s1.addresses + 1 && s2.flows === s1.flows + 1 && s2.hubs === s1.hubs + 1 && s2.liveFlowsReplaced === 1);
  record('E: its other snapshot flows are untouched', before.sentFlows + before.receivedFlows + 1 === store.findAddress(e.hash).sentFlows + store.findAddress(e.hash).receivedFlows);
});

await step('rollback', async () => {
  const s1 = stats();
  const bad = { at: at(), centers: [{ hash: '0xcafe0000000000000000000000000000000000ff', profiled: true, isContract: false, label: 'Half', tags: [], txCount: 1, tokenTransferCount: 0, hub: false, hubReason: null, expanded: true, truncated: false }],
    nodes: [{ hash: '0xcafe0000000000000000000000000000000000fe', isContract: false, label: null, tags: [], hub: false, hubReason: null }],
    flows: [{ id: 'x', from: '0xcafe0000000000000000000000000000000000ff', to: '0xcafe0000000000000000000000000000000000fd', asset: 'ETH', amount: 1, usd: 1, count: 1, firstAt: '2025-01-01T00:00:00Z', lastAt: '2025-01-01T00:00:00Z', txs: [] }] };
  let err = null;
  try { store.liveMerge(bad); } catch (e) { err = e; }
  const s2 = stats();
  record('a merge that fails part-way (a flow whose address is missing) rolls back: nothing of it is in the graph', !!err && s2.addresses === s1.addresses && s2.flows === s1.flows && !store.findAddress('0xcafe0000000000000000000000000000000000ff').found && !store.findAddress('0xcafe0000000000000000000000000000000000fe').found, err?.message);
});

await step('NEW2 and one step further', async () => {
  const e = fx.NEW2;
  const r1 = await round([e.hash], { expandHubs: true });
  store.liveMerge(r1.payload);
  record(`NEW2: ${r1.requests} requests; 15 counterparties kept of 19`, r1.requests === e.requests && r1.reads[0].result.top.length === 15 && e.dropped.every((h) => !store.findAddress(h).found));
  const none = store.pathsToFlagged(e.hash, { direction: 'either', maxHops: 4, k: 3 });
  record('NEW2: no path after the first round', none.paths.length === 0);
  const next = q(Q.LIVE_NEXT, { hash: e.hash, limit: 5 }).map((r) => r.hash);
  record('NEW2: "one step further" picks the 5 largest counterparties that are not hubs and not yet read', eq(next, e.candidates) && e.notCandidates.every((h) => !next.includes(h)), JSON.stringify(next));
  const r2 = await round(next, { expandHubs: false });
  const m = store.liveMerge(r2.payload);
  record(`NEW2: one step further took ${r2.requests} requests (a hub candidate stops after its counters)`, r2.requests === e.furtherRequests && r2.requests <= 5 * (2 + R.ethPages + R.tokens.length * R.tokenPages), r2.requests);
  const hub = store.findAddress(e.hubCandidate).address;
  record('NEW2: the very active candidate is now a :Hub, looked up but not expanded', hub.hub && hub.hubReason === 'high-activity' && !hub.expanded && hub.liveLookedUp, JSON.stringify(hub));
  const r = store.pathsToFlagged(e.hash, { direction: 'either', maxHops: 4, k: 3 });
  const hubNames = e.notCandidates.slice(0, 2).map((h) => store.findAddress(h).address);
  record('NEW2: a hub counterparty keeps its name (an exchange label, a contract name) and stores no tags', hubNames[0].label === 'FixtureRouter' && hubNames[1].label === 'Kraken Deposit 7' && hubNames.every((a) => a.hub && eq(a.tags, [])), JSON.stringify(hubNames.map((a) => [a.label, a.hubReason])));
  record('NEW2: after one step further, a 3-hop path NEW2 > N2b > P1 > F1', eq(nodes(r), e.path), JSON.stringify(nodes(r)));
  record('NEW2: one step further added its candidates\' new counterparties', e.addedByFurther.every((h) => store.findAddress(h).found) && m.nodesCreated === e.addedByFurther.length);
});

await step('whole graph', async () => {
  const policyBreaks = q('MATCH (a:Address) WHERE size(a.tags) > 0 OR (a.label IS NOT NULL AND NOT a.hub) RETURN count(a) AS n')[0].n;
  record('no address in the enlarged graph has a tag or a non-hub name', policyBreaks === 0, policyBreaks);
  record('every address in the enlarged graph has exactly the role labels its properties call for', roleMismatches() === 0);
  // Dump the graph and compare the engine's path search with the reference BFS.
  const addresses = q(`MATCH (a:Address) RETURN a {.hash, .flagged, .hub} AS a`).map((r) => r.a);
  const flows = q('MATCH (a)-[s:SENT]->(b) RETURN s.id AS id, a.hash AS from, b.hash AS to, s.firstAt AS firstAt, s.lastAt AS lastAt').map((r) => r);
  const index = indexSnapshot({ addresses, flows });
  const bad = [];
  for (const h of [fx.NEW1.hash, fx.NEW2.hash, fx.E.hash, fx.P1, ...fx.NEW2.candidates]) {
    for (const d of ['either', 'sent', 'received']) {
      const ref = [...referenceDistances(index, h, d, 4).values()].sort((x, y) => x - y);
      const got = store.pathsToFlagged(h, { direction: d, maxHops: 4, k: 10 });
      if (JSON.stringify(got.paths.map((p) => p.hops)) !== JSON.stringify(ref.slice(0, 10)) || got.reachableFlagged !== ref.length) bad.push(`${h.slice(0, 10)} ${d}: ${got.paths.map((p) => p.hops)} vs ${ref.slice(0, 10)}`);
    }
  }
  record('the path search on the enlarged graph agrees with the reference BFS (live addresses, E, P1, the candidates; all directions)', bad.length === 0, bad.slice(0, 4).join(' | '));
});

api.server.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

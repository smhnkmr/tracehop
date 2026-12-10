// Every Cypher statement the database layer runs, in one place.
// Plain ES module with no dependencies: imported by relate-worker.js (browser)
// and by test/node-test.mjs (Node), so both run exactly the same statements.
//
// Graph model (see ../../SNAPSHOT_FORMAT.md):
//   (:Address {hash, flagged, hop, control, isContract, hub, hubReason, label,
//              tags, expanded, truncated, txCount, tokenTransferCount})
//     -[:SENT {id, asset, amount, usd, count, firstAt, lastAt, txs}]->
//   (:Address)
// Extra labels set at load time, one role per address, used by the path search:
//   :Flagged  on the sanctions list (endpoint of a path, never passed through)
//   :Hub      high-traffic address (endpoint allowed, never passed through)
//   :Transit  everything else: the only kind of node a path may pass through
// A flagged hub has both :Flagged and :Hub.
//
// A live lookup (LIVE_MERGE_* below) adds nodes and relationships during the
// session and marks them: live: true, liveAt (fetch time), and liveAdded (it
// created the node or flow), liveLookedUp (its own transfers or profile were
// read live) or liveReplaced (a flow that live data saw more transfers of).

export const MAX_HOPS_LIMIT = 6;
export const MAX_K = 10;

export const SCHEMA = [
  'CREATE CONSTRAINT address_hash IF NOT EXISTS FOR (a:Address) REQUIRE a.hash IS UNIQUE',
];

/** Labels for one address row: exactly the roles the path search relies on. */
export function roleLabels(a) {
  if (a.flagged) return a.hub ? ['Flagged', 'Hub'] : ['Flagged'];
  return a.hub ? ['Hub'] : ['Transit'];
}

// Explicit property maps are about 2.5x faster than `SET a = row` in this engine.
export const INSERT_ADDRESSES = `UNWIND $rows AS n
CREATE (:Address:$(n.labels) {hash: n.hash, flagged: n.flagged, hop: n.hop, control: n.control,
  isContract: n.isContract, hub: n.hub, hubReason: n.hubReason, label: n.label, tags: n.tags,
  expanded: n.expanded, truncated: n.truncated, txCount: n.txCount, tokenTransferCount: n.tokenTransferCount})`;

// Both endpoints are found through the uniqueness constraint's range index.
export const INSERT_FLOWS = `UNWIND $rows AS r
MATCH (a:Address {hash: r.from})
MATCH (b:Address {hash: r.to})
CREATE (a)-[:SENT {id: r.id, asset: r.asset, amount: r.amount, usd: r.usd, count: r.count,
  firstAt: r.firstAt, lastAt: r.lastAt, txs: r.txs}]->(b)`;

const ADDRESS_FIELDS = '.hash, .flagged, .hop, .control, .isContract, .hub, .hubReason, .label, .tags, .expanded, .truncated, .txCount, .tokenTransferCount, .live, .liveAt, .liveAdded, .liveLookedUp';
const FLOW_FIELDS = '.id, .asset, .amount, .usd, .count, .firstAt, .lastAt, .txs, .live, .liveAt, .liveAdded, .liveReplaced';

export const STATS_ADDRESSES = `MATCH (a:Address)
RETURN count(a) AS addresses,
  count(CASE WHEN a.flagged THEN 1 END) AS flagged,
  count(CASE WHEN a.hub THEN 1 END) AS hubs,
  count(CASE WHEN a.control THEN 1 END) AS controls,
  count(CASE WHEN a.expanded THEN 1 END) AS expanded,
  count(CASE WHEN a.liveAdded THEN 1 END) AS liveAdded,
  count(CASE WHEN a.liveLookedUp THEN 1 END) AS liveLookedUp`;

export const STATS_FLOWS = `MATCH ()-[s:SENT]->()
RETURN s.asset AS asset, count(s) AS flows, sum(s.count) AS transfers, sum(s.amount) AS amount,
  sum(s.usd) AS usd, min(s.firstAt) AS firstAt, max(s.lastAt) AS lastAt,
  count(CASE WHEN s.liveAdded THEN 1 END) AS liveAdded, count(CASE WHEN s.liveReplaced THEN 1 END) AS liveReplaced
ORDER BY asset`;

export const FIND_ADDRESS = `MATCH (a:Address {hash: $hash})
RETURN a {${ADDRESS_FIELDS}} AS address,
  COUNT { (a)-[:SENT]->() } AS sentFlows,
  COUNT { (a)<-[:SENT]-() } AS receivedFlows,
  COUNT { MATCH (a)-[:SENT]-(b) RETURN DISTINCT b } AS counterparties,
  COUNT { MATCH (a)-[:SENT]-(b:Flagged) RETURN DISTINCT b } AS flaggedCounterparties`;

// Prefix of a hash, or a piece of a label. A full scan of :Address; fine at this size
// (about 5 ms for 5,000 addresses), and bounded by LIMIT.
export const SUGGEST = `MATCH (a:Address)
WHERE a.hash STARTS WITH $prefix OR ($text <> '' AND toLower(a.label) CONTAINS $text)
RETURN a {.hash, .flagged, .hub, .label, .control} AS address
ORDER BY address.flagged DESC, address.hash
LIMIT $limit`;

// One address, its counterparties (largest total USD first) and every flow with each.
// Parallel flows (several assets, both directions) are grouped per counterparty.
export const NEIGHBOURHOOD = `MATCH (a:Address {hash: $hash})
OPTIONAL MATCH (a)-[s:SENT]-(b:Address)
WITH a, b, collect(s {${FLOW_FIELDS}, from: startNode(s).hash, to: endNode(s).hash}) AS flows
WITH a, b, flows, reduce(t = 0.0, f IN flows | t + f.usd) AS usd
ORDER BY usd DESC, b.hash
WITH a, collect(CASE WHEN b IS NULL THEN null ELSE {address: b {${ADDRESS_FIELDS}}, flows: flows, usd: usd} END) AS cps
RETURN a {${ADDRESS_FIELDS}} AS center, size(cps) AS counterpartyCount, cps[0..$limit] AS counterparties`;

// ---------------------------------------------------------------- path search

const STEP = {
  either: '-[:SENT]-',
  sent: '-[:SENT]->', // money left the queried address toward the flagged one
  received: '<-[:SENT]-', // money came from the flagged address toward the queried one
};
const HOP_FLOWS = {
  either: `[(u)-[s:SENT]-(v) | s {${FLOW_FIELDS}, from: startNode(s).hash, to: endNode(s).hash}]`,
  sent: `[(u)-[s:SENT]->(v) | s {${FLOW_FIELDS}, from: u.hash, to: v.hash}]`,
  received: `[(u)<-[s:SENT]-(v) | s {${FLOW_FIELDS}, from: v.hash, to: u.hash}]`,
};
// The USD total of one hop, in the allowed direction(s): the same flows as HOP_FLOWS.
const HOP_USD = {
  either: 'reduce(t = 0.0, x IN [(u)-[s:SENT]-(v) | s.usd] | t + x)',
  sent: 'reduce(t = 0.0, x IN [(u)-[s:SENT]->(v) | s.usd] | t + x)',
  received: 'reduce(t = 0.0, x IN [(u)<-[s:SENT]-(v) | s.usd] | t + x)',
};

/**
 * How many paths the search returns per sanctioned address (SHORTEST k). A
 * path here counts each parallel flow on a hop separately, so the number of
 * different routes (address sequences) is at most this. When all of them are
 * equally short there may be more, and the page says "at least".
 */
export const TIED_PATH_CAP = 500;

/**
 * The exposure query. For one address, finds the shortest paths to EACH flagged
 * address within `maxHops`, under the hub rule, keeps the strongest one per
 * flagged address, then keeps the `k` nearest.
 *
 * - `SHORTEST ${TIED_PATH_CAP}` is applied per (start, flagged) pair: up to that
 *   many paths, shortest first. Only the shortest of them are kept, and
 *   paths that differ only in which parallel flow they used are one route
 *   (the same address sequence). So every result ends at a different flagged
 *   address and says how many equally short routes lead there (equalRoutes;
 *   equalRoutesCapped when all the paths returned were equally short, so
 *   there may be more).
 * - Of those equally short routes the query returns the strongest: the
 *   largest smallest-hop USD total (bottleneck), then the largest sum of the
 *   hop totals, then the lowest address sequence, so the choice is
 *   reproducible. Hop totals count the flows in the query's direction(s).
 * - The hub rule is inside the pattern: every node the quantified group steps
 *   onto must carry :Transit (not a hub, not flagged). The engine checks it
 *   during the search. A WHERE after the pattern would run after the selector
 *   and silently drop paths instead (measured: wrong answer for planted case S4).
 * - ACYCLIC forbids revisiting a node.
 * - After selection, each hop is expanded to ALL its parallel SENT flows in the
 *   allowed direction(s), so amounts per asset are complete.
 * - Between flagged addresses, ties on hop count are broken by bottleneck USD
 *   (largest first), then by the flagged address. Only flagged addresses no
 *   farther than the k-th nearest are scored (at most $candidates of them), so
 *   the route ranking and flow expansion run on few rows.
 *
 * `requireTimeOrder` (directed queries only) adds a predicate inside the
 * parenthesised path pattern, which the engine applies DURING the search: the
 * result is then the shortest path, per flagged address, along which the money
 * could have moved in time order, even if it is longer than the shortest path
 * (measured: planted case S11), and equalRoutes counts only such routes. The
 * predicate says: for every pair of hops in money order, the later hop's
 * lastAt is not before the earlier hop's firstAt.
 * Because the search tries every parallel flow on a hop, this is exactly the
 * check flow-time.js applies to a returned path. Timestamps are ISO 8601 UTC
 * strings normalised to whole seconds at load, so string order is time order.
 *
 * `maxHops` is interpolated into the text because quantifier bounds must be
 * literals; it is validated as an integer 1..MAX_HOPS_LIMIT first.
 */
export function pathsQuery(direction, maxHops, { requireTimeOrder = false } = {}) {
  if (!(direction in STEP)) throw new Error(`direction must be one of ${Object.keys(STEP).join(', ')}`);
  if (!Number.isInteger(maxHops) || maxHops < 1 || maxHops > MAX_HOPS_LIMIT) throw new Error(`maxHops must be an integer from 1 to ${MAX_HOPS_LIMIT}`);
  if (requireTimeOrder && direction === 'either') throw new Error('requireTimeOrder needs direction "sent" or "received"');
  const step = STEP[direction];
  let pattern;
  if (maxHops === 1) {
    // {0,0} is a syntax error (ZeroUpperBound), so one hop has its own form.
    // A single hop is always in time order.
    pattern = `(a)${step}(f:Flagged)`;
  } else if (!requireTimeOrder) {
    pattern = `(a) (()${step}(:Transit)){0,${maxHops - 1}} ()${step}(f:Flagged)`;
  } else {
    const named = (v) => step.replace('[:SENT]', `[${v}:SENT]`);
    // L = r + [rl]: the hops in path order, L[0] at the queried address.
    // sent: money follows L forward; received: money follows L backward.
    const [later, earlier] = direction === 'sent' ? ['l', 'k'] : ['k', 'l'];
    const inOrder = `all(l IN range(1, size(r)) WHERE all(k IN range(0, l - 1) WHERE (r + [rl])[${later}].lastAt >= (r + [rl])[${earlier}].firstAt))`;
    pattern = `((a) (()${named('r')}(:Transit)){0,${maxHops - 1}} ()${named('rl')}(f:Flagged) WHERE ${inOrder})`;
  }
  return `MATCH (a:Address {hash: $hash})
MATCH p = SHORTEST ${TIED_PATH_CAP} ACYCLIC ${pattern}
WITH f, collect({len: length(p), ns: nodes(p)}) AS seen
WITH f, seen, reduce(m = -1, x IN seen | CASE WHEN m < 0 OR x.len < m THEN x.len ELSE m END) AS hops
WITH f, hops, [x IN seen WHERE x.len = hops | x.ns] AS tied
WITH collect({f: f, hops: hops, tied: tied}) AS found
WITH found, size(found) AS reachable, [x IN found | x.hops] AS hopList
UNWIND found AS x
WITH reachable, hopList, x ORDER BY x.hops, x.f.hash
WITH reachable, hopList, collect(x) AS sorted
UNWIND [x IN sorted WHERE x.hops <= coalesce(sorted[$k - 1].hops, x.hops)][0..$candidates] AS x
WITH reachable, hopList, x.f AS f, x.hops AS hops, size(x.tied) >= ${TIED_PATH_CAP} AS capped, x.tied AS tied
UNWIND tied AS ns
WITH DISTINCT reachable, hopList, f, hops, capped, ns
UNWIND range(0, hops - 1) AS i
WITH reachable, hopList, f, hops, capped, ns, i, ns[i] AS u, ns[i + 1] AS v
WITH reachable, hopList, f, hops, capped, ns, collect(${HOP_USD[direction]}) AS hopUsd
WITH reachable, hopList, f, hops, capped, ns,
  reduce(m = -1.0, x IN hopUsd | CASE WHEN m < 0 OR x < m THEN x ELSE m END) AS low,
  reduce(t = 0.0, x IN hopUsd | t + x) AS total, reduce(s = '', n IN ns | s + n.hash) AS key
ORDER BY low DESC, total DESC, key
WITH reachable, hopList, f, hops, capped, collect({ns: ns, low: low}) AS ranked
WITH reachable, hopList, hops, capped, size(ranked) AS equalRoutes, ranked[0].ns AS ns, ranked[0].low AS low
ORDER BY hops, low DESC, ns[-1].hash
LIMIT $k
UNWIND range(0, hops - 1) AS i
WITH reachable, hopList, hops, capped, equalRoutes, ns, i, ns[i] AS u, ns[i + 1] AS v
WITH reachable, hopList, hops, capped, equalRoutes, ns, i, ${HOP_FLOWS[direction]} AS flows
WITH reachable, hopList, hops, capped, equalRoutes, ns, collect({i: i, flows: flows, usd: reduce(t = 0.0, s IN flows | t + s.usd)}) AS hopData
WITH reachable, hopList, hops, capped, equalRoutes, ns, hopData,
  reduce(m = -1.0, h IN hopData | CASE WHEN m < 0 OR h.usd < m THEN h.usd ELSE m END) AS bottleneckUsd
RETURN reachable, hopList, hops, bottleneckUsd, equalRoutes, capped AS equalRoutesCapped,
  [n IN ns | n {${ADDRESS_FIELDS}}] AS nodes, hopData
ORDER BY hops, bottleneckUsd DESC, nodes[-1].hash
LIMIT $k`;
}

// ---------------------------------------------------------------- live lookup
//
// GraphStore.liveMerge runs these in ONE explicit transaction (begin, the
// statements, commit; rollback on any error), so a round goes in completely or
// not at all. The payload is live-logic.buildMergePayload's.

// Before writing: which addresses and flows exist already (for the report).
export const LIVE_EXISTING_ADDRESSES = `UNWIND $hashes AS h
OPTIONAL MATCH (a:Address {hash: h})
RETURN h AS hash, a IS NOT NULL AS existed, a.expanded AS expanded, a.hub AS hub, a.flagged AS flagged`;

export const LIVE_EXISTING_FLOWS = `UNWIND $flows AS r
OPTIONAL MATCH (:Address {hash: r.from})-[s:SENT {id: r.id}]->(:Address {hash: r.to})
RETURN r.id AS id, s.count AS count`;

// 1. Each address whose profile (and usually transfers) was read. A new address
//    gets the snapshot's defaults; an existing one keeps flagged, hop and
//    control. Its role labels are then set again from flagged and the new hub
//    decision, the same rule as roleLabels() at load: :Flagged is never
//    touched (nothing here changes flagged), :Hub and :Transit are removed and
//    exactly one of them put back unless the address is flagged and not a hub.
export const LIVE_MERGE_CENTERS = `UNWIND $centers AS c
MERGE (a:Address {hash: c.hash})
  ON CREATE SET a.flagged = false, a.hop = null, a.control = false, a.expanded = false,
    a.truncated = false, a.tags = [], a.liveAdded = true
SET a.isContract = CASE WHEN c.profiled THEN c.isContract ELSE a.isContract END,
  a.label = CASE WHEN c.profiled THEN c.label ELSE a.label END,
  a.tags = CASE WHEN c.profiled THEN c.tags ELSE a.tags END,
  a.txCount = coalesce(c.txCount, a.txCount),
  a.tokenTransferCount = coalesce(c.tokenTransferCount, a.tokenTransferCount),
  a.hub = c.hub, a.hubReason = c.hubReason,
  a.truncated = CASE WHEN c.expanded THEN c.truncated ELSE a.truncated END,
  a.expanded = a.expanded OR c.expanded,
  a.live = true, a.liveAt = $at, a.liveLookedUp = true
REMOVE a:Hub:Transit
WITH a
SET a:$(CASE WHEN a.hub THEN ['Hub'] WHEN a.flagged THEN [] ELSE ['Transit'] END)
RETURN count(a) AS centers`;

// 2. Their counterparties, labelled from the from/to objects of the rows read.
//    Only addresses not yet in the graph are created; existing ones are left
//    exactly as they are. New counterparties are never expanded.
export const LIVE_MERGE_COUNTERPARTIES = `UNWIND $nodes AS n
MERGE (b:Address {hash: n.hash})
  ON CREATE SET b.flagged = false, b.hop = null, b.control = false, b.isContract = n.isContract,
    b.hub = n.hub, b.hubReason = n.hubReason, b.label = n.label, b.tags = n.tags,
    b.expanded = false, b.truncated = false, b.txCount = null, b.tokenTransferCount = null,
    b.live = true, b.liveAt = $at, b.liveAdded = true, b:$(n.labels)
RETURN count(b) AS nodes`;

// 3. The flows. MERGE on (from)-[:SENT {id}]->(to): a flow whose id exists is
//    never duplicated. As crawl_logic.merge_flow, the existing one is replaced
//    only if the live one saw more transfers; otherwise it stays as it was.
export const LIVE_MERGE_FLOWS = `UNWIND $flows AS r
MATCH (a:Address {hash: r.from})
MATCH (b:Address {hash: r.to})
MERGE (a)-[s:SENT {id: r.id}]->(b)
  ON CREATE SET s.asset = r.asset, s.amount = r.amount, s.usd = r.usd, s.count = r.count,
    s.firstAt = r.firstAt, s.lastAt = r.lastAt, s.txs = r.txs,
    s.live = true, s.liveAt = $at, s.liveAdded = true
  ON MATCH SET s += CASE WHEN r.count > s.count
    THEN {amount: r.amount, usd: r.usd, count: r.count, firstAt: r.firstAt, lastAt: r.lastAt,
          txs: r.txs, live: true, liveAt: $at, liveReplaced: true}
    ELSE {} END
RETURN count(s) AS flows`;

// 4. Check, inside the same transaction, that every address touched carries
//    exactly the role labels its properties call for. Any mismatch rolls back.
export const LIVE_CHECK_ROLES = `UNWIND $hashes AS h
MATCH (a:Address {hash: h})
WHERE (a:Flagged) <> a.flagged OR (a:Hub) <> a.hub OR (a:Transit) <> (NOT a.flagged AND NOT a.hub)
RETURN count(a) AS mismatched`;

/** Every statement of a live merge, in order, for the page's "how it was added". */
export const LIVE_MERGE = [LIVE_MERGE_CENTERS, LIVE_MERGE_COUNTERPARTIES, LIVE_MERGE_FLOWS, LIVE_CHECK_ROLES];

// "Go one step further": the looked-up address's largest counterparties that
// are not hubs, not on the list, and whose transfers nobody has read yet.
export const LIVE_NEXT = `MATCH (a:Address {hash: $hash})-[s:SENT]-(b:Address)
WHERE NOT b.hub AND NOT b.flagged AND NOT coalesce(b.expanded, false) AND NOT coalesce(b.liveLookedUp, false)
WITH b, sum(s.usd) AS usd
ORDER BY usd DESC, b.hash
LIMIT $limit
RETURN b.hash AS hash, b.label AS label, usd`;

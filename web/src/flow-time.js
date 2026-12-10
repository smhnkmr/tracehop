// Shapes a raw path row from the engine into the object the page uses, and
// decides whether the path describes a possible flow of funds in time.
//
// Where the time check runs
// -------------------------
// By default the search (queries.pathsQuery) finds the shortest paths by hop
// count, and this module flags each returned path: it never drops one. That
// is the right default for an exposure view: a structurally close sanctioned
// address is worth showing even when the timestamps say the money could not
// have moved along that exact route, and the flag says so.
//
// The same rule also exists inside the search, as an opt-in for directed
// queries (pathsToFlagged(..., {requireTimeOrder: true})): a predicate inside
// the parenthesised path pattern, which Relate applies during the search, so it
// returns the shortest IN-ORDER path even when it is longer (planted case S11).
// Measured cost on the synthetic snapshot: about the same as without it.
// Two things that do NOT work: a WHERE after the pattern runs after the
// shortest-path selector and silently drops paths; and a predicate over
// nodes(p) inside the pattern made the search time out (10 s) here.
// Undirected ('either') paths have no single money direction, so only the flag
// applies to them.
//
// The rule, per money direction
// -----------------------------
// A flow aggregates `count` transfers between `firstAt` and `lastAt`. Walking the
// hops in the order money would move, keep t = the earliest moment the money
// can have arrived. A hop is passable if one of its flows has lastAt >= t; the
// money then leaves no earlier than max(t, firstAt) of the best such flow.
// With only first/last times per flow this is a necessary condition: `false`
// means impossible in that order; `true` means possible (exact when every flow
// on the path is a single transfer).

const ms = (iso) => Date.parse(iso);

/**
 * @param {Array<{flows: Array<{from: string, to: string, firstAt: string, lastAt: string}>}>} hops
 *   hops in path order, hop i joining nodes[i] and nodes[i+1]
 * @param {string[]} nodeHashes path order, queried address first
 * @param {'sent'|'received'} moneyDirection 'sent': money moves nodes[0] -> nodes[last];
 *   'received': money moves nodes[last] -> nodes[0]
 * @returns {true|false|null} null when some hop has no flow in that direction
 */
export function timeOrdered(hops, nodeHashes, moneyDirection) {
  const order = hops.map((_, i) => i);
  if (moneyDirection === 'received') order.reverse();
  let t = -Infinity;
  for (const i of order) {
    const [from, to] = moneyDirection === 'sent' ? [nodeHashes[i], nodeHashes[i + 1]] : [nodeHashes[i + 1], nodeHashes[i]];
    const flows = hops[i].flows.filter((f) => f.from === from && f.to === to);
    if (flows.length === 0) return null;
    let next = Infinity;
    for (const f of flows) if (ms(f.lastAt) >= t) next = Math.min(next, Math.max(t, ms(f.firstAt)));
    if (next === Infinity) return false;
    t = next;
  }
  return true;
}

/**
 * Turns one row of queries.pathsQuery() into a path object.
 * @param {object} row engine row: {hops, bottleneckUsd, nodes, hopData}
 * @param {'either'|'sent'|'received'} direction the query's direction
 */
export function shapePath(row, direction) {
  const nodes = row.nodes;
  const hashes = nodes.map((n) => n.hash);
  const hops = [...row.hopData].sort((a, b) => a.i - b.i).map(({ i, flows, usd }) => {
    const sorted = [...flows].sort((a, b) => b.usd - a.usd || a.asset.localeCompare(b.asset));
    const towardFlagged = sorted.filter((f) => f.from === hashes[i]);
    return {
      from: hashes[i],
      to: hashes[i + 1],
      usd,
      // money moving away from the queried address (toward the flagged end) / back toward it
      usdTowardFlagged: towardFlagged.reduce((s, f) => s + f.usd, 0),
      usdTowardAddress: usd - towardFlagged.reduce((s, f) => s + f.usd, 0),
      flows: sorted,
    };
  });
  const timeOrder = {
    sent: direction === 'received' ? null : timeOrdered(hops, hashes, 'sent'),
    received: direction === 'sent' ? null : timeOrdered(hops, hashes, 'received'),
  };
  // For a directed query, the flag is that direction's result. For 'either':
  // true if the path is a time-consistent flow in at least one direction,
  // false if it is a consistent direction in structure only, null if its hops
  // point both ways (connected, but not a flow of funds).
  const considered = direction === 'sent' ? [timeOrder.sent] : direction === 'received' ? [timeOrder.received] : [timeOrder.sent, timeOrder.received];
  const timeOrderedFlag = considered.includes(true) ? true : considered.includes(false) ? false : null;
  const times = hops.flatMap((h) => h.flows.flatMap((f) => [f.firstAt, f.lastAt])).sort();
  return {
    hops: row.hops,
    start: nodes[0],
    target: nodes[nodes.length - 1],
    nodes,
    steps: hops,
    bottleneckUsd: row.bottleneckUsd,
    // how many equally short routes (address sequences) to this target the search
    // found, this one included; capped: the search stopped at queries.TIED_PATH_CAP
    // paths, so there may be more
    equalRoutes: row.equalRoutes ?? 1,
    equalRoutesCapped: !!row.equalRoutesCapped,
    flowDirection: timeOrder.sent !== null && timeOrder.received !== null ? 'both' : timeOrder.sent !== null ? 'sent' : timeOrder.received !== null ? 'received' : 'mixed',
    timeOrdered: timeOrderedFlag,
    timeOrder,
    firstAt: times[0] ?? null,
    lastAt: times[times.length - 1] ?? null,
  };
}

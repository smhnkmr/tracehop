# Tracehop for coding agents

Tracehop asks how an Ethereum address is connected to the US Treasury (OFAC) sanctions
list, through which addresses, and how much moved on each step. This file is for an
agent that answers that question from `data/tracehop.rl`, the same graph the page uses.

## Connect

`.mcp.json` starts `relate serve --mcp stdio --database data/tracehop.rl --read-only`.
It needs the `relate` command (Relate 1.6.0) on the PATH. The server has two tools,
`get_schema` and `read_cypher`, and refuses every write. Pass `$hash` in lower case.
Without MCP, run a statement with `relate --database data/tracehop.rl --read-only` and
`--param hash='"0x..."' --param anyDates=false`: each value is JSON, so a string keeps
its quotes.

## The graph

```
(:Address {hash, flagged, hub, hubReason, isContract, control, label, tags, hop, txCount})
  -[:SENT {asset, amount, usd, count, firstAt, lastAt, txs}]->(:Address)
```

Every address has one role label: `:Flagged` (on the sanctions list), `:Hub` (an
exchange, other service, contract or very active address) or `:Transit` (the rest).
One `:SENT` is all transfers of one asset from one address to another. `usd` is
approximate. `firstAt` and `lastAt` are ISO 8601 UTC strings, so string order is time
order. One `:Snapshot` node holds the crawl date, the list date and the thresholds.

## The hub rule goes inside the pattern

A route may pass only through `:Transit` addresses. Write that inside the quantified
pattern, as below. Do not move it to a `WHERE` after the `MATCH`: the shortest path is
chosen first, so a later filter drops sanctioned addresses that a longer route reaches.
Across the 4,686 addresses that lost at least one sanctioned address for 1,299 of them.

## The three questions

Run each statement with `{"hash": "0x..."}`. Each row is one sanctioned address
reached within 4 hops, nearest first. `route` lists the addresses from the one you
asked about to the sanctioned one. `equalRoutes` counts the different routes of that
same length; `route` is the strongest of them: the one whose smallest hop carried the
most USD, then the largest total, then the first in address order. If `capped` is
true, say "at least" before `equalRoutes`.

**Received from** (could money have come here from a sanctioned address?) and **Sent
to** (could money from here have reached one?) take a second parameter, `anyDates`.
Run with `"anyDates": false` first. That keeps only routes along which the dates allow
the money to have moved: each leg has a transfer on or after the first transfer of the
leg before it, in the direction of the money. Only if that returns no rows, run again
with `"anyDates": true` and say the dates do not fit.

<!-- tested: received -->
```cypher
MATCH (a:Address {hash: $hash})
MATCH p = SHORTEST 500 ACYCLIC ((a) (()<-[r:SENT]-(:Transit)){0,3} ()<-[rl:SENT]-(f:Flagged) WHERE $anyDates OR all(l IN range(1, size(r)) WHERE all(k IN range(0, l - 1) WHERE (r + [rl])[k].lastAt >= (r + [rl])[l].firstAt)))
WITH f, collect({len: length(p), ns: nodes(p)}) AS seen
WITH f, seen, reduce(m = 99, x IN seen | CASE WHEN x.len < m THEN x.len ELSE m END) AS hops
WITH f, hops, [x IN seen WHERE x.len = hops | x.ns] AS tied
UNWIND tied AS ns
WITH DISTINCT f, hops, size(tied) >= 500 AS capped, ns
UNWIND range(0, hops - 1) AS i
WITH f, hops, capped, ns, ns[i] AS u, ns[i + 1] AS v
WITH f, hops, capped, ns, collect(reduce(t = 0.0, x IN [(u)<-[s:SENT]-(v) | s.usd] | t + x)) AS hopUsd
WITH f, hops, capped, ns, reduce(t = 0.0, x IN hopUsd | t + x) AS total,
  reduce(m = -1.0, x IN hopUsd | CASE WHEN m < 0 OR x < m THEN x ELSE m END) AS low,
  reduce(s = '', n IN ns | s + n.hash) AS key
ORDER BY low DESC, total DESC, key
WITH f, hops, capped, collect({ns: ns, low: low}) AS ranked
RETURN f.hash AS sanctioned, hops, size(ranked) AS equalRoutes, capped,
  ranked[0].low AS bottleneckUsd, [n IN ranked[0].ns | n.hash] AS route
ORDER BY hops, bottleneckUsd DESC, sanctioned
```

For **Sent to**, use the same statement with these two lines in place of their
counterparts (the arrows point the other way, and so does the date comparison):

<!-- tested: sent -->
```cypher
MATCH p = SHORTEST 500 ACYCLIC ((a) (()-[r:SENT]->(:Transit)){0,3} ()-[rl:SENT]->(f:Flagged) WHERE $anyDates OR all(l IN range(1, size(r)) WHERE all(k IN range(0, l - 1) WHERE (r + [rl])[l].lastAt >= (r + [rl])[k].firstAt)))
WITH f, hops, capped, ns, collect(reduce(t = 0.0, x IN [(u)-[s:SENT]->(v) | s.usd] | t + x)) AS hopUsd
```

For **Shared counterparties** (linked through transfers in either direction, the
weakest link), the same statement with these two lines and no `anyDates`:

<!-- tested: shared -->
```cypher
MATCH p = SHORTEST 500 ACYCLIC (a) (()-[:SENT]-(:Transit)){0,3} ()-[:SENT]-(f:Flagged)
WITH f, hops, capped, ns, collect(reduce(t = 0.0, x IN [(u)-[s:SENT]-(v) | s.usd] | t + x)) AS hopUsd
```

To see the transfers on one hop of a route, with evidence transaction hashes:

```cypher
MATCH (u:Address {hash: $from})-[s:SENT]-(v:Address {hash: $to})
RETURN startNode(s).hash AS sender, s.asset, s.amount, s.usd, s.count, s.firstAt, s.lastAt, s.txs
```

## Reading the results

- The page shows the first three rows; the number of rows is how many sanctioned
  addresses are reachable. Say "N hops, the dates fit", "N hops, the dates do not
  fit", or "N sanctioned addresses linked" for shared counterparties.
- No rows in any of the three: "No route to a sanctioned address within 4 hops in
  this snapshot." It does not mean there is no connection.
- An address that is itself `:Flagged` is on the list; say that first.
- An address not in the graph is not in the snapshot. You cannot look it up from here.
- The answer the page leads with: a directed answer whose dates fit, then one whose
  dates do not, then shared counterparties. Between Received from and Sent to, fewer
  hops first.
- A shared route can point both ways along its legs. That is a shared counterparty,
  not a way money could have travelled.

## Wording

- A route shows that funds could have moved this way, not that they did. Being near
  a sanctioned address is not evidence of wrongdoing.
- Give no score or rating. Do not call an address tainted, dirty, criminal or
  suspicious, and do not say a result rules it out.
- Call the list the US Treasury (OFAC) sanctions list. Give amounts as approximate USD
  and dates as they are stored.

## Limits

- One snapshot of Ethereum mainnet, taken on 9 Dec 2026 against the list dated 20 Nov
  2026: the 15 largest counterparties of each address, two hops out from the
  sanctioned addresses. Most addresses in it have a short route by construction.
- Transfers made inside smart contracts are not followed, so routes stop at mixers,
  exchange contracts and bridges.
- Hub detection can miss a service, such as an exchange wallet with no name on the
  explorer. A missed service can sit inside a route, and such a route says little.
- When the dates fit, that does not prove the order: a flow adds up many transfers.
  When they do not fit, that holds only for the transfers the snapshot holds.
- USD is approximate: ETH at one price for all dates, stablecoins at 1.
- This is a demonstration of the method, not a screening product. Do not use it to
  make a compliance decision.

`npm run test:agents` in `web/` runs these statements through this MCP server for the
example addresses and checks them against the page's own queries.

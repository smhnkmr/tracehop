# The Relate store

`data/tracehop.rl` is a persistent [Relate](https://relatedb.ai) database in one file
(about 8.4 MB). It holds the same graph the Tracehop web page loads into Relate's in-memory
store in the browser, built from the same `data/snapshot.json`: 4,686 `:Address` nodes and
7,320 `:SENT` relationships. Each address has the label `:Address` plus exactly one of
`:Flagged` (on the sanctions list), `:Hub` (high-traffic address that paths may not pass
through) or `:Transit` (everything else). A flagged hub has both `:Flagged` and `:Hub`.
Property names and values, the uniqueness constraint on `Address.hash` and the whole-second
UTC timestamps are the same as on the page; see `../SNAPSHOT_FORMAT.md`.

Label policy: every address's `tags` list is empty, and `label` is set only on hubs (and
never on a hub whose name reads as an accusation or ends in `.eth`); other third-party names
and tags from the explorer are not stored. Hub status was decided before this and is unchanged.
You can check it in the store: `MATCH (a:Address) WHERE size(a.tags) > 0 OR (a.label IS NOT NULL AND NOT a.hub) RETURN count(a)`
returns 0.

One thing is added: a single `(:Snapshot)` node with the snapshot's `meta` (crawl time,
sanctions list date and URL, ETH price, counts). The page keeps those in JavaScript, not in
the graph.

## Open it

The queries below run from the repository root. Each is given as Python and as the `relate`
command line. The results shown are from the file in this repository.

Python needs only `pip install relate-db` (see "Rebuild" below). The command line needs the
`relate` CLI ([install](https://relatedb.ai/docs/get-started/install/)); `--read-only` opens
the file without writing to it. The commands were run in PowerShell and in bash.
Python prints each row as a dict; the CLI prints the table shown.

### 1. Counts by label

```python
import relate
conn = relate.connect("data/tracehop.rl", read_only=True)
for row in conn.execute("MATCH (a:Address) UNWIND labels(a) AS label RETURN label, count(*) AS nodes ORDER BY nodes DESC"):
    print(dict(row))
```

```
relate --database data/tracehop.rl --read-only --mode table "MATCH (a:Address) UNWIND labels(a) AS label RETURN label, count(*) AS nodes ORDER BY nodes DESC"
```

| label | nodes |
|---|---|
| Address | 4686 |
| Transit | 3805 |
| Hub | 781 |
| Flagged | 123 |

### 2. The ten sanctioned addresses with the most counterparties

```python
import relate
conn = relate.connect("data/tracehop.rl", read_only=True)
for row in conn.execute("MATCH (a:Flagged)-[:SENT]-(b) RETURN a.hash AS address, count(DISTINCT b) AS counterparties ORDER BY counterparties DESC, address LIMIT 10"):
    print(dict(row))
```

```
relate --database data/tracehop.rl --read-only --mode table "MATCH (a:Flagged)-[:SENT]-(b) RETURN a.hash AS address, count(DISTINCT b) AS counterparties ORDER BY counterparties DESC, address LIMIT 10"
```

| address | counterparties |
|---|---|
| 0x67d40ee1a85bf4a4bb7ffae16de985e8427b6b45 | 19 |
| 0x19aa5fe80d33a56d56c78e82ea5e50e5d80b4dff | 18 |
| 0xf4377eda661e04b6dda78969796ed31658d602d4 | 18 |
| 0x7ced75026204ac29c34bea98905d4c949f27361e | 17 |
| 0xb338962b92cd818d6aef0a32a9ecd01212a71f33 | 17 |
| 0xdb2720ebad55399117ddb4c4a4afd9a4ccada8fe | 17 |
| 0xdcbeffbecce100cce9e4b153c4e15cb885643193 | 17 |
| 0x12ea80238c7d805d003ce793594e92d84a6f4e8d | 16 |
| 0x1999ef52700c34de7ec2b68a28aafb37db0c5ade | 16 |
| 0x5512d943ed1f7c8a43f3435c85f7ab68b30121b0 | 16 |

### 3. The largest flows into sanctioned addresses

Only the sanctioned (receiving) address is returned, not the sender.

```python
import relate
conn = relate.connect("data/tracehop.rl", read_only=True)
for row in conn.execute("MATCH (x)-[s:SENT]->(f:Flagged) RETURN f.hash AS sanctioned, s.asset AS asset, s.amount AS amount, s.usd AS usd ORDER BY s.usd DESC LIMIT 5"):
    print(dict(row))
```

```
relate --database data/tracehop.rl --read-only --mode table "MATCH (x)-[s:SENT]->(f:Flagged) RETURN f.hash AS sanctioned, s.asset AS asset, s.amount AS amount, s.usd AS usd ORDER BY s.usd DESC LIMIT 5"
```

| sanctioned | asset | amount | usd |
|---|---|---|---|
| 0x35fb6f6db4fb05e6a4ce86f2c93691425626d4b1 | ETH | 33568.152 | 48102490.45 |
| 0xf7b31119c2682c88d88d455dbb9d5932c65cf1be | ETH | 25127.5192 | 36007232.46 |
| 0x3e37627deaa754090fbfbb8bd226c1ce66d255e9 | ETH | 23528.8 | 33716299.82 |
| 0x53b6936513e738f44fb50d2b9476730c0ab3bfc1 | ETH | 21629.48215 | 30994615.33 |
| 0xbb69e01921b17cd22080968bcc96ba6115da6062 | USDT | 27104962.641828 | 27104962.64 |

`usd` is approximate: ETH at the snapshot's price, stablecoins at 1. (The command line prints
strings in double quotes; the tables here leave them out.)

### 4. Shortest path from a sanctioned address to another

This is the page's path pattern: any shortest path of at most 4 hops, in either direction of
money flow, that may pass only through `:Transit` addresses and ends at a `:Flagged` one.
(The page's full query, `pathsQuery` in `web/src/queries.js`, adds the per-hop flow detail.)
It starts from a sanctioned address and returns the number of hops, the sanctioned address
reached and how many addresses lie in between, but not who they are.

```python
import relate
conn = relate.connect("data/tracehop.rl", read_only=True)
query = """MATCH (a:Flagged {hash: $hash})
MATCH p = ANY SHORTEST ACYCLIC (a) (()-[:SENT]-(:Transit)){0,3} ()-[:SENT]-(f:Flagged)
RETURN length(p) AS hops, f.hash AS sanctioned, length(p) - 1 AS addresses_between ORDER BY hops, f.hash LIMIT 3"""
for row in conn.execute(query, {"hash": "0x4f47bc496083c727c5fbe3ce9cdf2b0f6496270c"}):
    print(dict(row))
```

```
relate --database data/tracehop.rl --read-only --mode table "MATCH (a:Flagged {hash: '0x4f47bc496083c727c5fbe3ce9cdf2b0f6496270c'}) MATCH p = ANY SHORTEST ACYCLIC (a) (()-[:SENT]-(:Transit)){0,3} ()-[:SENT]-(f:Flagged) RETURN length(p) AS hops, f.hash AS sanctioned, length(p) - 1 AS addresses_between ORDER BY hops, f.hash LIMIT 3"
```

| hops | sanctioned | addresses_between |
|---|---|---|
| 4 | 0x97b1043abd9e6fc31681635166d430a458d14f9c | 3 |
| 4 | 0xb6f5ec1a0a9cd1526536d3f0426c429529471f40 | 3 |

### 5. Neighbours of the most connected sanctioned address

The five largest flows, in either direction, around the most connected sanctioned address
(query 2). Each row says whether that address sent or received, and whether the other side is
sanctioned, a hub or any other address; the other side's address is not returned.

```python
import relate
conn = relate.connect("data/tracehop.rl", read_only=True)
query = """MATCH (a:Address {hash: $hash})-[s:SENT]-(b:Address)
RETURN CASE WHEN startNode(s) = a THEN 'sent' ELSE 'received' END AS direction, s.asset AS asset, s.amount AS amount, s.usd AS usd,
  CASE WHEN b:Flagged THEN 'sanctioned' WHEN b:Hub THEN 'hub' ELSE 'other' END AS counterparty
ORDER BY s.usd DESC LIMIT 5"""
for row in conn.execute(query, {"hash": "0x67d40ee1a85bf4a4bb7ffae16de985e8427b6b45"}):
    print(dict(row))
```

```
relate --database data/tracehop.rl --read-only --mode table "MATCH (a:Address {hash: '0x67d40ee1a85bf4a4bb7ffae16de985e8427b6b45'})-[s:SENT]-(b:Address) RETURN CASE WHEN startNode(s) = a THEN 'sent' ELSE 'received' END AS direction, s.asset AS asset, s.amount AS amount, s.usd AS usd, CASE WHEN b:Flagged THEN 'sanctioned' WHEN b:Hub THEN 'hub' ELSE 'other' END AS counterparty ORDER BY s.usd DESC LIMIT 5"
```

| direction | asset | amount | usd | counterparty |
|---|---|---|---|---|
| sent | USDT | 1350685.5 | 1350685.5 | sanctioned |
| sent | USDT | 1350000 | 1350000 | sanctioned |
| sent | USDT | 1183208 | 1183208 | sanctioned |
| received | USDT | 1160505 | 1160505 | other |
| received | USDT | 850754.727246 | 850754.73 | other |

### 6. The hub names that remain

The only names in the store are those of hubs. This groups them and counts the addresses
that carry each one (the eight most common).

```python
import relate
conn = relate.connect("data/tracehop.rl", read_only=True)
for row in conn.execute("MATCH (h:Hub) WHERE h.label IS NOT NULL RETURN h.label AS name, count(*) AS addresses ORDER BY addresses DESC, name LIMIT 8"):
    print(dict(row))
```

```
relate --database data/tracehop.rl --read-only --mode table "MATCH (h:Hub) WHERE h.label IS NOT NULL RETURN h.label AS name, count(*) AS addresses ORDER BY addresses DESC, name LIMIT 8"
```

| name | addresses |
|---|---|
| Binance: Deposit Address | 75 |
| Binance Deposit | 62 |
| Exchange | 23 |
| ByBit Deposit | 17 |
| UniswapV3Pool | 14 |
| Binance: Hot Wallet | 13 |
| OKX: Hot Wallet | 12 |
| Binance | 9 |

The snapshot's own metadata: `MATCH (s:Snapshot) RETURN s.generatedAt, s.ethPriceUsd, s.sanctionsListUpdatedAt` (generatedAt 2026-12-09T08:14:15Z, ETH price 1432.98, list updated 2026-11-20).

## Ask an agent

`relate` can serve the file over MCP, read-only, so an agent such as Claude Code, Cursor or
Codex can ask it questions in Cypher:

```
relate serve --mcp stdio --database data/tracehop.rl --read-only
```

An MCP host starts this command itself as a child process; you add it to the host's MCP
configuration (see the [MCP guide](https://relatedb.ai/docs/guides/agents/connect-over-mcp/)
for each host's file). The server offers two tools, `get_schema` and `read_cypher`, and no
write tool, because the store is opened read-only. Any query above can be sent through
`read_cypher`.

## Rebuild

The file is generated; rebuilding gives the same graph. It needs Python 3.9 or later.

Windows (PowerShell), from the repository root:

```
python -m venv .venv
.venv\Scripts\python -m pip install relate-db==1.6.0
.venv\Scripts\python store\build_store.py
.venv\Scripts\python store\check_store.py
```

macOS and Linux:

```
python3 -m venv .venv
.venv/bin/python -m pip install relate-db==1.6.0
.venv/bin/python store/build_store.py
.venv/bin/python store/check_store.py
```

`build_store.py` replaces `data/tracehop.rl` (a few seconds). `check_store.py` opens it
read-only and compares it with `data/snapshot.json`: node, relationship, label and
per-asset counts, 50 random addresses and 50 random flows property by property, the path
query for four known addresses, and nearest-sanctioned-address hop counts for 300 random
addresses against an independent breadth-first search over the JSON. It prints PASS or
FAIL for each check and exits non-zero if any fail.

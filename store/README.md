# The Relate store

`data/tracehop.rl` is a persistent [Relate](https://relatedb.ai) database in one file
(about 8.5 MB). It holds the same graph the Tracehop web page loads into Relate's in-memory
store in the browser, built from the same `data/snapshot.json`: 4,686 `:Address` nodes and
7,320 `:SENT` relationships. Each address has the label `:Address` plus exactly one of
`:Flagged` (on the sanctions list), `:Hub` (high-traffic address that paths may not pass
through) or `:Transit` (everything else). A flagged hub has both `:Flagged` and `:Hub`.
Property names and values, the uniqueness constraint on `Address.hash` and the whole-second
UTC timestamps are the same as on the page; see `../SNAPSHOT_FORMAT.md`.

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
| Transit | 3826 |
| Hub | 760 |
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

```python
import relate
conn = relate.connect("data/tracehop.rl", read_only=True)
for row in conn.execute("MATCH (x)-[s:SENT]->(f:Flagged) RETURN x.hash AS sender, f.hash AS sanctioned, s.asset AS asset, s.amount AS amount, s.usd AS usd ORDER BY s.usd DESC LIMIT 5"):
    print(dict(row))
```

```
relate --database data/tracehop.rl --read-only --mode table "MATCH (x)-[s:SENT]->(f:Flagged) RETURN x.hash AS sender, f.hash AS sanctioned, s.asset AS asset, s.amount AS amount, s.usd AS usd ORDER BY s.usd DESC LIMIT 5"
```

| sender | sanctioned | asset | amount | usd |
|---|---|---|---|---|
| 0x098b716b8aaf21512996dc57eb0615e2383e2f96 | 0x35fb6f6db4fb05e6a4ce86f2c93691425626d4b1 | ETH | 33568.152 | 48102490.45 |
| 0x098b716b8aaf21512996dc57eb0615e2383e2f96 | 0xf7b31119c2682c88d88d455dbb9d5932c65cf1be | ETH | 25127.5192 | 36007232.46 |
| 0x098b716b8aaf21512996dc57eb0615e2383e2f96 | 0x3e37627deaa754090fbfbb8bd226c1ce66d255e9 | ETH | 23528.8 | 33716299.82 |
| 0x098b716b8aaf21512996dc57eb0615e2383e2f96 | 0x53b6936513e738f44fb50d2b9476730c0ab3bfc1 | ETH | 21629.48215 | 30994615.33 |
| 0x18b0093664d1eb4b4f795f42053b038bfee89634 | 0xbb69e01921b17cd22080968bcc96ba6115da6062 | USDT | 27104962.641828 | 27104962.64 |

`usd` is approximate: ETH at the snapshot's price, stablecoins at 1.

### 4. Shortest path from an address to a sanctioned address

This is the page's path pattern: any shortest path of at most 4 hops, in either direction of
money flow, that may pass only through `:Transit` addresses and ends at a `:Flagged` one.
(The page's full query, `pathsQuery` in `web/src/queries.js`, adds the per-hop flow detail.)
The example address is two hops from two sanctioned addresses.

```python
import relate
conn = relate.connect("data/tracehop.rl", read_only=True)
query = """MATCH (a:Address {hash: $hash})
MATCH p = ANY SHORTEST ACYCLIC (a) (()-[:SENT]-(:Transit)){0,3} ()-[:SENT]-(f:Flagged)
RETURN length(p) AS hops, [n IN nodes(p) | n.hash] AS path ORDER BY hops, f.hash LIMIT 3"""
for row in conn.execute(query, {"hash": "0x03d7a4304a6026d8b7288192c6088f0f720cee55"}):
    print(dict(row))
```

```
relate --database data/tracehop.rl --read-only --mode table "MATCH (a:Address {hash: '0x03d7a4304a6026d8b7288192c6088f0f720cee55'}) MATCH p = ANY SHORTEST ACYCLIC (a) (()-[:SENT]-(:Transit)){0,3} ()-[:SENT]-(f:Flagged) RETURN length(p) AS hops, [n IN nodes(p) | n.hash] AS path ORDER BY hops, f.hash LIMIT 3"
```

| hops | path |
|---|---|
| 2 | 0x03d7a4304a6026d8b7288192c6088f0f720cee55, 0x16e38de4952a7c3bba99b7ebcc37814a5d7baf25, 0xbb69e01921b17cd22080968bcc96ba6115da6062 |
| 2 | 0x03d7a4304a6026d8b7288192c6088f0f720cee55, 0x16e38de4952a7c3bba99b7ebcc37814a5d7baf25, 0xdb2720ebad55399117ddb4c4a4afd9a4ccada8fe |

### 5. One address's neighbours

The five largest flows, in either direction, around the most connected sanctioned address.

```python
import relate
conn = relate.connect("data/tracehop.rl", read_only=True)
query = """MATCH (a:Address {hash: $hash})-[s:SENT]-(b:Address)
RETURN startNode(s).hash AS sender, endNode(s).hash AS receiver, s.asset AS asset, s.amount AS amount, s.usd AS usd
ORDER BY s.usd DESC LIMIT 5"""
for row in conn.execute(query, {"hash": "0x67d40ee1a85bf4a4bb7ffae16de985e8427b6b45"}):
    print(dict(row))
```

```
relate --database data/tracehop.rl --read-only --mode table "MATCH (a:Address {hash: '0x67d40ee1a85bf4a4bb7ffae16de985e8427b6b45'})-[s:SENT]-(b:Address) RETURN startNode(s).hash AS sender, endNode(s).hash AS receiver, s.asset AS asset, s.amount AS amount, s.usd AS usd ORDER BY s.usd DESC LIMIT 5"
```

| sender | receiver | asset | amount | usd |
|---|---|---|---|---|
| 0x67d40ee1a85bf4a4bb7ffae16de985e8427b6b45 | 0x2f389ce8bd8ff92de3402ffce4691d17fc4f6535 | USDT | 1350685.5 | 1350685.5 |
| 0x67d40ee1a85bf4a4bb7ffae16de985e8427b6b45 | 0x308ed4b7b49797e1a98d3818bff6fe5385410370 | USDT | 1350000 | 1350000 |
| 0x67d40ee1a85bf4a4bb7ffae16de985e8427b6b45 | 0x19aa5fe80d33a56d56c78e82ea5e50e5d80b4dff | USDT | 1183208 | 1183208 |
| 0x0de5040a0c2fdaf2f07b3b03631df5ed511925d9 | 0x67d40ee1a85bf4a4bb7ffae16de985e8427b6b45 | USDT | 1160505 | 1160505 |
| 0xd4e85ff43c748493acfafef697e0c7a81588cca9 | 0x67d40ee1a85bf4a4bb7ffae16de985e8427b6b45 | USDT | 850754.727246 | 850754.73 |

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

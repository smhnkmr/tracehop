# Tracehop

Paste an Ethereum address and see the shortest routes between it and any address on
the US Treasury (OFAC) sanctions list, with the money on every hop.

**Try it: https://tracehop.vercel.app**

Built for the Relate by Neo4j Hackathon, theme "Context, Connected".

![The search and a result](web/screenshots/desktop-light-top.png)

## Use case

Tracehop is for an individual or a small team with no commercial tracing tool who
wants a transparent first look at an address, and for anyone learning how exposure
tracing works. It asks one question:

> How is this address connected to a sanctioned address, through which addresses, and
> how much moved along each step?

It is a demonstration of the method on real data, with every query, threshold and
evidence transaction shown. It is not a screening product, and it should not be used
to make a compliance decision. No compliance professional has reviewed it.

The relationships that matter are money flows between addresses. The answer is a path
through those flows, so the question needs a graph. A list of an address's own
transfers cannot show that it received funds from an address that received funds from
a sanctioned one.

![The paths drawn as one graph](web/screenshots/graph-4f47-270c-desktop-light.png)

Every result is drawn as a graph: the address you searched, the sanctioned addresses,
the addresses in between, and an arrow for each flow of money with its approximate
value. Click an address to see its details or pull its largest counterparties into
the drawing. Click an arrow to jump to that hop's transfers in the list underneath.

![One path, listed hop by hop with amounts, dates and evidence](web/screenshots/desktop-light-route.png)

A path shows that funds **could** have moved along that route. It does not show that
they did, and being near a sanctioned address is not evidence of wrongdoing. Tracehop
shows paths and amounts. It gives no score or rating.

## How it uses Relate

**Who does what**

| Part | What it does |
|---|---|
| Relate | The path search, with the hub rule and the time-ordered search applied inside the pattern. The flows on each hop, the neighbours of an address, the counts in the header, and every query from the console, the command line or an agent. The merge of live-lookup data, in one transaction. |
| JavaScript in the page | Fetches the snapshot and inserts it into Relate. Works out the time-order verdict shown on each path from the flows Relate returns. Cleans and combines the transfers a live lookup fetches, before they are merged. Draws the graph and the list from what the queries return. |
| Python, offline | The crawl, combining transfers into flows, choosing each address's 15 largest counterparties, and deciding which addresses are hubs. Builds the store file. |

- **Mode:** two, holding the same graph.
  - **In memory**, in the web page. Relate's WebAssembly build runs in a Web Worker in
    the visitor's browser and is loaded from `web/data/snapshot.json` on every visit.
  - **Single file**, `data/tracehop.rl`, in this repository, for anyone who wants to
    open the graph with the Relate command line, Python, or an agent over MCP.
- **Why these modes:**
  - In memory, because the page is static files with no server. The address a visitor
    checks never leaves their machine, and nothing is kept on their computer. Relate's
    browser build can also keep a store in the browser's private file storage (OPFS).
    We did not evaluate that, so the page reloads the snapshot on every visit.
  - A single file, because an in-memory graph disappears when the tab closes. One file
    is easy to commit, copy and open, and it lets you check the page's answers with
    your own queries. The page does not read this file; the browser build cannot open
    `.rl` files. It was built from the same snapshot and compared with the page's
    graph node by node.
- **What the graph models:** addresses are nodes and combined money flows are
  relationships.

  ```
  (:Address {hash, flagged, hub, label, ...})-[:SENT {asset, amount, usd, count, firstAt, lastAt, txs}]->(:Address)
  ```

  Each address also carries one role label, `:Flagged` (on the sanctions list), `:Hub`
  (an exchange, contract or other high-traffic address) or `:Transit` (everything
  else). The path pattern uses these labels.

**The path query** (direction "either", up to 4 hops):

```cypher
MATCH (a:Address {hash: $hash})
MATCH p = ANY SHORTEST ACYCLIC (a) (()-[:SENT]-(:Transit)){0,3} ()-[:SENT]-(f:Flagged)
...
```

- `ANY SHORTEST` returns one shortest path to each sanctioned address, so the results
  are different destinations and not copies of one route.
- The hub rule is inside the pattern. Every address the path steps through must be
  `:Transit`. Relate applies this during the search. A `WHERE` after the pattern gave
  wrong answers, because it runs after the shortest path has already been chosen.
- "Sent to" and "Received from" use the same pattern with a directed relationship.
- "Only paths in time order" adds a predicate inside the pattern, so Relate returns
  the shortest route along which the transfer dates allow the money to have moved,
  even when that route is longer.

The full statements are in [`web/src/queries.js`](web/src/queries.js). The page shows
the exact Cypher, parameters and timing under every result ("How this was answered"),
and has a read-only query console with preset queries.

### Why a graph database

At this size, 4,686 addresses, a graph database is not the only way to get an answer.
A plain breadth-first search gives the same hop count when direction is ignored, and
we used one to check Relate's results. What Relate carries here:

- **The time-ordered directed search.** The date condition has to hold during the
  search, so that a longer route is returned when the shortest one is out of order. In
  hand-written code that is a search over addresses and time windows together.
- **The hub rule inside the pattern.** Written the obvious way, as a `WHERE` after the
  pattern, the query runs without error and returns fewer results. On 300 sampled
  addresses it lost at least one reachable sanctioned address for 72 of them, 175 in
  total. The nearest hop count was the same in that sample; the missing destinations
  were silent.
- **One statement returns the route and every flow on each hop**, so the answer and
  its evidence come from the same query.
- **The live-lookup merge is one transaction** and rolls back if any address ends up
  with the wrong role.
- **The graph stays open to new questions** from the console, the command line and an
  agent, with no new code.

**Loading.** The page inserts the snapshot with `UNWIND $rows ... CREATE` in batches
of 2,000, behind a uniqueness constraint on `Address.hash`. The 4,686 addresses and
7,320 flows load in about 2.5 to 4.5 seconds.

**Live lookup.** For an address outside the snapshot, the page offers "Look up this
address on Blockscout". Pressing it fetches that one address's largest transfers from
the public Blockscout API, applies the same thresholds as the snapshot, and merges the
result into the graph in Relate inside one transaction (`MERGE` on addresses and
flows). The same path search then runs on the enlarged graph. It is opt-in. Without it
the page makes no request to any other site. With it, the only thing sent is the
address, to `eth.blockscout.com`. Live additions last until the page is reloaded.

![A live lookup that found a shared counterparty](web/screenshots/live-desktop-light-top.png)

The result in this screenshot is a mixed-direction route: the looked-up address and a
sanctioned address both received from the same address. That is a shared
counterparty. It is not a way money could have travelled between the two.

**Safety.** Queries run in a worker with a statement timeout. If a statement overruns,
the page stops the worker, starts a new one and reloads the data.

## Setup and run

### The page

You need Node.js and a Chromium-based browser (Edge or Chrome). Tested on Windows 11
with Node 22.

```
cd web
npm run serve
```

Then open http://127.0.0.1:8080/. The Relate engine and the data are already in the
repository, so nothing has to be installed or downloaded first.

Try the three example buttons under the search box. They are picked from the loaded
graph each time: an address one hop from a sanctioned address, one two hops away, and
a control address with no path. Then:

- Switch between "Either way", "Received from" and "Sent to" on the same address. The
  result often changes or disappears.
- Paste a sanctioned address from `data/sources/sanctioned_addresses_ETH.txt`, for
  example `0x4f47bc496083c727c5fbe3ce9cdf2b0f6496270c`, which is four hops from two
  other sanctioned addresses.
- Paste any Ethereum address that is not in the snapshot to be offered the live lookup.

The examples in this README name only addresses that are on the sanctions list.

The hosted copy at https://tracehop.vercel.app is the `web/` folder served as static
files by Vercel, with no build step. Every push to `main` deploys it.

### The store file

With the [Relate command line](https://relatedb.ai/docs/get-started/install/)
installed, from the repository root:

```
relate --database data/tracehop.rl --read-only --mode table "MATCH (a:Address) UNWIND labels(a) AS label RETURN label, count(*) AS nodes ORDER BY nodes DESC"
```

| label | nodes |
|---|---|
| Address | 4686 |
| Transit | 3826 |
| Hub | 760 |
| Flagged | 123 |

The shortest-path question, straight from the command line:

```
relate --database data/tracehop.rl --read-only --mode table "MATCH (a:Address {hash: '0x4f47bc496083c727c5fbe3ce9cdf2b0f6496270c'}) MATCH p = ANY SHORTEST ACYCLIC (a) (()-[:SENT]-(:Transit)){0,3} ()-[:SENT]-(f:Flagged) RETURN length(p) AS hops, f.hash AS sanctioned_address_reached, size(nodes(p)) - 2 AS addresses_in_between ORDER BY hops, f.hash LIMIT 3"
```

| hops | sanctioned_address_reached | addresses_in_between |
|---|---|---|
| 4 | 0x97b1043abd9e6fc31681635166d430a458d14f9c | 3 |
| 4 | 0xb6f5ec1a0a9cd1526536d3f0426c429529471f40 | 3 |

Or from Python, after `pip install relate-db`:

```python
import relate
conn = relate.connect("data/tracehop.rl", read_only=True)
for row in conn.execute("MATCH ()-[s:SENT]->(f:Flagged) RETURN f.hash AS sanctioned, s.asset AS asset, s.amount AS amount ORDER BY s.usd DESC LIMIT 5"):
    print(dict(row))
```

[`store/README.md`](store/README.md) has five ready-to-run queries with their results.

### Ask an agent

Relate can serve the same file over MCP, read-only, so a coding agent can answer
questions about the graph in Cypher:

```
relate serve --mcp stdio --database data/tracehop.rl --read-only
```

Add that command to your agent's MCP configuration. The server offers `get_schema` and
`read_cypher`, and no write tool. Give the agent the path query above. An agent that
writes its own will probably put the hub rule in a `WHERE`, which loses results as
described under "Why a graph database".

## Where the data lives

| Path | What it is |
|---|---|
| `data/tracehop.rl` | **The persistent Relate store**, a single file of about 8.5 MB: 4,686 `:Address` nodes, 7,320 `:SENT` relationships, and one `:Snapshot` node with the crawl date, list date and thresholds |
| `data/snapshot.json` | The source both stores are built from. Format in [`SNAPSHOT_FORMAT.md`](SNAPSHOT_FORMAT.md) |
| `web/data/snapshot.json` | The copy the page loads into its in-memory store |
| `data/sources/` | The sanctions list as downloaded |

The store file and the page hold the same graph. `store/check_store.py` compares the
file with the snapshot and reruns the path query against an independent search; the
two were also compared node by node and flow by flow, including labels and value
types. To rebuild the file:

```
python -m venv .venv
.venv/Scripts/python -m pip install relate-db==1.6.0     # .venv/bin/python on macOS and Linux
.venv/Scripts/python store/build_store.py
.venv/Scripts/python store/check_store.py
```

## The data

The snapshot was built on 9 December 2026 by the crawler in `crawler/`.

| | |
|---|---|
| Addresses | 4,686 |
| Flows | 7,320 |
| Addresses on the sanctions list | 123 |
| Hubs that paths do not pass through | 760 |
| Control addresses | 5 |
| Transfers dated | 22 Feb 2017 to 9 Dec 2026 |

**Sources**

- Sanctioned addresses: the US Treasury OFAC list of Ethereum addresses, as extracted
  by [0xB10C/ofac-sanctioned-digital-currency-addresses](https://github.com/0xB10C/ofac-sanctioned-digital-currency-addresses),
  list dated 20 November 2026.
- Transfers and address labels: the public [Blockscout](https://eth.blockscout.com) API
  for Ethereum mainnet.

**How the snapshot was built**

1. Start from the 123 sanctioned addresses.
2. For each address read its ETH transfers, largest first, and its USDT, USDC and DAI
   transfers, newest first.
3. Drop failed, zero-value and self transfers. Drop ETH transfers under 0.05 ETH and
   stablecoin transfers under 100 units. Accept the three stablecoins only by contract
   address, because fake tokens reuse their names.
4. Combine all transfers of one asset between the same two addresses into one flow.
5. Keep each address's 15 largest counterparties by approximate USD value.
6. Repeat once from those counterparties, for up to 600 of them. This reaches two
   hops out.
7. Mark contracts, addresses labelled as exchanges, and addresses with more than 2,000
   transfers as hubs. Hubs stay in the graph but the crawl does not expand them, and
   paths do not pass through them.
8. Add 5 unrelated control addresses with no route to a sanctioned address.

Every threshold is recorded in the snapshot under `meta.rules` and shown on the page.

**Names.** The explorer attaches names and free-text tags to many addresses. The
snapshot, the page and the store keep a name only for a hub, where it explains why
paths skip the address (for example an exchange deposit address or a named contract).
They keep no third-party tags, and no name that reads as an accusation or a personal
name. This applies to live lookups too.

**Rebuild it**

```
cd crawler
python crawl.py                # about 4,800 requests, about 50 minutes
python validate_snapshot.py    # checks the file against the format
cd ../web
npm run copy-snapshot          # copies it to web/data/ for the page
```

Python 3 standard library only. The crawler caches every response, so an interrupted
run resumes where it stopped. The cache is not in the repository.

## What it does not show

- "Either way" ignores the direction of each transfer, so a route it finds can be a
  shared counterparty and not a way money could have travelled. The page marks these
  "Mixed directions". On 500 sampled addresses, 495 had a route when direction was
  ignored, 313 had one in a single direction, and 182 (36%) had only mixed-direction
  routes. Use "Received from" or "Sent to" to ask about money flow.
- When several routes of the same length lead to one sanctioned address, the page
  shows one of them, chosen by the database, and does not say how many others exist.
- Addresses in the snapshot were collected by walking two hops out from the sanctioned
  addresses, so most of them have a short path by construction. A path is most
  informative for an address added by live lookup, and "no path" is shown by the
  control addresses.
- Money moved by smart contracts (internal transfers) is not followed, so paths stop
  at mixers, exchange contracts and bridges.
- Ethereum mainnet only.
- Only the 15 largest counterparties of each address are kept. No path in this
  snapshot does not mean no connection.
- Very active addresses are read up to a cap: ETH transfers largest first, stablecoin
  transfers newest first. Older stablecoin transfers of such addresses can be missing.
- USD figures are approximate. ETH is valued at one price, 1,432.98 USD, for all dates.
- Exchange detection is a keyword match on explorer labels. It can miss some exchanges
  and wrongly include a few addresses.
- The time-order check uses the first and last date of each flow. It can rule a route
  out. It cannot prove the money moved in that order.
- The sanctions list was taken from a third-party extraction of the US Treasury list,
  dated 20 November 2026, and was not compared with the Treasury's own file. Lists
  change.
- Only one path is shown to each sanctioned address.

## Tests

All browser tests run in headless Edge and need no network. The counts are what a
fresh clone gives.

| Command (in `web/`) | What it checks | Result on a fresh clone |
|---|---|---|
| `npm run test:node` | Database layer, live-lookup rules, live merge and the name policy, under Node | 65, 65, 30 and 74 passed |
| `npm test` | Database layer, then the page on synthetic data with known answers | 71 and 147 passed |
| `npm run test:real` | The page on the real snapshot | 40 passed |
| `npm run test:live` | One real lookup against Blockscout (uses the network, not part of `npm test`) | 10 passed when last run on 9 December |

Elsewhere: `python crawler/test_crawl.py` runs 33 unit tests on the cleaning,
combining, ranking, hub and name rules, and `store/check_store.py` runs 17 checks on
the store file.

The second `test:node` figure is 71 when the crawler's response cache is present. That
cache is about 145 MB and is not in the repository, so six cache-replay checks are
skipped on a fresh clone. One timing check in `npm test`, on the spacing of live-lookup
requests, failed once for an outside reviewer and passed on every other run; it has
not been diagnosed.

Four checks are worth knowing about:

- Path results from Relate were compared with an independent breadth-first search on
  258 synthetic queries and, separately, 1,215 queries on the real snapshot. There
  were no mismatches.
- The JavaScript used for live lookup is checked against the Python crawler on 1,439
  cases. With the crawler's response cache present it also reproduced all 7,320
  snapshot flows; that part cannot be rerun from the repository alone.
- A test asserts that the page makes no request to another site unless live lookup is
  pressed.
- The graph view is checked against the query results: the addresses and arrows drawn
  equal the union of the returned paths, and arrows point the way the money moved.

Tested in Edge and Chrome. Nothing was tested in Firefox or Safari, and touch was
tested with the browser's emulation, not on a phone. The drawing itself cannot be
navigated by keyboard; the text summary and the list below it carry the same content.

## Layout

```
data/tracehop.rl       the persistent Relate store
data/                  snapshot.json, the sanctions list as downloaded, the crawl log
store/                 builds and checks the store file; queries to try
crawler/               Python crawler, its unit tests and the snapshot validator
web/index.html         the page
web/ui/                page modules: search, graph view, path list, console, live lookup
web/src/               Relate client, worker, Cypher, time-order check, live-lookup logic
web/vendor/relate/     the Relate WebAssembly engine, version 1.6.0
web/vendor/cytoscape/  Cytoscape.js 3.35.0, used to draw the graph view
web/data/              the snapshot the page loads
web/test/              browser and Node tests
web/tools/             static server, screenshot and fixture tools
SNAPSHOT_FORMAT.md     the data contract between crawler, page and store
```

## Built with

- [Relate](https://github.com/relatedb/relate) 1.6.0: the WebAssembly build
  (`@relate/relate-wasm`) in the page, and the Python package (`relate-db`) to write
  the store file. Apache-2.0.
- [Cytoscape.js](https://js.cytoscape.org) 3.35.0 (MIT) for the graph drawing, copied
  into the repository and loaded only when a result is shown.
- Blockscout's public API for Ethereum data.
- The OFAC address lists extracted by 0xB10C's tool (MIT).
- No framework and no build step.

## How it was made

The project was started on 9 December 2026.

The author chose the use case, approved the crawl thresholds and the scope, asked for
the graph view and the hosting, and reviewed the results. Nearly all of the code,
tests and documentation were written by Claude Code, Anthropic's AI coding assistant,
working with sub-agents. Checking was done by automated tests that the AI ran, by the
independent reference checks described under "Tests", and by an AI reviewer acting as
a sceptical judge on a fresh clone.

## Licence

MIT. See [`LICENSE`](LICENSE).

The Relate engine in `web/vendor/relate/` is a separate work under the Apache License
2.0, and Cytoscape.js in `web/vendor/cytoscape/` is MIT; see the notice and licence
text in each folder. The sanctions list in `data/sources/` is US government data,
extracted with 0xB10C's MIT-licensed tool.

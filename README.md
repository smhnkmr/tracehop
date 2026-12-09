# Tracehop

Paste an Ethereum address and see the shortest routes between it and any address on
the US Treasury (OFAC) sanctions list, with the money on every hop.

Tracehop is a static web page. The graph database, [Relate](https://relatedb.ai), runs
inside the browser tab as WebAssembly. There is no server and no account.

**Try it: https://tracehop.vercel.app**

Built for the Relate by Neo4j Hackathon, theme "Context, Connected".

![The search and a result](web/screenshots/desktop-light-top.png)

## The question it answers

> How is this address connected to a sanctioned address, through which addresses, and
> how much moved along each step?

The answer is a path, so the question needs a graph. A list of an address's own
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

## Run it

You need Node.js and a Chromium-based browser (Edge or Chrome). Tested on Windows 11
with Node 22.

```
cd web
npm run serve
```

Then open http://127.0.0.1:8080/. The Relate engine and the data snapshot are already
in the repository, so nothing has to be installed or downloaded first.

The hosted copy at https://tracehop.vercel.app is the `web/` folder served as static
files by Vercel, with no build step (see `web/vercel.json` and `.vercelignore`). Every
push to `main` deploys it.

Try the three example buttons under the search box. They are picked from the loaded
graph each time: an address one hop from a sanctioned address, one two hops away, and
a control address with no path.

## How Relate is used

Relate does the path search. JavaScript only draws the result, and the drawing is
built from exactly what the queries return.

**Model.** Addresses are nodes and combined money flows are relationships:

```
(:Address {hash, flagged, hub, label, ...})-[:SENT {asset, amount, usd, count, firstAt, lastAt, txs}]->(:Address)
```

Each address also carries one role label, `:Flagged`, `:Hub` or `:Transit`, which the
path pattern uses.

**Loading.** The page reads `web/data/snapshot.json` and inserts it with
`UNWIND $rows ... CREATE` in batches of 2,000, behind a uniqueness constraint on
`Address.hash`. The 4,686 addresses and 7,320 flows load in about 2.5 to 4.5 seconds.

**The path query** (direction "either", up to 4 hops):

```cypher
MATCH (a:Address {hash: $hash})
MATCH p = ANY SHORTEST ACYCLIC (a) (()-[:SENT]-(:Transit)){0,3} ()-[:SENT]-(f:Flagged)
...
```

- `ANY SHORTEST` returns one shortest path to each sanctioned address, so the results
  are different destinations and not copies of one route.
- The hub rule is inside the pattern. Every address the path steps through must be
  `:Transit`, which excludes exchanges, contracts and other high-traffic addresses.
  Relate applies this during the search. A `WHERE` after the pattern gave wrong
  answers, because it runs after the shortest path has already been chosen.
- "Sent to" and "Received from" use the same pattern with a directed relationship.
- "Only paths in time order" adds a predicate inside the pattern, so Relate returns
  the shortest route along which the transfer dates allow the money to have moved,
  even when that route is longer.

The full statements are in [`web/src/queries.js`](web/src/queries.js). The page shows
the exact Cypher, parameters and timing under every result ("How this was answered"),
and has a read-only query console with preset queries.

**Storage mode.** The store is Relate's in-memory store in the browser
(`new RelateDb()` in a Web Worker). It is rebuilt from `web/data/snapshot.json` on
every page load. Nothing is written to disk. To inspect the graph, use the query
console on the page.

**Safety.** Queries run in a worker with a statement timeout. If a statement overruns,
the page stops the worker, starts a new one and reloads the data.

## Live lookup

The snapshot holds 4,686 addresses. For any other address, the page offers
"Look up this address on Blockscout". Pressing it fetches that one address's largest
transfers from the public Blockscout API, applies the same thresholds as the snapshot,
and merges the result into the graph in Relate inside one transaction (`MERGE` on
addresses and flows). The same path search then runs on the enlarged graph.

![A path found after a live lookup](web/screenshots/live-desktop-light-top.png)

Live lookup is opt-in. Without it the page makes no request to any other site. With
it, the only thing sent is the address, to `eth.blockscout.com`. Live additions last
until the page is reloaded.

## The data

`data/snapshot.json` was built on 9 December 2026 by the crawler in `crawler/`.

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

The exact format is in [`SNAPSHOT_FORMAT.md`](SNAPSHOT_FORMAT.md). Every threshold is
recorded in the snapshot under `meta.rules` and shown on the page.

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
- The list is the US Treasury list as of 20 November 2026. Lists change.
- Only one path is shown to each sanctioned address.

## Tests

All browser tests run in headless Edge and need no network.

| Command (in `web/`) | What it checks | Result |
|---|---|---|
| `npm run test:node` | Database layer, live-lookup rules and merge, under Node | 61, 71 and 27 passed |
| `npm test` | Database layer, then the page on synthetic data with known answers | 67 and 140 passed |
| `npm run test:real` | The page on the real snapshot | 34 passed |
| `npm run test:live` | One real lookup against Blockscout (uses the network, not part of `npm test`) | 10 passed |

In `crawler/`: `python test_crawl.py` runs 27 unit tests on the cleaning, combining,
ranking and hub rules.

Three checks are worth knowing about:

- Path results from Relate were compared with an independent breadth-first search on
  258 synthetic queries and, separately, 1,215 queries on the real snapshot. There
  were no mismatches.
- The JavaScript used for live lookup is checked against the Python crawler on 1,439
  cases, and reproduces all 7,320 snapshot flows from the crawler's cached responses.
- A test asserts that the page makes no request to another site unless live lookup is
  pressed.
- The graph view is checked against the query results: the addresses and arrows drawn
  equal the union of the returned paths, and arrows point the way the money moved.

Tested in Edge and Chrome. Nothing was tested in Firefox or Safari, and touch was
tested with the browser's emulation, not on a phone. The drawing itself cannot be
navigated by keyboard; the text summary and the list below it carry the same content.

## Layout

```
crawler/            Python crawler, its unit tests and the snapshot validator
data/               snapshot.json, the sanctions list as downloaded, the crawl log
web/index.html      the page
web/ui/             page modules: search, path drawing, neighbours, console, live lookup
web/src/            Relate client, worker, Cypher, time-order check, live-lookup logic
web/vendor/relate/  the Relate WebAssembly engine, version 1.6.0
web/vendor/cytoscape/  Cytoscape.js 3.35.0, used to draw the graph view
web/data/           the snapshot the page loads
web/test/           browser and Node tests
web/tools/          static server, screenshot and fixture tools
SNAPSHOT_FORMAT.md  the data contract between crawler and page
```

## Built with

- [Relate](https://github.com/relatedb/relate) 1.6.0, WebAssembly build
  (`@relate/relate-wasm`), Apache-2.0.
- Blockscout's public API for Ethereum data.
- The OFAC address lists extracted by 0xB10C's tool (MIT).
- [Cytoscape.js](https://js.cytoscape.org) 3.35.0 (MIT) for the graph drawing, copied
  into the repository and loaded only when a result is shown.
- No framework and no build step.

Most of the code was written with Claude Code, an AI coding assistant, and reviewed
and tested as described above.

## Licence

MIT. See [`LICENSE`](LICENSE).

The Relate engine in `web/vendor/relate/` is a separate work under the Apache License
2.0, and Cytoscape.js in `web/vendor/cytoscape/` is MIT; see the notice and licence
text in each folder. The sanctions list in
`data/sources/` is US government data, extracted with 0xB10C's MIT-licensed tool.

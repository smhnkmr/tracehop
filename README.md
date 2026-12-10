# Tracehop

Paste an Ethereum address and see the shortest routes between it and any address on
the US Treasury (OFAC) sanctions list, with the money on every hop.

**Try it: https://tracehop.vercel.app**

Built for the Relate by Neo4j Hackathon, theme "Context, Connected".

![An answer: the graph, the side panel and the Cypher bar](web/screenshots/desktop-answer.png)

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

Every search answers three questions at once:

- **Received from**: could money have come to this address from a sanctioned address?
- **Sent to**: could money from this address have reached a sanctioned address?
- **Shared counterparties**: are they linked through transfers in either direction?
  This is the weakest link, and it is listed last.

For Received from and Sent to the page also checks the dates. Each says either "N hops,
the dates fit" or "N hops, the dates do not fit", and the legs whose dates do not fit
are named in the side panel and drawn dashed. The page opens on the strongest answer:
a directed one whose dates fit, then a directed one whose dates do not, then shared
counterparties.

![Sent to: two hops, but the second leg ends 39 days before the first begins](web/screenshots/desktop-sent.png)

The page is a workbench. The graph fills the screen and draws the routes of all three
answers, with the selected one highlighted and an arrow for each flow with its
approximate value. On a wide screen money comes in on the left and goes out on the
right; on a phone it runs from top to bottom. The side panel changes
with what is selected. With nothing selected it gives the answer and every route leg
by leg, with amounts, dates and evidence transactions. Click an address to see its
transfers and its largest counterparties, and add any of them to the graph. Click an
arrow to see the transfers behind it. The Cypher bar along the bottom shows the
statement behind the answer on screen. Where the investigator's relay is switched on,
"Ask Claude" is a third column on the left of the graph (see "The investigator").

![An address selected: its transfers on the graph and its largest counterparties](web/screenshots/desktop-address.png)

A path shows that funds **could** have moved along that route. It does not show that
they did, and being near a sanctioned address is not evidence of wrongdoing. Tracehop
shows paths and amounts. It gives no score or rating.

## How it uses Relate

**Who does what**

| Part | What it does |
|---|---|
| Relate | The path search, with the hub rule and the time-ordered search applied inside the pattern. The flows on each hop, the counterparties of an address, the snapshot counts, and every query from the console, the command line or an agent. The merge of live-lookup data, in one transaction. |
| JavaScript in the page | Fetches the snapshot and inserts it into Relate. Runs the three searches for each address and picks the answer to show first. Names the legs whose dates do not fit, from the flows Relate returns, with the same rule as the search. Cleans and combines the transfers a live lookup fetches, before they are merged. Draws the graph and the side panel from what the queries return. |
| Claude, optional | The investigator (below): given a question about the searched address, it chooses which of six read-only tools the page should run next, then states typed findings, which the page checks against the graph before it shows them. It never touches the database itself. |
| Python, offline | The crawl, combining transfers into flows, choosing each address's 15 largest counterparties, and deciding which addresses are hubs. Builds the store file. |

- **Mode:** two, holding the same graph.
  - **In memory**, in the web page. Relate's WebAssembly build runs in a Web Worker in
    the visitor's browser and is loaded from `web/data/snapshot.json` on every visit.
  - **Single file**, `data/tracehop.rl`, in this repository, for anyone who wants to
    open the graph with the Relate command line, Python, or an agent over MCP.
- **Why these modes:**
  - In memory, because the page needs no database server. The address a visitor
    checks never leaves their machine unless they ask for a live lookup or ask the
    investigator a question, and nothing is kept on their computer. Relate's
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

**The path query** (Shared counterparties, up to 4 hops):

```cypher
MATCH (a:Address {hash: $hash})
MATCH p = SHORTEST 500 ACYCLIC (a) (()-[:SENT]-(:Transit)){0,3} ()-[:SENT]-(f:Flagged)
WITH f, collect({len: length(p), ns: nodes(p)}) AS seen
...
```

- `SHORTEST 500` returns, for each sanctioned address, up to 500 paths, shortest
  first. The query keeps only the shortest ones and counts the different routes among
  them; two paths that differ only in which parallel flow they use are one route.
- From those equally short routes it returns the strongest: the one whose smallest hop
  carried the most money, then the one with the larger total, then the first in
  address order, so the same search always shows the same route. The side panel says
  how many there were, for example "1 of 46 equally short routes". If all 500 paths
  are equally short there may be more, and it says "at least".
- Each result ends at a different sanctioned address, so the results are different
  destinations and not copies of one route.
- The hub rule is inside the pattern. Every address the path steps through must be
  `:Transit`. Relate applies this during the search. A `WHERE` after the pattern gave
  wrong answers, because it runs after the shortest path has already been chosen.
- "Sent to" and "Received from" use the same pattern with a directed relationship.
- For those two the page first runs the pattern with a time-order predicate inside
  it, so Relate returns the shortest routes along which the transfer dates allow the
  money to have moved, even when they are longer. The count and the choice of the
  strongest are then among those routes only. Only when that finds nothing does it run
  the plain pattern, and then it says the dates do not fit.

The full statements are in [`web/src/queries.js`](web/src/queries.js). The Cypher bar
at the bottom of the page shows the statement behind the answer on screen and its time
in Relate. Opened, it lists every statement that produced the answer, with parameters
and timing ("How this was answered"), and holds a read-only query console with preset
queries.

![The Cypher bar opened](web/screenshots/desktop-query.png)

### Why a graph database

At this size, 4,686 addresses, a graph database is not the only way to get an answer.
A plain breadth-first search gives the same hop count when direction is ignored, and
we used one to check Relate's results. What Relate carries here:

- **The time-ordered directed search.** The date condition has to hold during the
  search, so that a longer route is returned when the shortest one is out of order. In
  hand-written code that is a search over addresses and time windows together.
- **The hub rule inside the pattern.** Written the obvious way, as a `WHERE` after the
  pattern, the query runs without error and returns fewer results. Run for every
  one of the 4,686 addresses in the snapshot, it lost at least one reachable sanctioned
  address for 1,299 of them, 3,186 in total, and gave a different nearest hop count for
  17. Nothing in its output shows that anything is missing.
- **One statement returns the route and every flow on each hop**, so the answer and
  its evidence come from the same query. The same statement also counts the equally
  short routes and picks the strongest.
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

![An address outside the snapshot, with the lookup offered and not pressed](web/screenshots/desktop-not-found.png)

`web/screenshots/live-fixture-desktop.png` shows what a finished lookup looks like.
It was taken against the tests' stand-in for Blockscout on synthetic data, so no real
address is in it.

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

Try the three example buttons on the empty graph. They are picked from the loaded
graph each time: the two longest routes the snapshot has to show, and a control
address with no route. On this snapshot that is an address four hops from a sanctioned
address and one three hops to one, counted by the shortest route in one direction
whose dates fit. (Counted in either direction, almost every address is one or two hops
away, because the crawl goes two hops out.) Then:

- Switch between Received from, Sent to and Shared counterparties, in the bar or in
  the side panel. The graph keeps all three and highlights the one you chose; the
  answers often differ.
- Click an address or an arrow on the graph, or any address or amount in the side
  panel. Click empty space on the graph to go back to the answer.
- Paste a sanctioned address from `data/sources/sanctioned_addresses_ETH.txt`, for
  example `0x4f47bc496083c727c5fbe3ce9cdf2b0f6496270c`, which is four hops from two
  other sanctioned addresses through shared counterparties.
- Paste any Ethereum address that is not in the snapshot to be offered the live lookup.
- Open "About the data" for the snapshot's counts, dates, method and limits.
- In "Ask Claude", left of the graph, ask a question about the address you traced.
  It needs an API key; see "The investigator" below.

A link can name an address, a hop limit and the answer to show, for example
`#address=0x4f47bc496083c727c5fbe3ce9cdf2b0f6496270c&hops=4&direction=shared`. The
page keeps the link in the address bar up to date.

The examples in this README name only addresses that are on the sanctions list.

The hosted copy at https://tracehop.vercel.app is the `web/` folder served as static
files by Vercel, with no build step, plus one Vercel Function, the investigator's relay
(`web/api/investigate.js`). Every push to `main` deploys it.

### The store file

With the [Relate command line](https://relatedb.ai/docs/get-started/install/)
installed, from the repository root:

```
relate --database data/tracehop.rl --read-only --mode table "MATCH (a:Address) UNWIND labels(a) AS label RETURN label, count(*) AS nodes ORDER BY nodes DESC"
```

| label | nodes |
|---|---|
| Address | 4686 |
| Transit | 3805 |
| Hub | 781 |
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

The repository's [`.mcp.json`](.mcp.json) starts that server for an agent opened in
the repository, such as Claude Code, which asks before it uses a project's server in
an interactive session. It needs the `relate` command on the PATH. The server offers
`get_schema` and `read_cypher`, and no write tool.

[`AGENTS.md`](AGENTS.md) tells the agent how to answer: the statements for the three
questions, with the hub rule inside the pattern, the time-ordered search first and the
strongest of equally short routes; how to read the rows; the wording the page uses;
and the limits. An agent that writes its own query will probably put the hub rule in
a `WHERE`, which loses results as described under "Why a graph database".

`npm run test:agents` in `web/` starts the server from `.mcp.json`, runs the guide's
statements through it for the example addresses, 0x5a14…8f51 and 30 others, and
compares every row with the page's own query. On 10 December it gave 5 passed, with
141 rows compared. No agent was asked a question as part of that test.

## The investigator

"Ask Claude" is a column of its own on the left of the graph, so the screen reads left
to right: the question, the graph, the details. Before a search it says what it does;
once you trace an address it takes a question in plain words about that address, such
as "Where could money to this address have come from, and do the dates fit?". Claude
(Anthropic's model) answers it in visible steps. Each step is a tool call that the page
runs against Relate in the tab: the Cypher bar shows the statement and its time in
Relate, the canvas highlights the addresses and arrows the step read, and the panel
lists the steps as they happen. Claude finishes with typed findings, and the page
checks every one against the graph before it shows it.

**The tools.** All six run in the browser. Their schemas are in
`web/src/investigator-spec.js`, with the system prompt.

| Tool | What the page does |
|---|---|
| `trace` | The page's own route search for one direction and hop limit: for Received from and Sent to, the routes whose dates fit first, then any route |
| `describe_address` | The address's flags and counts, and its largest counterparties each way |
| `flows_between` | Every flow between two addresses, both ways |
| `read_cypher` | One read-only statement, through the same read-only path as the query console, at most 50 rows |
| `lookup_address` | The live Blockscout lookup, for an address in the graph that was not read in full. At most 2 per investigation, enforced by the page |
| `submit_findings` | Ends the run with findings, each one sentence plus a typed claim |

**How findings are checked.** `web/src/investigator-check.js` runs read-only Cypher, and
no model, for each claim:

- A route: every leg has a flow the right way, no address between the ends is a hub,
  the far end is on the sanctions list, the hop count is right, and "the dates fit" or
  "do not fit" agrees with the rule the page uses.
- A flow: it exists in that asset, its amount is within 0.5% or 0.01 units, its first
  and last dates are the ones claimed, and a named transaction hash is one of the up to
  three stored for it.
- An attribute (sanctioned, hub, expanded, truncated): the address has that value.
- An absence: the page's own route search, run again, finds nothing.
- An interpretation has no claim to check. It is shown apart, marked "not checked".

A finding that fails is shown flagged, as "Claude claimed, but the graph does not show",
with the check that failed, and a notice at the top says how many failed. Selecting a
finding highlights its evidence on the canvas.

![Ask Claude after a run: the findings, each with its checks, beside the graph and the answer](web/screenshots/investigator-findings.png)

![A run where two of three checkable findings fail their checks and are marked "Not confirmed"](web/screenshots/investigator-not-confirmed.png)

Both screenshots show synthetic test data and the scripted model the tests use, not
Claude: the question names the script it picks ("Scripted: normal", "Scripted:
wrong"), and the second script makes wrong claims on purpose.

**Where it sits.** On a screen 1,200 px wide or wider the panel is a 340 px column, and
the question field and suggested questions are on the first screen without scrolling.
"Hide" in its header gives its width back to the graph, and "Ask Claude" in the
graph's top-left corner brings it back; the page remembers the choice for the tab.
Between 900 and 1,200 px it opens over the graph instead and starts closed. On a phone
it sits under the graph and above the side panel. Selecting an address or an arrow
changes only the side panel, so a finished investigation stays in view. With the
column open the graph draws routes from top to bottom when it is narrower than
760 px, where left to right would make a long route too small to read. On a copy of
the site without the relay (the page asks once, at start-up) the column is absent and
the page has its two columns.

**What leaves the browser.** The page shows this next to the question field: "Your
question and the graph rows the model reads are sent through this site's relay to
Anthropic's Claude. The database and every query run in this browser." Concretely, the
page sends the question, the searched address and hop limit, and the result of each
tool call (addresses, flags, public hub labels, flows and dates). It sends nothing
until the visitor asks.

**Architecture.** The browser never calls the model API and never holds a key. The loop
runs in the page; each turn is one POST to `/api/investigate`, a stateless Vercel
Function (`web/api/investigate.js`, Node.js). The function adds the key, sends one
Messages API request with streaming, and streams the reply back as NDJSON. It fixes the
model, system prompt, tools, effort and `max_tokens`, and ignores any value a client
sends for them. The request uses `claude-opus-5-5` (or `TRACEHOP_MODEL`), effort
"medium", strict tool schemas with eager input streaming (the page validates every tool
input against its schema), `tool_choice` auto, prompt caching on the tools and system
prompt and on the conversation so far, and server-side fallback on a refusal
(`fallbacks: "default"`). Effort is medium because at low effort the model tends to
stop early and claim figures it has not read, which the checker then flags, and at
high effort each step takes longer while someone watches.

**The relay's protections.** It answers only POST requests with a JSON body from this
site's own pages. It is off unless `INVESTIGATOR_ENABLED` is `1` and a key is set, and
then says the investigator is not available. It caps the body size, the number of
messages and assistant turns (12), and `max_tokens` (8,000), and it refuses messages
with roles or block types this feature does not use. It never logs message contents or
the key. Its rate limits, 40 requests per 10 minutes per IP address and 400 per hour
and 2,000 per day per instance, are best effort: they live in one instance's memory,
so they reset when it restarts and are not shared between instances. The hard backstop
is the spend limit on the API key, set in the Claude Console.

**Limits.** At most 12 steps and 2 live lookups per investigation. A new search or a
change of hop limit stops a running investigation, and so does the Stop button. A lookup
adds to the graph, but the drawing keeps the answer from before until you trace again
(the page offers a button). The checker confirms what the graph holds; it cannot tell
whether a confirmed route means anything, and the same caveats apply as to every route.

**Run it locally.** Judges supply their own key. In `web/`:

```
npm install
ANTHROPIC_API_KEY=<your key> INVESTIGATOR_ENABLED=1 npm run serve
```

(On Windows PowerShell: `$env:ANTHROPIC_API_KEY="<your key>"; $env:INVESTIGATOR_ENABLED="1"; npm run serve`.)
Then open http://127.0.0.1:8080/, trace an address and ask a question. Optional:
`TRACEHOP_MODEL` sets another model. Without the two variables the page works as before
and the page shows no "Ask Claude" column. There is no field for a key in the page.

`npm run serve -- --fake-model test-data/investigator-scripts.json` runs the relay on
the scripted model the tests use instead: no key and no network. Its scenarios are
picked by text in the question, such as "Scripted: normal" on the synthetic data
(`?data=synthetic`, address `0xfeed000000000000000000000000000000000003`).

`node tools/investigator-smoke.mjs` (with `ANTHROPIC_API_KEY` set) runs one real
investigation headless on the real snapshot and prints the steps, the findings with
their check results, the token usage and any errors. Options: `--address`,
`--question`, `--hops`. It spends real tokens.

`node tools/investigator-screenshots.mjs` retakes the `investigator-*.png` screenshots
with the scripted model on synthetic data. With `--real-model` (and `ANTHROPIC_API_KEY`
set) it takes the same shots on the real snapshot with Claude, as
`investigator-real-*.png`, and spends real tokens; that mode has not been run yet.

Measured on 10 December 2026 with that script, Claude Opus 5.5 and the real snapshot:
five investigations (a route with dates that fit, a control address with no route, an
address with 46 equally short routes, an off-topic request, and one that asked for a
live lookup) took 1 to 4 requests and 12 to 61 seconds each, and used 4,600 to 40,700
input tokens and 300 to 3,900 output tokens. The page confirmed all 27 checkable
findings; the off-topic request was declined in one step. Five runs show that the
loop works, not how often the model is right.

**The hosted site.** In the Vercel project (Root Directory `web/`, framework preset
Other, no build command), set `ANTHROPIC_API_KEY` (as a sensitive variable) and
`INVESTIGATOR_ENABLED=1` for Production, and optionally `TRACEHOP_MODEL`, then
redeploy. `web/package.json` is now deployed so that Vercel installs the relay's one
dependency; it has no build script, so the static files are served as before. Set
`INVESTIGATOR_ENABLED` to anything else, or remove the key, to switch the investigator
off.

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
| Hubs that paths do not pass through | 781 |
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
7. Mark as hubs: contracts, addresses whose explorer name or tag marks an exchange or
   another service (a hot wallet, payment processor, swap service, market maker or
   mining pool, by a list of keywords), and addresses with more than 2,000 transfers.
   Hubs stay in the graph but the crawl does not expand them, and paths do not pass
   through them.
8. Add 5 unrelated control addresses with no route to a sanctioned address.

Every threshold is recorded in the snapshot under `meta.rules` and shown on the page.

The keyword list was widened after the crawl, on 10 December 2026, when a review found
that it missed names such as "Circle: Hot Wallet". `crawler/rehub_snapshot.py`
applied the new list to the snapshot from the crawler's cached responses, with no new
requests: 21 more addresses became hubs (781 in all). Three of them (an instant-exchange
service, a mining pool and a swap service's hot wallet) had been inside a route the
page showed for 67 addresses. All 21 are two hops out and were never expanded, so a new
crawl would read the same addresses and flows.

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

- "Shared counterparties" ignores the direction of each transfer, so a route it finds
  can be a shared counterparty and not a way money could have travelled. The page
  marks these "Mixed directions", and says so when a shared route happens to run one
  way throughout. Of the 4,686 addresses in the snapshot, 4,618 have a route when
  direction is ignored, 2,942 have one in a single direction, and 1,676 (36% of 4,618)
  have only mixed-direction routes. Received from and Sent to are the answers about
  money flow.
- When several routes of the same length lead to one sanctioned address, the page
  shows one, the strongest, and says how many there are. The others are not drawn.
  "Strongest" is about amounts only: the route whose smallest hop carried the most.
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
- Hub detection uses three signals: a keyword match on explorer names and tags, the
  contract flag, and more than 2,000 transfers. It can still miss services, such as an
  exchange wallet with no name on the explorer, and it can wrongly include a few
  addresses. A missed service can sit inside a route, and such a route says little.
- The time-order check uses the first and last date of each flow. When it says the
  dates do not fit, that holds for the transfers this snapshot holds: a flow adds up
  many transfers, and some addresses have more transfers than the crawler read. When
  it says they fit, that does not prove the money moved in that order.
- The sanctions list was taken from a third-party extraction of the US Treasury list,
  dated 20 November 2026, and was not compared with the Treasury's own file. Lists
  change.
- Only one route is shown to each sanctioned address, and three per answer unless you
  ask for up to ten.

## Tests

All browser tests run in headless Edge and need no network. The counts are what a
fresh clone gives.

| Command (in `web/`) | What it checks | Result on a fresh clone |
|---|---|---|
| `npm run test:node` | Database layer, live-lookup rules, live merge, the name policy, the investigator's checker and its relay, under Node | 70, 67, 30, 74, 21 and 13 passed |
| `npm test` | Database layer, then the page on synthetic data with known answers, including the investigator with a scripted model | 76 and 208 passed |
| `npm run test:real` | The page on the real snapshot | 54 passed |
| `npm run test:agents` | The statements in `AGENTS.md`, through Relate's MCP server from `.mcp.json`, against the page's query (needs `relate` on the PATH; not part of `npm test`) | 5 passed |
| `npm run test:live` | One real lookup against Blockscout (uses the network, not part of `npm test`) | 10 passed when last run on 9 December, before the page was rebuilt; not run since |

Elsewhere: `python crawler/test_crawl.py` runs 35 unit tests on the cleaning,
combining, ranking, hub and name rules, and `store/check_store.py` runs 18 checks on
the store file.

The second `test:node` figure is 73 when the crawler's response cache is present. That
cache is about 145 MB and is not in the repository, so six cache-replay checks are
skipped on a fresh clone. The live-lookup pacing check reads the request start times
on the page's own clock (at least 500 ms apart) and allows 400 ms at the fixture
server, where arrival times jitter.

Four checks are worth knowing about:

- Path results from Relate were compared with an independent breadth-first search on
  279 synthetic queries and, separately, 1,215 queries on the real snapshot. There
  were no mismatches.
  `store/check_store.py` also counts the equally short routes by enumerating them
  over the snapshot file, for 45 addresses (the 502 routes behind 54 results with
  ties), and checks that the route shown carried the most on its smallest hop.
- The JavaScript used for live lookup is checked against the Python crawler on 1,549
  cases. With the crawler's response cache present it also reproduced all 7,320
  snapshot flows; that part cannot be rerun from the repository alone.
- A test asserts that the page makes no request to another site unless live lookup is
  pressed. The investigator's requests go only to the page's own origin.
- The investigator is tested with a scripted model served through the real relay
  code: a normal run, wrong claims (a route through a hub, a wrong amount) flagged and
  not shown as fact, the lookup budget against the stand-in Blockscout API, Stop, a
  hop-limit change, a refusal, the step limit, a fallback, parallel tool calls answered
  in one message, and the relay switched off. The layout checks cover the panel at
  1280 x 720 (field and suggestions in the window), the start screen, Hide and show,
  1024, 1920 and 360 px wide, and the two-column page when the relay is off. No test
  calls the Claude API.
- The graph is checked against the query results: the addresses and arrows drawn
  equal the union of the three answers' routes, arrows point the way the money moved,
  and only the selected answer's arrows are highlighted. The three answers, the
  answer shown first and the "dates fit" or "do not fit" status are checked against
  the rule written out independently in the test, for every planted case.

Tested in Edge and Chrome. Nothing was tested in Firefox or Safari, and touch was
tested with the browser's emulation, not on a phone. The drawing itself cannot be
navigated by keyboard; the side panel carries the same content, and every address and
flow of the selected answer is a button there.

## Layout

```
AGENTS.md              how a coding agent answers the three questions from the store
.mcp.json              starts Relate's read-only MCP server on the store
data/tracehop.rl       the persistent Relate store
data/                  snapshot.json, the sanctions list as downloaded, the crawl log
store/                 builds and checks the store file; queries to try
crawler/               Python crawler, its unit tests and the snapshot validator
web/index.html         the page
web/api/               investigate.js, the investigator's relay (a Vercel Function)
web/ui/                page modules: the canvas, the side panel, the query bar, the
                       rules for the three answers, search suggestions, live lookup,
                       the investigator
web/src/               Relate client, worker, Cypher, time-order check, live-lookup
                       logic, the investigator's tools, spec and checker
web/vendor/relate/     the Relate WebAssembly engine, version 1.6.0
web/vendor/cytoscape/  Cytoscape.js 3.35.0, used to draw the graph
web/vendor/fonts/      Public Sans and IBM Plex Mono, Latin subset
web/data/              the snapshot the page loads
web/test/              browser and Node tests
web/tools/             local server (with the relay), scripted model, smoke run,
                       screenshot and fixture tools
web/screenshots/       the screenshots, made by tools/screenshots.mjs,
                       tools/graph-screenshots.mjs and tools/investigator-screenshots.mjs
SNAPSHOT_FORMAT.md     the data contract between crawler, page and store
```

## Built with

- [Relate](https://github.com/relatedb/relate) 1.6.0: the WebAssembly build
  (`@relate/relate-wasm`) in the page, and the Python package (`relate-db`) to write
  the store file. Apache-2.0.
- [Cytoscape.js](https://js.cytoscape.org) 3.35.0 (MIT) for the graph drawing, copied
  into the repository and loaded only when an answer is shown.
- [Public Sans](https://github.com/uswds/public-sans) for the interface and
  [IBM Plex Mono](https://github.com/IBM/plex) for addresses, amounts and Cypher (both
  SIL Open Font License 1.1), the Latin-subset files from the Fontsource npm packages,
  copied into the repository so the page loads its fonts from its own site.
- Blockscout's public API for Ethereum data.
- [Anthropic TypeScript SDK](https://github.com/anthropics/anthropic-sdk-typescript)
  (`@anthropic-ai/sdk`) 1.19.0 (Apache-2.0), used only by the investigator's relay to
  call Claude through the Claude API.
- The OFAC address lists extracted by 0xB10C's tool (MIT).
- No framework and no build step for the page.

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
2.0, Cytoscape.js in `web/vendor/cytoscape/` is MIT, and the Public Sans and IBM Plex
Mono fonts in `web/vendor/fonts/` are under the SIL Open Font License 1.1; see the
notice and licence text in each folder. The sanctions list in `data/sources/` is US government data,
extracted with 0xB10C's MIT-licensed tool.

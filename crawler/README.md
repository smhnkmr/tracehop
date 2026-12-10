# Crawler

Builds `data/snapshot.json` (format: `../SNAPSHOT_FORMAT.md`): Ethereum addresses and money flows within two hops of
US-sanctioned addresses, plus 5 unrelated control addresses. Python standard library only.

## What it does

1. Downloads the OFAC ETH address list (`data/sources/`) and its last-update date.
2. Round 1 expands every sanctioned address (page caps under "Reading rules" below).
3. Round 2 expands up to 600 non-hub hop-1 addresses (largest flow to the seeds first). Hubs (contracts, exchange
   labels, more than 2000 transfers) are kept but never expanded.
4. Labels hop-2 addresses from the `from`/`to` objects of the rows already read (no extra calls), picks 5 control addresses from a recent block and expands them.
5. Writes `data/snapshot.json` and `data/crawl_log.json` (counts, failures, call totals).

Code layout: `crawl_logic.py` holds the pure functions (cleaning, combining, ranking, hub decision);
`crawl.py` is the network code and orchestration.

## Run

```
cd crawler
python crawl.py                      # resumable; rerun until it prints DONE
python test_crawl.py                 # unit tests
python validate_snapshot.py          # checks data/snapshot.json against the format
python rehub_snapshot.py             # applies a changed hub rule from the cache, no requests
```

`rehub_snapshot.py` decides hub status again for every address from the cached profiles, counters and
transfer rows, with the current `EXCHANGE_KEYWORDS`, and rewrites only `hub`, `hubReason`, `label` and
`meta.counts.hubs`. It stops if a change would have altered which addresses the crawl expanded; then rerun
`crawl.py` instead. With the keywords of the crawl itself it changes nothing.

Every API response is cached under `data/cache/` (errors are never cached), so a rerun repeats no finished work and
rebuilds the same snapshot. Failed addresses are listed in `data/crawl_log.json` under `failures`; rerun to retry them.
Delete `data/cache/` for a cold run.

## Time

A cold run made about 4,800 requests in about 50 minutes (5 worker threads, one request started at a time, spaced
0.25 to 0.5 s from the `x-ratelimit-*` headers; no 429s). A rerun from the cache takes about a minute.

Reading rules (Blockscout v2 only, never the bulk `/api?module=account` endpoint, which bans after about 10 calls):
ETH transfers largest-first (10 pages for seeds, 4 otherwise, 50 per page, stopping once values drop under 0.05 ETH);
each whitelisted token newest-first through the `token=` filter (6 pages for seeds, 2 otherwise).

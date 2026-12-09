"""Crawl Ethereum addresses within two hops of US-sanctioned addresses.

Usage: python crawl.py          (resumable; every API response is cached in data/cache)
Writes data/snapshot.json and data/crawl_log.json. Standard library only.
"""
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="backslashreplace")

import hashlib
import json
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

import crawl_logic as L

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
DATA = os.path.join(ROOT, "data")
CACHE = os.path.join(DATA, "cache")
SOURCES = os.path.join(DATA, "sources")
BASE = "https://eth.blockscout.com"
UA = "address-graph-research/0.1"
LIST_URL = ("https://raw.githubusercontent.com/0xB10C/ofac-sanctioned-digital-currency-addresses/"
            "lists/sanctioned_addresses_ETH.txt")
COMMITS_URL = ("https://api.github.com/repos/0xB10C/ofac-sanctioned-digital-currency-addresses/"
               "commits?sha=lists&per_page=1")

V2 = BASE + "/api/v2"
PAGE_SIZE = 50
ETH_PAGES_SEED, ETH_PAGES_OTHER = 10, 4
TOKEN_PAGES_SEED, TOKEN_PAGES_OTHER = 6, 2
MAX_HOP1_EXPANSIONS = 600
N_CONTROLS = 5
WORKERS = 5
SLOW_INTERVAL = 0.5   # 2 requests per second
FAST_INTERVAL = 0.25  # only when the headers show a large, mostly unused budget
MAX_PROJECTED_SECONDS = 2.5 * 3600
CHECKSUM = {  # the token filter takes the contract address; whitelist matching itself is case-insensitive
    "USDT": "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    "USDC": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    "DAI": "0x6B175474E89094C44Da98b954EedeAC495271d0F",
}


class FetchError(Exception):
    pass


class Api:
    def __init__(self):
        self.last = 0.0
        self.calls = 0
        self.hits = 0
        self.interval = SLOW_INTERVAL
        self.remaining = None
        self.reset_ms = None
        self.limit = None
        self.rate_limited = 0
        self.lock = threading.Lock()

    def _key(self, url):
        h = hashlib.sha1(url.encode("utf-8")).hexdigest()
        return os.path.join(CACHE, h[:2], h + ".json")

    def _note_headers(self, h):
        def num(k):
            v = h.get(k)
            return int(v) if v and v.isdigit() else None
        self.limit, self.remaining, self.reset_ms = num("x-ratelimit-limit"), num("x-ratelimit-remaining"), num("x-ratelimit-reset")
        if self.limit and self.limit >= 100 and self.remaining is not None and self.remaining > self.limit * 0.5:
            self.interval = FAST_INTERVAL
        else:
            self.interval = SLOW_INTERVAL

    def get(self, url, validate=None, accept404=False):
        """Return parsed JSON (cached on disk). None for an accepted 404 (not cached)."""
        path = self._key(url)
        if os.path.exists(path):
            try:
                with open(path, encoding="utf-8") as f:
                    body = json.load(f)["body"]
                self.hits += 1
                return body
            except Exception:
                pass
        last_err = None
        for attempt in range(6):
            with self.lock:  # one request starts at a time, spaced by the pacing interval
                wait = self.interval - (time.time() - self.last)
                if wait > 0:
                    time.sleep(wait)
                if self.remaining is not None and self.remaining <= 5:
                    time.sleep(min((self.reset_ms or 3000) / 1000.0 + 0.3, 120))
                    self.remaining = None
                self.last = time.time()
                self.calls += 1
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
            try:
                with urllib.request.urlopen(req, timeout=60) as r:
                    with self.lock:
                        self._note_headers(r.headers)
                    body = json.loads(r.read().decode("utf-8"))
                if validate:
                    validate(body)
                os.makedirs(os.path.dirname(path), exist_ok=True)
                tmp = path + ".tmp"
                with open(tmp, "w", encoding="utf-8") as f:
                    json.dump({"url": url, "body": body}, f)
                os.replace(tmp, path)
                return body
            except urllib.error.HTTPError as e:
                if e.code == 404 and accept404:
                    return None
                last_err = f"HTTP {e.code}"
                if e.code == 429:
                    with self.lock:
                        self.rate_limited += 1
                    rs = e.headers.get("x-ratelimit-reset")
                    wait_s = min(int(rs) / 1000.0 + 1, 3600) if rs and rs.isdigit() else 5 * (attempt + 1)
                    print(f"  429 rate limited; sleeping {wait_s:.0f}s", flush=True)
                    with self.lock:  # everyone waits out the window
                        time.sleep(wait_s)
                        self.remaining = None
                else:
                    time.sleep(2 * (attempt + 1))
            except Exception as e:  # network, JSON, validation
                last_err = f"{type(e).__name__}: {e}"
                time.sleep(2 * (attempt + 1))
        raise FetchError(f"{url} -> {last_err}")


api = Api()
failures = []


def fail(what, err):
    failures.append({"what": what, "error": str(err)[:300]})
    print(f"  FAILURE {what}: {str(err)[:200]}")


def items_validate(body):
    if not isinstance(body, dict) or not isinstance(body.get("items"), list):
        raise ValueError(f"bad body: {str(body)[:120]}")


def next_url(base, body):
    nxt = body.get("next_page_params")
    if not nxt:
        return None
    q = urllib.parse.urlencode({k: v for k, v in nxt.items() if v is not None})
    return f"{base}&{q}"


def fetch_eth(addr, cap):
    """ETH transactions largest-first. Stops when a page dips below the ETH threshold or at the cap."""
    base = f"{V2}/addresses/{addr}/transactions?sort=value&order=desc"
    url, items, truncated = base, [], False
    for page in range(1, cap + 1):
        body = api.get(url, validate=items_validate)
        items.extend(body["items"])
        if any(int(i.get("value") or 0) < L.MIN_ETH_WEI for i in body["items"]):
            break
        url = next_url(base, body)
        if url is None:
            break
        if page == cap:
            truncated = True
    return items, truncated


def fetch_tokens(addr, token, cap):
    base = f"{V2}/addresses/{addr}/token-transfers?type=ERC-20&token={token}"
    url, items, truncated = base, [], False
    for page in range(1, cap + 1):
        body = api.get(url, validate=items_validate)
        items.extend(body["items"])
        url = next_url(base, body)
        if url is None:
            break
        if page == cap:
            truncated = True
    return items, truncated


def get_profile(addr):
    return api.get(f"{V2}/addresses/{addr}", accept404=True)


def get_counters(addr):
    return api.get(f"{V2}/addresses/{addr}/counters", accept404=True)


def expand(addr, is_seed, price, has_tokens):
    """Fetch, clean, combine, rank. Returns dict(flows, top, truncated, parties)."""
    eth_items, truncated = fetch_eth(addr, ETH_PAGES_SEED if is_seed else ETH_PAGES_OTHER)
    transfers = L.clean_eth_items(eth_items)
    parties = L.collect_parties(eth_items)
    if has_tokens:
        for sym in L.TOKENS:
            its, t = fetch_tokens(addr, CHECKSUM[sym], TOKEN_PAGES_SEED if is_seed else TOKEN_PAGES_OTHER)
            transfers += L.clean_token_items(its)
            parties.update(L.collect_parties(its))
            truncated = truncated or t
    flows = L.combine_transfers(transfers, price)
    kept, top = L.keep_top_flows(addr, flows)
    return {"flows": kept, "top": top, "truncated": truncated,
            "parties": {a: parties[a] for a in top if a in parties}}


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_state():
    p = os.path.join(DATA, "run_state.json")
    if os.path.exists(p):
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    return {"totalCalls": 0, "totalSeconds": 0.0, "runs": 0}


def save_state(st):
    with open(os.path.join(DATA, "run_state.json"), "w", encoding="utf-8") as f:
        json.dump(st, f, indent=1)


def download_sources():
    os.makedirs(SOURCES, exist_ok=True)
    lp = os.path.join(SOURCES, "sanctioned_addresses_ETH.txt")
    mp = os.path.join(SOURCES, "list_meta.json")
    if not os.path.exists(lp):
        req = urllib.request.Request(LIST_URL, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=60) as r:
            text = r.read().decode("utf-8")
        with open(lp, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
        api.calls += 1
    if not os.path.exists(mp):
        req = urllib.request.Request(COMMITS_URL, headers={"User-Agent": UA, "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=60) as r:
            c = json.loads(r.read().decode("utf-8"))
        api.calls += 1
        date = c[0]["commit"]["committer"]["date"][:10]
        with open(mp, "w", encoding="utf-8") as f:
            json.dump({"listUpdatedAt": date, "commitDate": c[0]["commit"]["committer"]["date"]}, f)
    with open(lp, encoding="utf-8") as f:
        seeds = []
        for line in f:
            a = line.strip().lower()
            if a and a not in seeds:
                seeds.append(a)
    with open(mp, encoding="utf-8") as f:
        meta = json.load(f)
    return seeds, meta["listUpdatedAt"]


def main():
    t_start = time.time()
    os.makedirs(CACHE, exist_ok=True)
    state = load_state()
    seeds, list_date = download_sources()
    seedset = set(seeds)
    print(f"seeds: {len(seeds)} (list updated {list_date})")

    stats = api.get(f"{V2}/stats")
    price = float(stats["coin_price"])
    blocks = api.get(f"{V2}/main-page/blocks")
    latest_block = int(blocks[0]["height"])
    print(f"ETH price {price}  latest block {latest_block}")

    rec = {}  # address -> record

    def get_rec(a):
        if a not in rec:
            rec[a] = {"hash": a, "flagged": a in seedset, "hop": None, "control": False,
                      "isContract": None, "hub": False, "hubReason": None, "label": None,
                      "tags": [], "expanded": False, "truncated": False,
                      "txCount": None, "tokenTransferCount": None, "profiled": False}
        return rec[a]

    all_flows = {}

    def add_flows(flows):
        for fid, f in flows.items():
            all_flows[fid] = L.merge_flow(all_flows.get(fid), f)

    def apply_parties(parties):
        """Label counterparties from the from/to objects of rows already read (no extra calls)."""
        for a, info in parties.items():
            r = get_rec(a)
            if r["profiled"]:
                continue
            s_ = L.profile_summary(info)
            reason = L.hub_decision(info, None)
            r.update(isContract=s_["isContract"], label=s_["label"], tags=s_["tags"],
                     hub=reason is not None, hubReason=reason)

    profiles = {}

    def apply_profile(a, prof, cnt):
        """Fill the record from a fetched profile + counters; return hub reason."""
        r = get_rec(a)
        profiles[a] = prof
        s_ = L.profile_summary(prof)
        r.update(isContract=s_["isContract"], label=s_["label"], tags=s_["tags"], profiled=True)
        if cnt:
            r["txCount"] = int(cnt.get("transactions_count") or 0)
            r["tokenTransferCount"] = int(cnt.get("token_transfers_count") or 0)
        reason = L.hub_decision(prof, cnt)
        r["hub"] = reason is not None
        r["hubReason"] = reason
        return reason

    def work(a, is_seed):
        """Network-only job, safe to run in a thread. Returns a result dict; exceptions are captured."""
        out = {"a": a, "prof": None, "cnt": None, "ex": None, "err": None}
        try:
            out["prof"] = get_profile(a)
            out["cnt"] = get_counters(a)
            reason = L.hub_decision(out["prof"], out["cnt"])
            if is_seed or not reason:
                toks = bool(out["prof"] and out["prof"].get("has_token_transfers"))
                out["ex"] = expand(a, is_seed, price, toks if out["prof"] is not None else False)
        except Exception as e:
            out["err"] = e
        return out

    pool = ThreadPoolExecutor(max_workers=WORKERS)

    def has_tokens(a):
        p = profiles.get(a)
        return bool(p and p.get("has_token_transfers"))

    def projection_check(label, done, total_est, t0, calls0):
        calls = api.calls - calls0
        if calls < 50:
            return
        per_call = (time.time() - t0) / calls
        proj = per_call * total_est
        print(f"  PROJECTION ({label}): {per_call:.2f}s/call measured over {calls} calls, "
              f"~{total_est} calls expected -> {proj / 3600:.2f}h total", flush=True)
        if proj > MAX_PROJECTED_SECONDS:
            with open(os.path.join(DATA, "crawl_log.json"), "w", encoding="utf-8") as f:
                json.dump({"stopped": "projection over 2.5h", "checkpoint": label, "doneExpansions": done,
                           "secondsPerCall": per_call, "callsMeasured": calls, "callsExpected": total_est,
                           "projectedHours": proj / 3600, "failures": failures}, f, indent=1)
            print("STOPPED: projected run time exceeds 2.5 hours")
            sys.exit(3)

    # ---- Round 1: seeds
    print("== round 1: seeds")
    seed_exp = {}
    t_seed0, calls_seed0 = time.time(), api.calls
    for i, res in enumerate(pool.map(lambda x: work(x, True), seeds)):
        a = res["a"]
        r = get_rec(a)
        r["hop"] = 0
        if res["err"]:
            fail(f"seed {a}", res["err"])
        else:
            apply_profile(a, res["prof"], res["cnt"])
            ex = res["ex"]
            seed_exp[a] = ex
            r["expanded"] = True
            r["truncated"] = ex["truncated"]
            add_flows(ex["flows"])
            apply_parties(ex["parties"])
        if (i + 1) % 10 == 0:
            print(f"  seeds {i + 1}/{len(seeds)}  calls={api.calls} hits={api.hits} "
                  f"remaining={api.remaining}/{api.limit} elapsed={time.time() - t_start:.0f}s", flush=True)
        if i + 1 == 100:
            per_seed = (api.calls - calls_seed0) / 100.0
            est = per_seed * len(seeds) + MAX_HOP1_EXPANSIONS * 9 + 300
            projection_check("100 seeds", 100, int(est), t_seed0, calls_seed0)

    # hop-1 candidates scored by USD flow with seeds
    score1 = {}
    for a, ex in seed_exp.items():
        for f in ex["flows"].values():
            other = f["to"] if f["from"] == a else f["from"]
            if other in seedset:
                continue
            score1[other] = score1.get(other, 0.0) + f["usd"]
    hop1 = sorted(score1, key=lambda x: (-score1[x], x))
    for h in hop1:
        get_rec(h)["hop"] = 1
    print(f"hop-1 addresses: {len(hop1)}")

    # ---- Round 2
    print("== round 2: hop-1 expansions")
    n_exp = 0
    round2 = {}
    t_r2, calls_r2 = time.time(), api.calls
    queue = [h for h in hop1 if not rec[h]["hub"]]  # contracts / exchange labels seen in rows are skipped for free
    pos = 0
    while n_exp < MAX_HOP1_EXPANSIONS and pos < len(queue):
        batch = queue[pos:pos + WORKERS * 2]
        pos += len(batch)
        for res in pool.map(lambda x: work(x, False), batch):
            h = res["a"]
            if n_exp >= MAX_HOP1_EXPANSIONS:
                break
            if res["err"]:
                fail(f"hop1 {h}", res["err"])
                continue
            reason = apply_profile(h, res["prof"], res["cnt"])
            if reason or res["ex"] is None:
                continue
            ex = res["ex"]
            r = rec[h]
            round2[h] = ex
            r["expanded"] = True
            r["truncated"] = ex["truncated"]
            add_flows(ex["flows"])
            apply_parties(ex["parties"])
            n_exp += 1
            if n_exp % 25 == 0:
                print(f"  expanded {n_exp}  calls={api.calls} hits={api.hits} remaining={api.remaining}/{api.limit} "
                      f"elapsed={time.time() - t_start:.0f}s", flush=True)
            if n_exp == 100:
                per_exp = (api.calls - calls_r2) / 100.0
                projection_check("100 hop-1 expansions", 100, int(per_exp * MAX_HOP1_EXPANSIONS), t_r2, calls_r2)
    print(f"hop-1 expanded: {n_exp}")

    # hop-2 (rec already holds every counterparty named in a row, so test against the seed and hop-1 sets)
    hop1set = set(hop1)
    score2 = {}
    for a, ex in round2.items():
        for f in ex["flows"].values():
            other = f["to"] if f["from"] == a else f["from"]
            if other in seedset or other in hop1set:
                continue
            score2[other] = score2.get(other, 0.0) + f["usd"]
    hop2 = sorted(score2, key=lambda x: (-score2[x], x))
    for h in hop2:
        get_rec(h)["hop"] = 2
    print(f"hop-2 addresses: {len(hop2)}")

    # ---- Controls
    print("== controls")
    controls = []
    rejected = 0
    try:
        tried = 0
        for blk in range(latest_block - 10, latest_block - 200, -1):
            if len(controls) >= N_CONTROLS or tried > 150:
                break
            try:
                bt = api.get(f"{V2}/blocks/{blk}/transactions")
            except Exception as e:
                fail(f"block {blk}", e)
                continue
            for item in bt.get("items", []):
                if len(controls) >= N_CONTROLS or tried > 150:
                    break
                frm = item["from"]
                a = frm["hash"].lower()
                if frm.get("is_contract") or a in rec or a in controls or a in seedset:
                    continue
                tried += 1
                try:
                    prof = get_profile(a)
                    cnt = get_counters(a)
                    total = L.activity_total(cnt)
                    if not (10 <= total <= 500) or L.hub_decision(prof, cnt):
                        continue
                    profiles[a] = prof
                    ex = expand(a, False, price, bool(prof and prof.get("has_token_transfers")))
                except Exception as e:
                    fail(f"control candidate {a}", e)
                    continue
                # keep it unrelated: reject when a neighbour is already reached from a seed
                if any(n in rec and rec[n]["hop"] is not None for n in ex["top"]):
                    rejected += 1
                    continue
                r = get_rec(a)
                s_ = L.profile_summary(prof)
                r.update(control=True, isContract=False, label=s_["label"], tags=s_["tags"], profiled=True,
                         expanded=True, truncated=ex["truncated"],
                         txCount=int(cnt.get("transactions_count") or 0),
                         tokenTransferCount=int(cnt.get("token_transfers_count") or 0))
                add_flows(ex["flows"])
                apply_parties(ex["parties"])
                controls.append(a)
                print(f"  control {a} total={total} neighbours={len(ex['top'])}", flush=True)
    except Exception as e:
        fail("controls phase", e)
    print(f"controls: {len(controls)} (rejected {rejected} for touching the seed graph)")

    # ---- Build snapshot
    addresses = []
    for a in sorted(rec):
        r = dict(rec[a])
        r.pop("profiled", None)
        # label policy: no third-party tags; a name only for hubs, and not an accusation or an ENS name
        r["label"] = L.public_label(r.get("label"), r["hub"])
        r["tags"] = []
        addresses.append(r)
    flows = [all_flows[k] for k in sorted(all_flows) if all_flows[k]["from"] in rec and all_flows[k]["to"] in rec]
    hubs_by_reason = {}
    for r in addresses:
        if r["hub"]:
            hubs_by_reason[r["hubReason"]] = hubs_by_reason.get(r["hubReason"], 0) + 1

    this_run = time.time() - t_start
    state["totalCalls"] += api.calls
    state["totalSeconds"] += this_run
    state["runs"] += 1
    save_state(state)

    snapshot = {
        "meta": {
            "schemaVersion": 1,
            "generatedAt": now_iso(),
            "chain": "ethereum-mainnet",
            "sanctions": {
                "source": "US Treasury OFAC sanctioned digital currency addresses (Ethereum), via the 0xB10C list",
                "listUrl": LIST_URL,
                "listUpdatedAt": list_date,
                "count": len(seeds),
            },
            "transactions": {"source": "Blockscout", "baseUrl": BASE},
            "ethPriceUsd": price,
            "latestBlock": latest_block,
            "rules": {
                "minEth": 0.05, "minStable": 100,
                "tokens": {k: {"address": v["address"], "decimals": v["decimals"]} for k, v in L.TOKENS.items()},
                "topCounterparties": L.TOP_COUNTERPARTIES,
                "hubTransferThreshold": L.HUB_TRANSFER_THRESHOLD,
                "rounds": 2, "maxHop1Expansions": MAX_HOP1_EXPANSIONS,
                "ethPagesSeed": ETH_PAGES_SEED, "ethPagesOther": ETH_PAGES_OTHER,
                "tokenPagesSeed": TOKEN_PAGES_SEED, "tokenPagesOther": TOKEN_PAGES_OTHER,
                "pageSize": PAGE_SIZE, "ethOrder": "largest-first", "tokenOrder": "newest-first",
                "labelPolicy": L.LABEL_POLICY,
            },
            "counts": {
                "addresses": len(addresses), "flows": len(flows),
                "flagged": sum(1 for r in addresses if r["flagged"]),
                "hubs": sum(1 for r in addresses if r["hub"]),
                "expanded": sum(1 for r in addresses if r["expanded"]),
                "controls": sum(1 for r in addresses if r["control"]),
            },
            "limitations": [
                "Money moved by smart contracts (internal transfers) is not followed.",
                "Ethereum mainnet only.",
                "Only the 15 largest counterparties of each address are kept, so no path in this snapshot does not mean no connection.",
                "ETH transfers are read largest-first up to a cap, and stablecoin transfers newest-first up to a cap, so older stablecoin transfers of very active addresses can be missing.",
                "USD figures are approximate and use one ETH price.",
                "A path shows funds could have flowed that way, not that they did.",
                f"The sanctions list is the US Treasury list as of {list_date}.",
                L.LABEL_LIMITATION,
            ],
        },
        "addresses": addresses,
        "flows": flows,
    }
    out = os.path.join(DATA, "snapshot.json")
    tmp = out + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(snapshot, f, indent=1)
    os.replace(tmp, out)

    log = {
        "finishedAt": now_iso(), "thisRun": {"networkCalls": api.calls, "cacheHits": api.hits,
                                             "seconds": round(this_run, 1), "rateLimited429": api.rate_limited},
        "cumulative": {"networkCalls": state["totalCalls"], "seconds": round(state["totalSeconds"], 1),
                       "runs": state["runs"]},
        "failures": failures,
        "hubsByReason": hubs_by_reason,
        "hopCounts": {str(h): sum(1 for r in addresses if r["hop"] == h) for h in (0, 1, 2)},
        "hopNull": sum(1 for r in addresses if r["hop"] is None),
        "controls": controls, "controlCandidatesRejected": rejected,
        "hop1Total": len(hop1), "hop1Expanded": n_exp, "hop2Total": len(hop2),
        "hop2WithoutProfile": sum(1 for r in addresses if r["hop"] == 2 and r["isContract"] is None),
        "truncatedAddresses": sum(1 for r in addresses if r["truncated"]),
        "isolatedSeeds": [s for s in seeds if not any(f["from"] == s or f["to"] == s for f in flows)],
        "seedsNotExpanded": [s for s in seeds if not rec[s]["expanded"]],
    }
    with open(os.path.join(DATA, "crawl_log.json"), "w", encoding="utf-8") as f:
        json.dump(log, f, indent=1)
    print(json.dumps(log, indent=1)[:3000])
    print("DONE" if not failures else f"DONE with {len(failures)} failures (rerun to retry them)")


if __name__ == "__main__":
    main()

"""Check data/tracehop.rl against data/snapshot.json. Prints PASS or FAIL per check;
exits 1 if any check fails.

Usage: python store/check_store.py [--snapshot PATH] [--store PATH]
"""
import argparse
import json
import math
import random
import sys
import time
from collections import Counter, defaultdict, deque
from pathlib import Path

import relate

ROOT = Path(__file__).resolve().parent.parent
SEED = 20261209

# The exact text of pathsQuery('either', 4) in web/src/queries.js, printed by
# `import {pathsQuery} from './web/src/queries.js'; pathsQuery('either', 4)`.
PATHS_QUERY = """MATCH (a:Address {hash: $hash})
MATCH p = ANY SHORTEST ACYCLIC (a) (()-[:SENT]-(:Transit)){0,3} ()-[:SENT]-(f:Flagged)
WITH collect({f: f, p: p, hops: length(p)}) AS found
WITH found, size(found) AS reachable, [x IN found | x.hops] AS hopList
UNWIND found AS x
WITH reachable, hopList, x ORDER BY x.hops, x.f.hash LIMIT $candidates
WITH reachable, hopList, x.hops AS hops, nodes(x.p) AS ns
UNWIND range(0, hops - 1) AS i
WITH reachable, hopList, hops, ns, i, ns[i] AS u, ns[i + 1] AS v
WITH reachable, hopList, hops, ns, i, [(u)-[s:SENT]-(v) | s {.id, .asset, .amount, .usd, .count, .firstAt, .lastAt, .txs, .live, .liveAt, .liveAdded, .liveReplaced, from: startNode(s).hash, to: endNode(s).hash}] AS flows
WITH reachable, hopList, hops, ns, collect({i: i, flows: flows, usd: reduce(t = 0.0, s IN flows | t + s.usd)}) AS hopData
WITH reachable, hopList, hops, ns, hopData,
  reduce(m = -1.0, h IN hopData | CASE WHEN m < 0 OR h.usd < m THEN h.usd ELSE m END) AS bottleneckUsd
RETURN reachable, hopList, hops, bottleneckUsd,
  [n IN ns | n {.hash, .flagged, .hop, .control, .isContract, .hub, .hubReason, .label, .tags, .expanded, .truncated, .txCount, .tokenTransferCount, .live, .liveAt, .liveAdded, .liveLookedUp}] AS nodes, hopData
ORDER BY hops, bottleneckUsd DESC, nodes[-1].hash
LIMIT $k"""

KNOWN_PATHS = [  # address, expected nearest hop count (None: no path within 4 hops)
    ("0x18b0093664d1eb4b4f795f42053b038bfee89634", 1),
    ("0x03d7a4304a6026d8b7288192c6088f0f720cee55", 2),
    ("0x1195775cb9c7f8981d86f9b5d93ac5ff5d03bd22", 2),
    ("0x94182a29f2c3d28435b32c3898fba7f498ff13a4", None),
]

failures = 0


def report(ok, name, detail=""):
    global failures
    if not ok:
        failures += 1
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  ({detail})" if detail else ""))


def rows(conn, q, params=None):
    return [dict(r) for r in conn.execute(q, params or {})]


def close(a, b):
    return math.isclose(a, b, rel_tol=1e-9, abs_tol=1e-6)


def same(a, b):
    """Equal values of equal kind (a bool never equals a number; ints equal whole floats)."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(same(x, y) for x, y in zip(a, b))
    return a == b


def roles(a):
    out = []
    if a["flagged"]:
        out.append("Flagged")
    if a["hub"]:
        out.append("Hub")
    if not a["flagged"] and not a["hub"]:
        out.append("Transit")
    return out


def expected_props(a):
    p = {k: a.get(k) for k in ("hash", "flagged", "hop", "control", "isContract", "hub", "hubReason", "label",
                               "tags", "expanded", "truncated", "txCount", "tokenTransferCount")}
    p["tags"] = list(a.get("tags") or [])
    return {k: v for k, v in p.items() if v is not None}  # a null property is an absent one


def bfs_nearest(start, adj, flagged, transit, max_hops=4):
    """Fewest hops from start to a flagged address, flows followed in either direction,
    intermediates only Transit (not hub, not flagged), at most max_hops hops."""
    dist = {start: 0}
    queue = deque([start])
    while queue:
        u = queue.popleft()
        d = dist[u]
        if d >= max_hops:
            continue
        for v in adj[u]:
            if v in dist:
                continue
            dist[v] = d + 1
            if v in flagged:
                return d + 1  # BFS: the first flagged address reached is the nearest
            if v in transit:
                queue.append(v)
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--snapshot", default=str(ROOT / "data" / "snapshot.json"))
    ap.add_argument("--store", default=str(ROOT / "data" / "tracehop.rl"))
    args = ap.parse_args()
    with open(args.snapshot, encoding="utf-8") as fh:
        snap = json.load(fh)
    addrs, flows, meta = snap["addresses"], snap["flows"], snap["meta"]
    by_hash = {a["hash"]: a for a in addrs}
    conn = relate.connect(args.store, read_only=True)
    rng = random.Random(SEED)
    t0 = time.perf_counter()

    # 1. counts
    n_nodes = rows(conn, "MATCH (a:Address) RETURN count(a) AS n")[0]["n"]
    n_rels = rows(conn, "MATCH ()-[s:SENT]->() RETURN count(s) AS n")[0]["n"]
    n_all = rows(conn, "MATCH (n) RETURN count(n) AS n")[0]["n"]
    n_all_rels = rows(conn, "MATCH ()-[r]->() RETURN count(r) AS n")[0]["n"]
    report(n_nodes == len(addrs), "address count", f"store {n_nodes}, snapshot {len(addrs)}")
    report(n_rels == len(flows) == n_all_rels, "SENT relationship count (and no other relationship)", f"store {n_rels}, snapshot {len(flows)}")
    report(n_all == len(addrs) + 1, "node count = addresses + one Snapshot node", f"store {n_all}")
    report(len(by_hash) == len(addrs), "snapshot has unique addresses")

    # 2. role labels
    got = {r["l"]: r["n"] for r in rows(conn, "MATCH (a:Address) UNWIND labels(a) AS l RETURN l, count(*) AS n")}
    want = Counter()
    for a in addrs:
        want.update(roles(a))
    want["Address"] = len(addrs)
    report(got == dict(want), "counts per label", f"store {got}")
    bad = rows(conn, """MATCH (a:Address)
        WHERE (a:Flagged) <> a.flagged OR (a:Hub) <> a.hub OR (a:Transit) <> (NOT a.flagged AND NOT a.hub)
        RETURN count(a) AS n""")[0]["n"]
    report(bad == 0, "every address has exactly the role labels its properties call for", f"{bad} mismatches")
    tagged = rows(conn, "MATCH (a:Address) WHERE size(a.tags) > 0 RETURN count(a) AS n")[0]["n"]
    named = rows(conn, "MATCH (a:Address) WHERE a.label IS NOT NULL AND NOT a.hub RETURN count(a) AS n")[0]["n"]
    report(tagged == 0 and named == 0, "label policy: no address has tags, and only hubs have a label", f"{tagged} with tags, {named} non-hub labels")
    c = meta["counts"]
    report((c["addresses"], c["flows"], c["flagged"], c["hubs"], c["controls"], c["expanded"]) ==
           (len(addrs), len(flows), got.get("Flagged", 0), got.get("Hub", 0),
            sum(a["control"] for a in addrs), sum(a["expanded"] for a in addrs)), "snapshot meta.counts agree with the store")

    # 3. per-asset flows
    store_assets = {r["asset"]: r for r in rows(conn, """MATCH ()-[s:SENT]->() RETURN s.asset AS asset, count(s) AS flows,
        sum(s.count) AS transfers, sum(s.amount) AS amount, sum(s.usd) AS usd""")}
    exp = defaultdict(lambda: {"flows": 0, "transfers": 0, "amount": [], "usd": []})
    for f in flows:
        e = exp[f["asset"]]
        e["flows"] += 1; e["transfers"] += f["count"]; e["amount"].append(f["amount"]); e["usd"].append(f["usd"])
    ok = set(exp) == set(store_assets)
    for asset, e in exp.items():
        s = store_assets.get(asset)
        ok = ok and s is not None and s["flows"] == e["flows"] and s["transfers"] == e["transfers"] \
            and close(s["amount"], math.fsum(e["amount"])) and close(s["usd"], math.fsum(e["usd"]))
    report(ok, "per-asset flow counts, transfer counts and total amounts",
           "; ".join(f"{a} {e['flows']} flows {math.fsum(e['amount']):.2f}" for a, e in sorted(exp.items())))

    # 4. 50 addresses and 50 flows, property by property
    sample_a = rng.sample(addrs, 50)
    bad = []
    for a in sample_a:
        r = rows(conn, "MATCH (n:Address {hash: $h}) RETURN n {.*} AS p, labels(n) AS l", {"h": a["hash"]})
        if len(r) != 1:
            bad.append((a["hash"], "found %d" % len(r)))
            continue
        ep = expected_props(a)
        gp = r[0]["p"]
        if set(gp) != set(ep) or not all(same(gp[k], ep[k]) for k in ep):
            bad.append((a["hash"], {k: (gp.get(k), ep.get(k)) for k in set(gp) | set(ep) if not same(gp.get(k), ep.get(k))}))
        if sorted(r[0]["l"]) != sorted(["Address"] + roles(a)):
            bad.append((a["hash"], "labels " + str(r[0]["l"])))
    report(not bad, "50 random addresses match property by property and label by label", str(bad[:2]) if bad else "")
    sample_f = rng.sample(flows, 50)
    bad = []
    for f in sample_f:
        r = rows(conn, """MATCH (a:Address)-[s:SENT {id: $id}]->(b:Address) RETURN a.hash AS f, b.hash AS t, s {.*} AS p""", {"id": f["id"]})
        if len(r) != 1:
            bad.append((f["id"], "found %d" % len(r)))
            continue
        ep = {k: f[k] for k in ("id", "asset", "amount", "usd", "count", "firstAt", "lastAt", "txs")}
        gp = r[0]["p"]
        if r[0]["f"] != f["from"] or r[0]["t"] != f["to"] or set(gp) != set(ep) or not all(same(gp[k], ep[k]) for k in ep):
            bad.append((f["id"], {k: (gp.get(k), ep.get(k)) for k in set(gp) | set(ep) if not same(gp.get(k), ep.get(k))}))
    report(not bad, "50 random flows match property by property, direction included", str(bad[:2]) if bad else "")

    # Snapshot node
    sn = rows(conn, "MATCH (s:Snapshot) RETURN s {.*} AS p")
    s, t = meta["sanctions"], meta["transactions"]
    ok = len(sn) == 1 and all(sn[0]["p"].get(k) == v for k, v in {
        "generatedAt": meta["generatedAt"], "chain": meta["chain"], "sanctionsSource": s["source"], "sanctionsListUrl": s["listUrl"],
        "sanctionsListUpdatedAt": s["listUpdatedAt"], "sanctionsCount": s["count"], "ethPriceUsd": meta["ethPriceUsd"],
        "latestBlock": meta["latestBlock"], "addresses": c["addresses"], "flows": c["flows"], "flagged": c["flagged"],
        "hubs": c["hubs"], "expanded": c["expanded"], "controls": c["controls"]}.items())
    report(ok, "one Snapshot node holds the snapshot meta")

    # 5. main path query on known addresses
    def nearest_in_store(h):
        r = rows(conn, PATHS_QUERY, {"hash": h, "k": 3, "candidates": 60})
        return (r[0]["hops"] if r else None), r
    for h, want_hops in KNOWN_PATHS:
        got_hops, r = nearest_in_store(h)
        report(got_hops == want_hops, f"path query {h[:10]}... nearest hop count",
               f"expected {want_hops if want_hops is not None else 'no path'}, got {got_hops if got_hops is not None else 'no path'}")

    # 6. independent BFS over the snapshot JSON, 300 random non-flagged addresses
    adj = defaultdict(set)
    for f in flows:
        adj[f["from"]].add(f["to"]); adj[f["to"]].add(f["from"])
    flagged = {a["hash"] for a in addrs if a["flagged"]}
    transit = {a["hash"] for a in addrs if not a["flagged"] and not a["hub"]}
    pool = [a["hash"] for a in addrs if not a["flagged"]]
    sample = rng.sample(pool, 300)
    mism, reach = [], 0
    for h in sample:
        want_hops = bfs_nearest(h, adj, flagged, transit)
        got_hops, _ = nearest_in_store(h)
        reach += want_hops is not None
        if want_hops != got_hops:
            mism.append((h, want_hops, got_hops))
    report(not mism, "hop counts for 300 random non-flagged addresses agree with an independent BFS",
           f"{reach} reach a flagged address within 4 hops, {300 - reach} do not" if not mism else str(mism[:3]))
    for h, want_hops in KNOWN_PATHS:  # the BFS must give the expected values for the known addresses too
        if bfs_nearest(h, adj, flagged, transit) != want_hops:
            report(False, f"BFS on known address {h[:10]}...")
    conn.close()
    print(f"\n{'ALL CHECKS PASSED' if not failures else str(failures) + ' CHECK(S) FAILED'} in {time.perf_counter() - t0:.1f} s")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())

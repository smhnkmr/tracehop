"""Validate data/snapshot.json against SNAPSHOT_FORMAT.md. Exit code 1 on any problem."""
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="backslashreplace")

import json
import os
import re

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import crawl_logic as L  # noqa: E402  (label policy)

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
PATH = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "data", "snapshot.json")

ADDR = re.compile(r"^0x[0-9a-f]{40}$")
TXH = re.compile(r"^0x[0-9a-f]{64}$")
TS = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
ASSETS = {"ETH", "USDT", "USDC", "DAI"}
REASONS = {"contract", "exchange-label", "high-activity", None}
errors = []


def err(msg):
    if len(errors) < 200:
        errors.append(msg)


def is_num(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool)


def check_type(obj, field, pred, desc, where):
    if field not in obj:
        err(f"{where}: missing {field}")
        return False
    if not pred(obj[field]):
        err(f"{where}: {field} should be {desc}, got {obj[field]!r}")
        return False
    return True


def main():
    with open(PATH, encoding="utf-8") as f:
        snap = json.load(f)
    for k in ("meta", "addresses", "flows"):
        if k not in snap:
            err(f"top level missing {k}")
    if errors:
        return
    meta, addrs, flows = snap["meta"], snap["addresses"], snap["flows"]

    # meta
    s = lambda x: isinstance(x, str)
    check_type(meta, "schemaVersion", lambda x: x == 1, "1", "meta")
    check_type(meta, "generatedAt", lambda x: s(x) and TS.match(x), "ISO timestamp", "meta")
    check_type(meta, "chain", lambda x: x == "ethereum-mainnet", "ethereum-mainnet", "meta")
    check_type(meta, "ethPriceUsd", lambda x: is_num(x) and x > 0, "positive number", "meta")
    check_type(meta, "latestBlock", lambda x: isinstance(x, int) and x > 0, "positive int", "meta")
    check_type(meta, "limitations", lambda x: isinstance(x, list) and len(x) >= 7 and all(s(i) for i in x), "list of >=7 strings", "meta")
    san = meta.get("sanctions", {})
    for k in ("source", "listUrl", "listUpdatedAt"):
        check_type(san, k, s, "string", "meta.sanctions")
    check_type(san, "count", lambda x: isinstance(x, int), "int", "meta.sanctions")
    tx = meta.get("transactions", {})
    check_type(tx, "source", lambda x: x == "Blockscout", "Blockscout", "meta.transactions")
    check_type(tx, "baseUrl", s, "string", "meta.transactions")
    rules = meta.get("rules", {})
    expect = {"minEth": 0.05, "minStable": 100, "topCounterparties": 15, "hubTransferThreshold": 2000,
              "rounds": 2, "maxHop1Expansions": 600, "ethPagesSeed": 10, "ethPagesOther": 4,
              "tokenPagesSeed": 6, "tokenPagesOther": 2, "pageSize": 50,
              "ethOrder": "largest-first", "tokenOrder": "newest-first"}
    for k, v in expect.items():
        check_type(rules, k, lambda x, v=v: x == v, str(v), "meta.rules")
    check_type(rules, "labelPolicy", lambda x: s(x) and x.strip() != "", "non-empty string", "meta.rules")
    if isinstance(meta.get("limitations"), list) and L.LABEL_LIMITATION not in meta["limitations"]:
        err("meta.limitations does not state the label policy")
    toks = rules.get("tokens", {})
    if set(toks) != {"USDT", "USDC", "DAI"}:
        err(f"meta.rules.tokens keys {sorted(toks)}")
    for k, t in toks.items():
        check_type(t, "address", lambda x: s(x) and ADDR.match(x), "lowercase address", f"tokens.{k}")
        check_type(t, "decimals", lambda x: isinstance(x, int), "int", f"tokens.{k}")
    price = meta.get("ethPriceUsd", 0)

    # addresses
    by_hash = {}
    for i, a in enumerate(addrs):
        w = f"addresses[{i}]"
        if not check_type(a, "hash", lambda x: s(x) and ADDR.match(x), "lowercase 0x address", w):
            continue
        if a["hash"] in by_hash:
            err(f"{w}: duplicate hash {a['hash']}")
        by_hash[a["hash"]] = a
        w = a["hash"]
        b = lambda x: isinstance(x, bool)
        for k in ("flagged", "control", "hub", "expanded", "truncated"):
            check_type(a, k, b, "boolean", w)
        check_type(a, "hop", lambda x: x in (0, 1, 2) and not isinstance(x, bool) or x is None, "0, 1, 2 or null", w)
        check_type(a, "isContract", lambda x: isinstance(x, bool) or x is None, "boolean or null", w)
        check_type(a, "hubReason", lambda x: x in REASONS, "valid reason or null", w)
        check_type(a, "label", lambda x: s(x) or x is None, "string or null", w)
        check_type(a, "tags", lambda x: isinstance(x, list) and all(s(t) for t in x), "list of strings", w)
        for k in ("txCount", "tokenTransferCount"):
            check_type(a, k, lambda x: (isinstance(x, int) and not isinstance(x, bool) and x >= 0) or x is None, "int or null", w)
        # label policy (SNAPSHOT_FORMAT.md): no tags; a name only on hubs, and not an accusation or an ENS name
        if a.get("tags"):
            err(f"{w}: tags must be empty, got {a.get('tags')!r}")
        if s(a.get("label")) and L.public_label(a["label"], a.get("hub") is True) != a["label"]:
            err(f"{w}: label {a['label']!r} breaks the label policy (hub={a.get('hub')})")
        if a.get("hub") != (a.get("hubReason") is not None):
            err(f"{w}: hub={a.get('hub')} but hubReason={a.get('hubReason')}")
        if a.get("flagged") and a.get("hop") != 0:
            err(f"{w}: flagged but hop={a.get('hop')}")
        if a.get("hop") == 0 and not a.get("flagged"):
            err(f"{w}: hop 0 but not flagged")
        if a.get("control") and (a.get("flagged") or a.get("hop") is not None):
            err(f"{w}: control with flagged/hop set")
        if a.get("expanded") and a.get("hub") and not a.get("flagged"):
            err(f"{w}: expanded non-seed hub")
        if a.get("expanded") and a.get("hop") == 2:
            err(f"{w}: hop-2 address expanded")

    # seeds
    flagged = [a for a in addrs if a.get("flagged")]
    if len(flagged) != san.get("count"):
        err(f"flagged addresses {len(flagged)} != sanctions.count {san.get('count')}")
    seeds_path = os.path.join(ROOT, "data", "sources", "sanctioned_addresses_ETH.txt")
    if os.path.exists(seeds_path):
        with open(seeds_path, encoding="utf-8") as f:
            seeds = {l.strip().lower() for l in f if l.strip()}
        for sd in seeds:
            a = by_hash.get(sd)
            if a is None:
                err(f"seed {sd} missing from addresses")
            elif a.get("hop") != 0 or not a.get("flagged"):
                err(f"seed {sd} not flagged hop 0")
        if len(seeds) != len(flagged):
            err(f"{len(seeds)} seeds in source list vs {len(flagged)} flagged")

    # counts
    c = meta.get("counts", {})
    actual = {"addresses": len(addrs), "flows": len(flows), "flagged": len(flagged),
              "hubs": sum(1 for a in addrs if a.get("hub")),
              "expanded": sum(1 for a in addrs if a.get("expanded")),
              "controls": sum(1 for a in addrs if a.get("control"))}
    for k, v in actual.items():
        if c.get(k) != v:
            err(f"meta.counts.{k}={c.get(k)} but actual {v}")

    # flows
    ids = set()
    min_stable = rules.get("minStable", 100)
    min_eth = rules.get("minEth", 0.05)
    for i, f in enumerate(flows):
        w = f"flows[{i}]"
        ok = check_type(f, "from", lambda x: s(x) and ADDR.match(x), "lowercase address", w)
        ok &= check_type(f, "to", lambda x: s(x) and ADDR.match(x), "lowercase address", w)
        ok &= check_type(f, "asset", lambda x: x in ASSETS, "ETH/USDT/USDC/DAI", w)
        if not ok:
            continue
        w = f["id"] if s(f.get("id")) else w
        if f["id"] != f"{f['from']}-{f['to']}-{f['asset']}":
            err(f"{w}: id does not match from-to-asset")
        if f["id"] in ids:
            err(f"{w}: duplicate flow id")
        ids.add(f["id"])
        if f["from"] == f["to"]:
            err(f"{w}: self-flow")
        for e in (f["from"], f["to"]):
            if e not in by_hash:
                err(f"{w}: endpoint {e} not in addresses")
        check_type(f, "amount", lambda x: is_num(x) and x > 0, "positive number", w)
        check_type(f, "usd", lambda x: is_num(x) and x > 0, "positive number", w)
        check_type(f, "count", lambda x: isinstance(x, int) and x >= 1, "int >= 1", w)
        check_type(f, "firstAt", lambda x: s(x) and TS.match(x), "ISO timestamp", w)
        check_type(f, "lastAt", lambda x: s(x) and TS.match(x), "ISO timestamp", w)
        if s(f.get("firstAt")) and s(f.get("lastAt")) and f["firstAt"] > f["lastAt"]:
            err(f"{w}: firstAt after lastAt")
        check_type(f, "txs", lambda x: isinstance(x, list) and 1 <= len(x) <= 3 and all(s(t) and TXH.match(t) for t in x),
                   "1-3 lowercase tx hashes", w)
        if is_num(f.get("amount")) and is_num(f.get("count")) and f.get("count"):
            # each transfer is at least the threshold, so the total is at least count * threshold
            floor = (min_eth if f["asset"] == "ETH" else min_stable) * f["count"]
            if f["amount"] < floor * (1 - 1e-9):
                err(f"{w}: amount {f['amount']} below {f['count']} x threshold")
            want = f["amount"] * price if f["asset"] == "ETH" else f["amount"]
            if is_num(f.get("usd")) and abs(f["usd"] - want) > 0.01 + 1e-6 * want:
                err(f"{w}: usd {f['usd']} inconsistent with amount (expected {want:.2f})")

    # expanded non-seed addresses should only have flows within the kept set: each flow touches an expanded address
    for f in flows:
        if f["from"] in by_hash and f["to"] in by_hash:
            if not (by_hash[f["from"]].get("expanded") or by_hash[f["to"]].get("expanded")):
                err(f"{f['id']}: neither endpoint was expanded")

    print(f"checked {len(addrs)} addresses, {len(flows)} flows, {len(flagged)} flagged, "
          f"{actual['hubs']} hubs, {actual['expanded']} expanded, {actual['controls']} controls")


if __name__ == "__main__":
    main()
    if errors:
        print(f"INVALID: {len(errors)} problem(s)")
        for e in errors:
            print(" -", e)
        sys.exit(1)
    print("VALID")

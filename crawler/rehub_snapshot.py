"""Decide hub status again for every address in data/snapshot.json, from the crawler's
own cache and without a new crawl or any network call.

The crawler decides hub status (crawl_logic.hub_decision) from what it read about an
address: its profile and counters when it fetched them, otherwise the from/to object
of a transfer row that named the address. This script finds the same inputs in
data/cache and applies the current rules, so a change to EXCHANGE_KEYWORDS reaches the
snapshot without new requests. Only hub, hubReason and label change, plus
meta.counts.hubs. Labels follow the label policy (crawl_logic.public_label): a name only
for a hub, never an accusation or an .eth name; tags stay empty.

Addresses, flows and expansion are left as they are. That matches a new crawl only
while no address whose hub status changes was expanded or decided which addresses were
expanded; the script stops with an error otherwise.

    python crawler/rehub_snapshot.py [--cache DIR] [--snapshot PATH] [--dry-run]
"""
import argparse
import hashlib
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import crawl_logic as L  # noqa: E402

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
V2 = "https://eth.blockscout.com/api/v2/addresses/"
ADDR_URL = re.compile(r"^" + re.escape(V2) + r"(0x[0-9a-fA-F]{40})(/counters)?$")


def cache_path(cache, url):
    """Where crawl.Api caches a URL."""
    h = hashlib.sha1(url.encode("utf-8")).hexdigest()
    return os.path.join(cache, h[:2], h + ".json")


def read_cached(cache, url):
    p = cache_path(cache, url)
    if not os.path.exists(p):
        return None
    with open(p, encoding="utf-8") as f:
        return json.load(f)["body"]


def party_infos(cache):
    """address -> the distinct profile-shaped dicts (crawl_logic.party_info) of every
    cached transfer row that names it."""
    out = {}
    for d in sorted(os.listdir(cache)):
        sub = os.path.join(cache, d)
        if not os.path.isdir(sub):
            continue
        for fn in sorted(os.listdir(sub)):
            if not fn.endswith(".json"):
                continue
            with open(os.path.join(sub, fn), encoding="utf-8") as f:
                body = json.load(f).get("body")
            if not isinstance(body, dict) or not isinstance(body.get("items"), list):
                continue
            for a, info in L.collect_parties(body["items"]).items():
                out.setdefault(a, {})[json.dumps(info, sort_keys=True)] = info
    return {a: list(v.values()) for a, v in out.items()}


def inputs_for(a, cache, parties):
    """(profile, counters, source) the crawler decided this address's hub status from."""
    prof = read_cached(cache, V2 + a["hash"])
    cnt = read_cached(cache, V2 + a["hash"] + "/counters")
    if a["txCount"] is not None:  # apply_profile set the counters, so the profile was read
        return prof, cnt, "profile"
    infos = parties.get(a["hash"], [])
    if not infos:
        return None, None, "none"
    decisions = {L.hub_decision(i, None) for i in infos}
    labels = {L.profile_summary(i)["label"] for i in infos}
    if len(decisions) > 1 or len(labels) > 1:
        raise SystemExit(f"{a['hash']}: transfer rows disagree about this address ({decisions}, {labels}); decide by hand")
    return infos[0], None, "rows"


def rehub(snap, cache):
    parties = party_infos(cache)
    changes = []
    for a in snap["addresses"]:
        prof, cnt, source = inputs_for(a, cache, parties)
        if a["control"]:
            # controls were picked because hub_decision was None; they are never hubs
            if L.hub_decision(prof, cnt) is not None:
                raise SystemExit(f"control {a['hash']} would now be a hub; a new crawl would pick another control")
            continue
        reason = L.hub_decision(prof, cnt) if source != "none" else None
        hub = reason is not None
        label = L.public_label(L.profile_summary(prof)["label"], hub) if source != "none" else None
        if hub != a["hub"] or reason != a["hubReason"] or label != a["label"]:
            changes.append({"hash": a["hash"], "hop": a["hop"], "expanded": a["expanded"], "flagged": a["flagged"],
                            "from": [a["hub"], a["hubReason"], a["label"]], "to": [hub, reason, label],
                            "source": source})
            if hub != a["hub"] and (a["expanded"] or a["hop"] in (0, 1)) and not a["flagged"]:
                # a hop-1 hub is not expanded in round 2, so the crawl itself would differ
                raise SystemExit(f"{a['hash']} (hop {a['hop']}, expanded {a['expanded']}) changes hub status; "
                                 "a new crawl would read different addresses, so rerun crawl.py instead")
        a["hub"], a["hubReason"], a["label"], a["tags"] = hub, reason, label, []
    snap["meta"]["counts"]["hubs"] = sum(1 for a in snap["addresses"] if a["hub"])
    return changes


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--cache", default=os.path.join(ROOT, "data", "cache"))
    ap.add_argument("--snapshot", default=os.path.join(ROOT, "data", "snapshot.json"))
    ap.add_argument("--dry-run", action="store_true", help="report the changes, write nothing")
    args = ap.parse_args()
    if not os.path.isdir(args.cache):
        raise SystemExit(f"no crawler cache at {args.cache}")
    with open(args.snapshot, encoding="utf-8") as f:
        snap = json.load(f)
    before = snap["meta"]["counts"]["hubs"]
    changes = rehub(snap, args.cache)
    for c in changes:
        print(f"{c['hash']}  hop {c['hop']}  {c['source']:7s}  {c['from']} -> {c['to']}")
    became = sum(1 for c in changes if c["to"][0] and not c["from"][0])
    print(f"hubs: {before} -> {snap['meta']['counts']['hubs']} ({became} became hubs, "
          f"{sum(1 for c in changes if c['from'][0] and not c['to'][0])} stopped being hubs, "
          f"{len(changes) - became} other changes)")
    if args.dry_run:
        return
    tmp = args.snapshot + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:  # as crawl.py writes it: indent=1, default ensure_ascii
        json.dump(snap, f, indent=1)
    os.replace(tmp, args.snapshot)


if __name__ == "__main__":
    main()

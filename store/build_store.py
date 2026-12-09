"""Build data/tracehop.rl, a single-file Relate store, from data/snapshot.json.

It creates the same graph the web page builds (web/src/graph-store.js and
web/src/queries.js): one uniqueness constraint, (:Address) nodes carrying exactly
one role label (:Flagged, :Hub or :Transit; a flagged hub has :Flagged and :Hub),
and (:Address)-[:SENT]->(:Address) flows. The page keeps snapshot "meta" in
JavaScript, not in the graph. Here it is also stored, as one (:Snapshot) node,
so that the file is self-describing.

Usage: python store/build_store.py [--snapshot PATH] [--out PATH]
"""
import argparse
import json
import math
import os
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import relate

ROOT = Path(__file__).resolve().parent.parent
HASH_RE = re.compile(r"^0x[0-9a-f]{40}$")
BATCH = 2000  # the page's batch size

# The statements below are copied from web/src/queries.js (SCHEMA,
# INSERT_ADDRESSES, INSERT_FLOWS).
SCHEMA = "CREATE CONSTRAINT address_hash IF NOT EXISTS FOR (a:Address) REQUIRE a.hash IS UNIQUE"
INSERT_ADDRESSES = """UNWIND $rows AS n
CREATE (:Address:$(n.labels) {hash: n.hash, flagged: n.flagged, hop: n.hop, control: n.control,
  isContract: n.isContract, hub: n.hub, hubReason: n.hubReason, label: n.label, tags: n.tags,
  expanded: n.expanded, truncated: n.truncated, txCount: n.txCount, tokenTransferCount: n.tokenTransferCount})"""
INSERT_FLOWS = """UNWIND $rows AS r
MATCH (a:Address {hash: r.from})
MATCH (b:Address {hash: r.to})
CREATE (a)-[:SENT {id: r.id, asset: r.asset, amount: r.amount, usd: r.usd, count: r.count,
  firstAt: r.firstAt, lastAt: r.lastAt, txs: r.txs}]->(b)"""
# Not in the page: the snapshot meta as one node.
INSERT_SNAPSHOT = """CREATE (:Snapshot {schemaVersion: $m.schemaVersion, generatedAt: $m.generatedAt, chain: $m.chain,
  sanctionsSource: $m.sanctionsSource, sanctionsListUrl: $m.sanctionsListUrl,
  sanctionsListUpdatedAt: $m.sanctionsListUpdatedAt, sanctionsCount: $m.sanctionsCount,
  transactionsSource: $m.transactionsSource, transactionsBaseUrl: $m.transactionsBaseUrl,
  ethPriceUsd: $m.ethPriceUsd, latestBlock: $m.latestBlock,
  addresses: $m.addresses, flows: $m.flows, flagged: $m.flagged, hubs: $m.hubs,
  expanded: $m.expanded, controls: $m.controls})"""


def num(v):
    """What JSON.stringify does to a number before the page hands it to Relate:
    a float with a whole value ("8700.0") becomes the integer 8700."""
    if isinstance(v, float) and math.isfinite(v) and v == math.floor(v) and abs(v) < 2**53:
        return int(v)
    return v


def normalize_hash(v):
    h = str(v if v is not None else "").strip().lower()
    return h if HASH_RE.match(h) else None


def iso_seconds(value):
    """Port of isoSeconds() in graph-store.js: UTC, whole seconds, 'YYYY-MM-DDTHH:MM:SSZ'."""
    try:
        s = str(value).strip()
        if s.endswith(("Z", "z")):
            s = s[:-1] + "+00:00"
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def role_labels(a):
    """Port of roleLabels() in queries.js."""
    if a["flagged"]:
        return ["Flagged", "Hub"] if a["hub"] else ["Flagged"]
    return ["Hub"] if a["hub"] else ["Transit"]


def prepare(snapshot):
    if snapshot.get("meta", {}).get("schemaVersion") != 1:
        sys.exit("unsupported snapshot schemaVersion")
    warnings, seen = [], {}
    for a in snapshot["addresses"]:
        h = normalize_hash(a.get("hash"))
        if not h:
            warnings.append(f"skipped address with invalid hash {str(a.get('hash'))[:50]}")
            continue
        if h in seen:
            warnings.append(f"duplicate address {h} (kept the first)")
            continue
        g = lambda k: a.get(k)
        row = {
            "hash": h, "flagged": bool(g("flagged")), "hop": num(g("hop")), "control": bool(g("control")),
            "isContract": g("isContract"), "hub": bool(g("hub")), "hubReason": g("hubReason"), "label": g("label"),
            "tags": [str(t) for t in g("tags")] if isinstance(g("tags"), list) else [],
            "expanded": bool(g("expanded")), "truncated": bool(g("truncated")),
            "txCount": num(g("txCount")), "tokenTransferCount": num(g("tokenTransferCount")),
        }
        row["labels"] = role_labels(row)
        seen[h] = row
    flows = []
    for f in snapshot["flows"]:
        a, b = normalize_hash(f.get("from")), normalize_hash(f.get("to"))
        if not a or not b or a not in seen or b not in seen or a == b:
            warnings.append(f"skipped flow {f.get('id')}: endpoint missing or invalid")
            continue
        first, last = iso_seconds(f.get("firstAt")), iso_seconds(f.get("lastAt"))
        if not first or not last:
            warnings.append(f"skipped flow {f.get('id')}: bad firstAt/lastAt")
            continue
        flows.append({
            "id": f["id"], "from": a, "to": b, "asset": f["asset"], "amount": num(f["amount"]), "usd": num(f["usd"]),
            "count": num(f["count"]), "firstAt": first, "lastAt": last,
            "txs": f["txs"] if isinstance(f.get("txs"), list) else [],
        })
    return list(seen.values()), flows, warnings


def snapshot_node(meta):
    s, t, c = meta.get("sanctions", {}), meta.get("transactions", {}), meta.get("counts", {})
    return {
        "schemaVersion": meta.get("schemaVersion"), "generatedAt": meta.get("generatedAt"), "chain": meta.get("chain"),
        "sanctionsSource": s.get("source"), "sanctionsListUrl": s.get("listUrl"),
        "sanctionsListUpdatedAt": s.get("listUpdatedAt"), "sanctionsCount": num(s.get("count")),
        "transactionsSource": t.get("source"), "transactionsBaseUrl": t.get("baseUrl"),
        "ethPriceUsd": num(meta.get("ethPriceUsd")), "latestBlock": num(meta.get("latestBlock")),
        **{k: num(c.get(k)) for k in ("addresses", "flows", "flagged", "hubs", "expanded", "controls")},
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--snapshot", default=str(ROOT / "data" / "snapshot.json"))
    ap.add_argument("--out", default=str(ROOT / "data" / "tracehop.rl"))
    args = ap.parse_args()
    t0 = time.perf_counter()
    with open(args.snapshot, encoding="utf-8") as fh:
        snapshot = json.load(fh)
    addresses, flows, warnings = prepare(snapshot)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    for p in out.parent.glob(out.name + "*"):  # the old store and any side files
        if p.is_file():
            p.unlink()

    conn = relate.connect(str(out))
    try:
        conn.execute(SCHEMA)
        for i in range(0, len(addresses), BATCH):
            conn.execute(INSERT_ADDRESSES, {"rows": addresses[i:i + BATCH]})
        created = 0
        for i in range(0, len(flows), BATCH):
            created += conn.execute(INSERT_FLOWS, {"rows": flows[i:i + BATCH]}).stats["relationships_created"]
        if created != len(flows):
            warnings.append(f"created {created} relationships for {len(flows)} flows")
        conn.execute(INSERT_SNAPSHOT, {"m": snapshot_node(snapshot["meta"])})
    finally:
        conn.close()
    secs = time.perf_counter() - t0
    for w in warnings[:20]:
        print("warning:", w)
    print(f"wrote {out.name}: {len(addresses)} addresses, {created} flows, {len(warnings)} warnings, "
          f"{os.path.getsize(out) / 1e6:.2f} MB, {secs:.1f} s")
    return 1 if warnings else 0


if __name__ == "__main__":
    sys.exit(main())

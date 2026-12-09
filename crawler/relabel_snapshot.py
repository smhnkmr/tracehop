"""Apply the label policy to data/snapshot.json in place, without a new crawl.

Tags are emptied; a label is kept only for hubs, and not when it reads as an accusation
or ends with .eth (crawl_logic.public_label). Adds meta.rules.labelPolicy and one line to
meta.limitations. Nothing else changes, and the file is written the way crawl.py writes it.

    python crawler/relabel_snapshot.py [path]
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import crawl_logic as L  # noqa: E402

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))


def category(label, hub):
    """Why a label is dropped, or None if it is kept."""
    if not hub:
        return "non-hub label"
    low = label.strip().lower()
    for w in L.LABEL_BLOCKLIST:
        if w in low:
            return f"hub label containing '{w}'"
    if low.endswith(".eth"):
        return "hub label ending .eth"
    return None


def relabel(snap):
    """Applies the policy to a parsed snapshot. Returns a dict of counts."""
    removed = {}
    tagged = tag_total = 0
    kept = 0
    for a in snap["addresses"]:
        if a.get("tags"):
            tagged += 1
            tag_total += len(a["tags"])
        a["tags"] = []
        label = a.get("label")
        new = L.public_label(label, a.get("hub") is True)
        if label is not None and new is None:
            why = category(label, a.get("hub") is True) or "empty label"
            removed[why] = removed.get(why, 0) + 1
        if new is not None:
            kept += 1
        a["label"] = new
    snap["meta"]["rules"]["labelPolicy"] = L.LABEL_POLICY
    lim = snap["meta"]["limitations"]
    if L.LABEL_LIMITATION not in lim:
        lim.append(L.LABEL_LIMITATION)
    return {"addressesWithTags": tagged, "tagsRemoved": tag_total, "labelsRemoved": removed, "labelsKept": kept}


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "data", "snapshot.json")
    with open(path, encoding="utf-8") as f:
        snap = json.load(f)
    before = sum(1 for a in snap["addresses"] if a.get("label") is not None)
    res = relabel(snap)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:  # same call as crawl.py: indent=1, default ensure_ascii
        json.dump(snap, f, indent=1)
    os.replace(tmp, path)
    print(f"labels before: {before}")
    print(f"addresses with tags: {res['addressesWithTags']} ({res['tagsRemoved']} tags removed)")
    for k, v in sorted(res["labelsRemoved"].items()):
        print(f"  removed {v:4d}  {k}")
    print(f"labels removed in total: {sum(res['labelsRemoved'].values())}")
    print(f"labels kept (hubs): {res['labelsKept']}")


if __name__ == "__main__":
    main()

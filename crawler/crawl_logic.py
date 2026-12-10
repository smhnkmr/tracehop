"""Pure logic for the crawler: cleaning, combining, ranking, hub decisions.

No network or file access in this module.
"""
from datetime import datetime, timezone

MIN_ETH_WEI = 5 * 10**16  # 0.05 ETH
MIN_STABLE_UNITS = 100
TOP_COUNTERPARTIES = 15
HUB_TRANSFER_THRESHOLD = 2000
MAX_TX_HASHES = 3

TOKENS = {
    "USDT": {"address": "0xdac17f958d2ee523a2206206994597c13d831ec7", "decimals": 6},
    "USDC": {"address": "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "decimals": 6},
    "DAI": {"address": "0x6b175474e89094c44da98b954eedeac495271d0f", "decimals": 18},
}
TOKEN_BY_ADDRESS = {v["address"]: (k, v["decimals"]) for k, v in TOKENS.items()}

EXCHANGE_KEYWORDS = (
    "deposit", "exchange", "cex", "binance", "coinbase", "kraken", "okx", "okex",
    "bybit", "huobi", "htx", "kucoin", "bitfinex", "gate-io", "gate.io", "crypto.com",
    "crypto-com", "bitget", "mexc", "poloniex", "bittrex", "gemini", "bitstamp",
    # Added after reading the explorer names and tags of the 2026-12-09 snapshot's
    # non-hub addresses (crawler/rehub_snapshot.py applies them without a new crawl).
    # Kinds of service wallet:
    "hot wallet", "hot-wallet", "cold wallet", "cold-wallet", "custody", "payment",
    "market maker", "market-maker", "otc desk", "otc-desk", "relayer", "mining",
    # Named exchanges, swap services and market makers seen in that data:
    "shakepay", "bitpanda", "latoken", "btcturk", "exmo", "nobitex", "swapster",
    "changenow", "changehero", "tezro", "kuna ", "kuna-", "kuna.io",
    "near intents", "near-intents", "pmm",
)
# Not used, because they also match addresses that are not services in that data:
# "bridge" (dozens of "Ronin Bridge Exploiter" tags), "pool" ("Gitcoin Grants: ZeroPool"),
# "kuna" on its own (part of personal names).


def _low(s):
    return (s or "").strip().lower()


def iso(ts):
    return datetime.fromtimestamp(int(ts), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def make_transfer(frm, to, asset, raw, decimals, ts, txhash):
    return {"from": frm, "to": to, "asset": asset, "raw": raw, "decimals": decimals,
            "ts": int(ts), "hash": txhash}


def parse_iso(s):
    """'2024-12-02T09:40:59.000000Z' -> unix seconds."""
    s = s.replace("Z", "+00:00")
    return int(datetime.fromisoformat(s).timestamp())


def _party(obj):
    """Lowercase address of a v2 from/to object, or '' when absent (contract creation)."""
    if not obj:
        return ""
    return _low(obj.get("hash"))


def party_info(obj):
    """Profile-shaped dict from a v2 from/to object (is_contract, name, metadata, ens)."""
    return {"is_contract": bool(obj.get("is_contract")), "name": obj.get("name"),
            "ens_domain_name": obj.get("ens_domain_name"), "metadata": obj.get("metadata")}


def tx_ok(item):
    """v2 transaction succeeded. Anything but status 'ok' / result 'success' is dropped."""
    if item.get("status") is not None and item["status"] != "ok":
        return False
    if item.get("result") is not None and item["result"] != "success":
        return False
    return True


def clean_eth_items(items):
    """v2 /transactions items -> transfers surviving the rules."""
    out = []
    for r in items:
        if not tx_ok(r):
            continue
        frm, to = _party(r.get("from")), _party(r.get("to"))
        if not to or not frm or frm == to:
            continue
        try:
            raw = int(r.get("value", "0"))
        except (TypeError, ValueError):
            continue
        if raw < MIN_ETH_WEI:
            continue
        out.append(make_transfer(frm, to, "ETH", raw, 18, parse_iso(r["timestamp"]), _low(r.get("hash"))))
    return out


def clean_token_items(items):
    """v2 /token-transfers items -> transfers. Tokens are accepted by contract address only."""
    out = []
    for r in items:
        tk = r.get("token") or {}
        known = TOKEN_BY_ADDRESS.get(_low(tk.get("address_hash") or tk.get("address")))
        if known is None:
            continue
        asset, default_dec = known
        try:
            decimals = int(tk.get("decimals")) if tk.get("decimals") is not None else default_dec
        except (TypeError, ValueError):
            decimals = default_dec
        frm, to = _party(r.get("from")), _party(r.get("to"))
        if not to or not frm or frm == to:
            continue
        try:
            raw = int((r.get("total") or {}).get("value", "0"))
        except (TypeError, ValueError):
            continue
        if raw < MIN_STABLE_UNITS * 10**decimals:
            continue
        out.append(make_transfer(frm, to, asset, raw, decimals, parse_iso(r["timestamp"]),
                                 _low(r.get("transaction_hash") or r.get("tx_hash"))))
    return out


def collect_parties(items):
    """address -> profile-shaped info, from the from/to objects of v2 rows."""
    out = {}
    for r in items:
        for side in ("from", "to"):
            o = r.get(side)
            if o and o.get("hash"):
                out[_low(o["hash"])] = party_info(o)
    return out


def combine_transfers(transfers, eth_price):
    """One flow per (from, to, asset). Returns dict id -> flow."""
    groups = {}
    for t in transfers:
        groups.setdefault((t["from"], t["to"], t["asset"]), []).append(t)
    flows = {}
    for (frm, to, asset), ts in groups.items():
        decimals = ts[0]["decimals"]
        total_raw = sum(t["raw"] for t in ts)
        amount = total_raw / 10**decimals
        usd = amount * eth_price if asset == "ETH" else amount
        hashes = []
        for t in sorted(ts, key=lambda t: (-t["raw"], t["ts"], t["hash"])):
            if t["hash"] not in hashes:
                hashes.append(t["hash"])
            if len(hashes) == MAX_TX_HASHES:
                break
        fid = f"{frm}-{to}-{asset}"
        flows[fid] = {
            "id": fid, "from": frm, "to": to, "asset": asset,
            "amount": amount, "usd": round(usd, 2), "count": len(ts),
            "firstAt": iso(min(t["ts"] for t in ts)),
            "lastAt": iso(max(t["ts"] for t in ts)),
            "txs": hashes,
        }
    return flows


def rank_counterparties(address, flows, n=TOP_COUNTERPARTIES):
    """Return the n counterparties of `address` with the largest total USD (both directions, all assets)."""
    totals = {}
    for f in flows.values():
        if f["from"] == address:
            other = f["to"]
        elif f["to"] == address:
            other = f["from"]
        else:
            continue
        if other == address:
            continue
        totals[other] = totals.get(other, 0.0) + f["usd"]
    ranked = sorted(totals.items(), key=lambda kv: (-kv[1], kv[0]))
    return [a for a, _ in ranked[:n]]


def keep_top_flows(address, flows, n=TOP_COUNTERPARTIES):
    """Flows between `address` and its top n counterparties. Returns (flows dict, counterparties)."""
    top = rank_counterparties(address, flows, n)
    topset = set(top)
    kept = {}
    for fid, f in flows.items():
        other = f["to"] if f["from"] == address else f["from"] if f["to"] == address else None
        if other in topset:
            kept[fid] = f
    return kept, top


def is_exchange_labelled(profile):
    if not profile:
        return False
    texts = [_low(profile.get("name"))]
    meta = profile.get("metadata") or {}
    for t in meta.get("tags") or []:
        texts.append(_low(t.get("name")))
        texts.append(_low(t.get("slug")))
    return any(k in txt for txt in texts if txt for k in EXCHANGE_KEYWORDS)


def activity_total(counters):
    if not counters:
        return 0
    return int(counters.get("transactions_count") or 0) + int(counters.get("token_transfers_count") or 0)


def hub_decision(profile, counters, threshold=HUB_TRANSFER_THRESHOLD):
    """Return hubReason ('contract', 'exchange-label', 'high-activity') or None."""
    if profile and profile.get("is_contract"):
        return "contract"
    if is_exchange_labelled(profile):
        return "exchange-label"
    if activity_total(counters) > threshold:
        return "high-activity"
    return None


def profile_summary(profile):
    """label, tags, isContract from a Blockscout profile (or None)."""
    if not profile:
        return {"isContract": None, "label": None, "tags": []}
    meta = profile.get("metadata") or {}
    tags = [t.get("name") for t in (meta.get("tags") or []) if t.get("name")]
    label = profile.get("name") or profile.get("ens_domain_name") or (tags[0] if tags else None)
    return {"isContract": bool(profile.get("is_contract")), "label": label, "tags": tags}


# Label policy. Third-party names and tags are not redistributed: only hubs keep a name
# (it explains why paths skip them), and never one that reads as an accusation or a
# personal ENS name. Hub status is decided before this and is not changed by it.
LABEL_BLOCKLIST = (
    "launder", "compromis", "hack", "exploit", "scam", "phish", "stolen", "theft", "thief",
    "heist", "drain", "fraud", "attacker", "rug", "sanction", "ofac", "blocked",
)


LABEL_POLICY = ("Names only for hubs; never for other addresses. No explorer tags are stored. "
                "A hub name is dropped if it contains launder, compromis, hack, exploit, scam, phish, stolen, "
                "theft, thief, heist, drain, fraud, attacker, rug, sanction, ofac or blocked, or ends with .eth.")
LABEL_LIMITATION = ("Address names are shown only for hubs; other third-party names and tags from the "
                    "explorer are not stored.")


def public_label(label, hub):
    """The name that may be stored and shown for an address, or None.

    Non-hubs get None. A hub keeps its label unless it contains a blocklisted word
    (case-insensitive) or ends with '.eth'. Empty or non-string input gives None.
    Mirrored by web/src/label-policy.js; test/label-policy-test.mjs checks they agree.
    """
    if not hub or not isinstance(label, str):
        return None
    text = label.strip()
    if not text:
        return None
    low = text.lower()
    if low.endswith(".eth") or any(w in low for w in LABEL_BLOCKLIST):
        return None
    return label


def merge_flow(a, b):
    """Two views of the same flow id: keep the one that saw more transfers."""
    if a is None:
        return b
    return b if b["count"] > a["count"] else a

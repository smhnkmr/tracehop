"""Writes web/test-data/live-parity-golden.json: inputs and the outputs of the
crawler's own crawl_logic.py (and crawl.next_url) on them, for the JavaScript
port (web/src/live-logic.js) to reproduce exactly. Read by test/live-logic-test.mjs.

    python -B -I tools/parity/make_golden.py        (from web/)

It only reads ../crawler: it imports crawl_logic and crawl (which does no
network or file work at import), with bytecode writing off so nothing is
written next to them. Inputs come from:
  - the fixture builders of crawler/test_crawl.py (eth, tok, _obj), on every
    call made in that file;
  - a seeded random generator covering the edges: thresholds to the wei,
    failed / self / creation rows, spam tokens, odd decimals, mixed case,
    duplicate hashes, rounding ties for round(usd, 2), huge values.
"""
import sys

sys.dont_write_bytecode = True

import json
import os
import platform
import random

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.abspath(os.path.join(HERE, "..", ".."))
CRAWLER = os.path.abspath(os.path.join(WEB, "..", "crawler"))
sys.path.insert(0, CRAWLER)

import crawl_logic as L  # noqa: E402
import test_crawl as T  # noqa: E402
import crawl as C  # noqa: E402


def transfers_json(ts):
    return [dict(t, raw=str(t["raw"])) for t in ts]


def flows_json(flows):
    return list(flows.values())


def parties_json(p):
    return [[k, v] for k, v in p.items()]


R = random.Random(20261209)
POOL = ["0x" + "".join(R.choice("0123456789abcdef") for _ in range(40)) for _ in range(14)]
NAMES = [None, None, None, "", "Router", "Binance 14", "Kraken Deposit", "Some Fund", "okx hot", "Coinbase Commerce",
         "Gate.io 3", "MEXC", "Alice", "deposit-ish", "BitStamp 2"]
TAGS = [None, [], [{"name": "DEPOSIT ADDRESS", "slug": "binance-deposit"}], [{"name": "Fund", "slug": "fund"}],
        [{"name": "", "slug": "exchange"}], [{"name": "Hot Wallet", "slug": "hot"}, {"name": "Bybit", "slug": None}],
        [{"name": None, "slug": None}]]
CONTRACTS = {"USDT": T.USDT, "USDC": T.USDC, "DAI": T.DAI}


def addr(case=True):
    a = R.choice(POOL)
    r = R.random()
    if case and r < 0.15:
        a = "0x" + a[2:].upper()
    elif case and r < 0.2:
        a = "  " + a + " "
    return a


def party_obj(a):
    if a is None:
        return None
    o = {"hash": a, "is_contract": R.random() < 0.12, "name": R.choice(NAMES),
         "metadata": None if R.random() < 0.5 else {"tags": R.choice(TAGS)}}
    if R.random() < 0.2:
        o["ens_domain_name"] = R.choice([None, "", "alice.eth"])
    return o


def iso_us(ts):
    frac = R.choice(["000000", "000000", "500000", "999999", "123"])
    return L.iso(ts).replace("Z", "." + frac + "Z")


def eth_value():
    k = R.random()
    if k < 0.15:
        return str(L.MIN_ETH_WEI - R.choice([1, 0, -1]))
    if k < 0.25:
        return str(R.randrange(0, L.MIN_ETH_WEI))
    if k < 0.3:
        return R.choice([None, "abc", "", "1_000_000_000_000_000_000", " 70000000000000000 "])
    if k < 0.4:
        return str(R.randrange(10**24, 10**27))
    if k < 0.5:  # exact eighths of an ETH: round(usd, 2) ties at some prices
        return str(R.randrange(1, 4000) * 10**18 // 8)
    return str(R.randrange(L.MIN_ETH_WEI, 10**21))


def random_eth_row():
    frm = addr()
    k = R.random()
    to = None if k < 0.05 else frm if k < 0.1 else addr()
    st = R.random()
    row = {"from": party_obj(frm), "to": party_obj(to), "timestamp": iso_us(R.randrange(1450000000, 1800000000)),
           "hash": "0x" + "".join(R.choice("0123456789abcdefABCDEF") for _ in range(8))}
    v = eth_value()
    if v is not None or R.random() < 0.5:
        row["value"] = v
    if st < 0.08:
        row["status"], row["result"] = "error", "Reverted"
    elif st < 0.12:
        row["status"], row["result"] = "ok", "reverted"
    elif st < 0.2:
        pass  # neither key
    elif st < 0.24:
        row["status"], row["result"] = None, None
    else:
        row["status"], row["result"] = "ok", "success"
    if R.random() < 0.08:  # duplicate hash
        row["hash"] = "0x1"
    return row


def random_token_row():
    sym = R.choice(["USDT", "USDC", "DAI", "SPAM"])
    contract = CONTRACTS.get(sym) or "0x" + "9" * 40
    r = R.random()
    if r < 0.2:
        contract = contract.lower()
    elif r < 0.3:
        contract = "0x" + contract[2:].upper()
    dec = {"USDT": 6, "USDC": 6, "DAI": 18, "SPAM": 18}[sym]
    dec_field = R.choice([str(dec), str(dec), dec, None, "x", "18" if dec == 6 else "6"])
    eff = dec if dec_field in (None, "x") else int(dec_field)
    k = R.random()
    if k < 0.2:
        raw = 100 * 10**eff - R.choice([1, 0, -1])
    elif k < 0.3:  # eighths: 100.125 and so on, ties for round(x, 2)
        raw = (800 + R.randrange(0, 10**6)) * 10**eff // 8
    elif k < 0.35:
        raw = R.choice([None, "abc", ""])
    else:
        raw = R.randrange(10**eff, 10**(eff + 7))
    frm = addr()
    to = None if R.random() < 0.04 else frm if R.random() < 0.05 else addr()
    tk = {"symbol": "USDT" if sym == "SPAM" else sym, "decimals": dec_field}
    if R.random() < 0.85:
        tk["address_hash"] = contract
    else:
        tk["address"] = contract
    row = {"from": party_obj(frm), "to": party_obj(to), "timestamp": iso_us(R.randrange(1450000000, 1800000000)),
           "token": tk, "total": {"decimals": str(eff), "value": raw if raw is None or isinstance(raw, str) else str(raw)}}
    if R.random() < 0.9:
        row["transaction_hash"] = "0x" + "".join(R.choice("0123456789abcdef") for _ in range(8))
    else:
        row["tx_hash"] = "0x" + "".join(R.choice("0123456789abcdef") for _ in range(8))
    if R.random() < 0.05:
        row["token"] = None
    return row


def safe(fn, *a):
    try:
        return {"ok": fn(*a)}
    except Exception as e:  # the crawler would fail this address; the golden records that
        return {"error": type(e).__name__}


def page_has_dust(items):
    return any(int(i.get("value") or 0) < L.MIN_ETH_WEI for i in items)


def main():
    rules = {"minEth": 0.05, "minStable": L.MIN_STABLE_UNITS, "topCounterparties": L.TOP_COUNTERPARTIES,
             "hubTransferThreshold": L.HUB_TRANSFER_THRESHOLD,
             "tokens": {k: {"address": v["address"], "decimals": v["decimals"]} for k, v in L.TOKENS.items()}}
    out = {"generatedBy": "tools/parity/make_golden.py", "python": platform.python_version(), "rules": rules, "cases": []}

    def add(kind, **kw):
        out["cases"].append(dict(kind=kind, **kw))

    # ---- every fixture shape test_crawl.py builds, through every function
    A, B, Cc, D = T.A, T.B, T.C, T.D
    ETH = T.ETH
    fixtures_eth = [
        [T.eth(A, B, 5 * 10**16 - 1), T.eth(A, B, 5 * 10**16, h="0x2")],
        [T.eth(A, B, ETH, err="1"), T.eth(A, A, ETH), T.eth(A, None, ETH), T.eth(A, B, ETH, h="0x9")],
        [T.eth("0xAB" + "0" * 38, B.upper().replace("0X", "0x"), ETH)],
        [T.eth(A, B, ETH, ts=1700000123)],
        [T.eth(A, B, 1 * ETH, 1700000100, "0xa"), T.eth(A, B, 3 * ETH, 1700000000, "0xb"),
         T.eth(A, B, 2 * ETH, 1700000200, "0xc"), T.eth(A, B, 1 * ETH + 1, 1700000300, "0xd")],
        [T.eth(A, B, ETH), T.eth(B, A, ETH)],
        [T.eth(A, B, 1 * ETH), T.eth(Cc, A, 1 * ETH)],
    ]
    fixtures_tok = [
        [T.tok(A, B, 99_999_999, T.USDT), T.tok(A, B, 100_000_000, T.USDT, h="0x2")],
        [T.tok(A, B, 100 * 10**18 - 1, T.DAI, sym="DAI"), T.tok(A, B, 100 * 10**18, T.DAI, h="0x2", sym="DAI")],
        [T.tok(A, B, 10**8, T.USDC, sym="USDC")],
        [T.tok(A, B, 10**12, "0x" + "9" * 40, sym="USDT")],
        [T.tok(A, B, 10**9, T.USDT.lower(), decimals=6), T.tok(A, B, 10**9, T.USDT.upper().replace("0X", "0x"), decimals=6)],
        [T.tok(A, A, 10**9, T.USDT), T.tok(A, None, 10**9, T.USDT)],
        [T.tok(A, B, 150 * 10**6, T.USDC, sym="USDC", decimals=6)],
        [T.tok(A, B, 150 * 10**18, T.DAI, sym="DAI", decimals=18)],
        [T.tok(A, B, 500 * 10**6, T.USDC, sym="USDC")],
        [T.tok(A, B, 250 * 10**18, T.DAI, sym="DAI")],
        [T.tok(A, B, 200 * 10**6, T.USDT, h="0x1"), T.tok(A, B, 300 * 10**6, T.USDT, h="0x1")],
        [T.tok(A, B, 600 * 10**6, T.USDT), T.tok(D, A, 5000 * 10**6, T.USDC, sym="USDC"), T.tok(B, Cc, 10**12, T.USDT)],
    ]
    for items in fixtures_eth:
        add("cleanEth", source="test_crawl", items=items, out=transfers_json(L.clean_eth_items(items)),
            parties=parties_json(L.collect_parties(items)))
    for items in fixtures_tok:
        add("cleanToken", source="test_crawl", items=items, out=transfers_json(L.clean_token_items(items)),
            parties=parties_json(L.collect_parties(items)))
    # the combine / rank calls of test_crawl.py, with their prices
    combos = [
        (fixtures_eth[4], [], 2000.0, A, None),
        (fixtures_eth[5], fixtures_tok[8], 1000.0, A, None),
        ([], fixtures_tok[9], 1.0, A, None),
        ([], fixtures_tok[10], 1.0, A, None),
        (fixtures_eth[6], fixtures_tok[11], 1000.0, A, 2),
        (fixtures_eth[6], fixtures_tok[11], 1000.0, A, None),
    ]
    top20 = []
    for i in range(20):
        top20.append(T.eth(A, "0x" + f"{i:040x}", (i + 1) * ETH))
    combos.append((top20, [], 1.0, A, None))
    for eth_items, tok_items, price, subject, n in combos:
        ts = L.clean_eth_items(eth_items) + L.clean_token_items(tok_items)
        flows = L.combine_transfers(ts, price)
        kept, top = L.keep_top_flows(subject, flows, n) if n else L.keep_top_flows(subject, flows)
        add("combine", source="test_crawl", eth=eth_items, tokens=tok_items, price=price, subject=subject,
            n=n or L.TOP_COUNTERPARTIES, flows=flows_json(flows), rank=L.rank_counterparties(subject, flows, n or L.TOP_COUNTERPARTIES),
            kept=flows_json(kept), top=top)
    hub_inputs = [
        ({"is_contract": True}, {}), ({"is_contract": False, "metadata": {"tags": [{"name": "DEPOSIT ADDRESS", "slug": "binance-deposit"}]}},
                                       {"transactions_count": "1", "token_transfers_count": "1"}),
        ({"is_contract": False, "name": "Kraken 4", "metadata": None}, None),
        ({"is_contract": False, "metadata": None}, {"transactions_count": "1500", "token_transfers_count": "500"}),
        ({"is_contract": False, "metadata": None}, {"transactions_count": "1500", "token_transfers_count": "501"}),
        ({"is_contract": False, "metadata": None}, {"transactions_count": "5", "token_transfers_count": "0"}),
        (None, None),
    ]
    # every keyword, as a name and as a tag, and the names test_crawl says are not services
    for k in L.EXCHANGE_KEYWORDS:
        hub_inputs.append(({"is_contract": False, "name": f"Some {k.upper()} 2", "metadata": None}, None))
        hub_inputs.append(({"is_contract": False, "name": None, "metadata": {"tags": [{"name": None, "slug": k}]}}, None))
    for name, slug in T.Hubs.NOT_SERVICES:
        hub_inputs.append(({"is_contract": False, "name": name, "metadata": {"tags": [{"name": name, "slug": slug}]}}, None))
    for p, c in hub_inputs:
        add("hub", source="test_crawl", profile=p, counters=c, reason=L.hub_decision(p, c), summary=L.profile_summary(p),
            exchange=L.is_exchange_labelled(p), activity=L.activity_total(c))

    # ---- random scenarios
    for s in range(60):
        eth_items = [random_eth_row() for _ in range(R.randrange(0, 45))]
        tok_items = [random_token_row() for _ in range(R.randrange(0, 45))]
        price = R.choice([1432.98, 2000.0, 2.0, 3000.123, 0.5, 1.0, 1441.57])
        ce = safe(L.clean_eth_items, eth_items)
        ct = safe(L.clean_token_items, tok_items)
        case = {"eth": eth_items, "tokens": tok_items, "price": price,
                "cleanEth": {"ok": transfers_json(ce["ok"])} if "ok" in ce else ce,
                "cleanToken": {"ok": transfers_json(ct["ok"])} if "ok" in ct else ct,
                "parties": parties_json({**L.collect_parties(eth_items), **L.collect_parties(tok_items)}),
                "dust": safe(page_has_dust, eth_items)}
        # combine only over rows the Python accepts (a row it raises on would fail the address)
        good_eth = [r for r in eth_items if "ok" in safe(L.clean_eth_items, [r])]
        good_tok = [r for r in tok_items if "ok" in safe(L.clean_token_items, [r])]
        ts = L.clean_eth_items(good_eth) + L.clean_token_items(good_tok)
        flows = L.combine_transfers(ts, price)
        subject = L._low(R.choice(POOL))
        n = R.choice([1, 3, 5, 15, 15, 15])
        kept, top = L.keep_top_flows(subject, flows, n)
        case.update(goodEth=good_eth, goodTokens=good_tok, flows=flows_json(flows), subject=subject, n=n,
                    rank=L.rank_counterparties(subject, flows, n), kept=flows_json(kept), top=top)
        add("scenario", seed=s, **case)
    for _ in range(300):
        p = None if R.random() < 0.1 else party_obj(addr())
        if p is not None and R.random() < 0.3:
            p["is_contract"] = R.choice([0, 1, "", "yes", None, False])
        c = None if R.random() < 0.2 else {"transactions_count": R.choice(["0", "1999", "2000", "2001", "1000", None, "", "5"]),
                                            "token_transfers_count": R.choice(["0", "1", "2", "1000", None, ""])}
        add("hub", source="random", profile=p, counters=c, reason=L.hub_decision(p, c), summary=L.profile_summary(p),
            exchange=L.is_exchange_labelled(p), activity=L.activity_total(c))
    # merge_flow
    for _ in range(40):
        a = None if R.random() < 0.2 else {"id": "x", "count": R.randrange(1, 5), "amount": R.random()}
        b = {"id": "x", "count": R.randrange(1, 5), "amount": R.random()}
        add("merge", a=a, b=b, out=L.merge_flow(a, b))
    # numbers: int / 10**d, round(x, 2), iso, parse_iso
    for _ in range(400):
        d = R.choice([0, 6, 18, 2, 8])
        raw = R.choice([R.randrange(0, 10**30), R.randrange(0, 10**9), R.randrange(1, 10**6) * 10**d // 8, 2**53 + R.randrange(0, 99)])
        add("div", raw=str(raw), decimals=d, out=raw / 10**d)
    for _ in range(400):
        x = R.choice([R.randrange(0, 10**9) / 8, R.random() * 10**R.randrange(0, 12), R.randrange(0, 10**6) + R.choice([0.125, 0.375, 0.625, 0.875, 0.005, 0.015, 0.675]),
                      R.randrange(1, 10**5) / 8 * R.choice([1432.98, 2.0, 3000.123, 0.5])])
        add("round2", x=x, out=round(x, 2))
    for _ in range(100):
        ts = R.randrange(0, 2**32)
        s = L.iso(ts)
        add("iso", ts=ts, out=s)
        v = s.replace("Z", R.choice([".000000Z", ".999999Z", ".5Z", "Z", "+00:00", ".123456+02:00"]))
        add("parseIso", s=v, **safe(L.parse_iso, v))
    # crawl.next_url on next_page_params shapes seen in data/cache, plus odd values
    base = "https://eth.blockscout.com/api/v2/addresses/" + POOL[0] + "/transactions?sort=value&order=desc"
    shapes = [
        {"index": 127, "value": "3999445600000000000", "hash": "0x6076", "inserted_at": "2021-08-24T09:08:25.614439Z", "block_number": 12816626, "fee": "554400000000000"},
        {"index": 26, "token": "0xdAC17F958D2ee523a2206206994597C13D831ec7", "block_number": 13185403},
        {"index": 49, "block_number": 26591056},
        {"a": None, "b": "x y/z?&=+", "c": True, "d": "(it's)*!~", "e": 0},
        {}, None,
    ]
    for p in shapes:
        add("nextUrl", base=base, body={"next_page_params": p}, out=C.next_url(base, {"next_page_params": p}))

    path = os.path.join(WEB, "test-data", "live-parity-golden.json")
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(out, f, separators=(",", ":"))
    kinds = {}
    for c in out["cases"]:
        kinds[c["kind"]] = kinds.get(c["kind"], 0) + 1
    print(f"wrote {path}: {len(out['cases'])} cases {kinds}")


if __name__ == "__main__":
    main()

import unittest

import crawl_logic as L

A = "0x" + "a" * 40
B = "0x" + "b" * 40
C = "0x" + "c" * 40
D = "0x" + "d" * 40
USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7"
USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"
DAI = "0x6B175474E89094C44Da98b954EedeAC495271d0F"
ETH = 10**18


def _iso_us(ts):
    return L.iso(ts).replace("Z", ".000000Z")


def _obj(a):
    return {"hash": a, "is_contract": False, "name": None, "metadata": None} if a else None


def eth(frm, to, wei, ts=1700000000, h="0x1", err="0"):
    return {"from": _obj(frm), "to": _obj(to), "value": str(wei), "timestamp": _iso_us(ts), "hash": h,
            "status": "error" if err == "1" else "ok", "result": "execution reverted" if err == "1" else "success"}


def tok(frm, to, raw, contract, ts=1700000000, h="0x1", sym="USDT", decimals=None):
    if decimals is None:
        decimals = {USDT: 6, USDC: 6, DAI: 18}.get(contract, 18)
    return {"from": _obj(frm), "to": _obj(to), "timestamp": _iso_us(ts), "transaction_hash": h,
            "token": {"address_hash": contract, "symbol": sym, "decimals": str(decimals)},
            "total": {"decimals": str(decimals), "value": str(raw)}}


class CleanEth(unittest.TestCase):
    def test_threshold_exact(self):
        rows = [eth(A, B, 5 * 10**16 - 1), eth(A, B, 5 * 10**16, h="0x2")]
        out = L.clean_eth_items(rows)
        self.assertEqual([t["hash"] for t in out], ["0x2"])

    def test_failed_self_and_creation(self):
        rows = [eth(A, B, ETH, err="1"), eth(A, A, ETH), eth(A, None, ETH), eth(A, B, ETH, h="0x9")]
        out = L.clean_eth_items(rows)
        self.assertEqual([t["hash"] for t in out], ["0x9"])

    def test_lowercases(self):
        out = L.clean_eth_items([eth("0xAB" + "0" * 38, B.upper().replace("0X", "0x"), ETH)])
        self.assertEqual(out[0]["from"], "0xab" + "0" * 38)
        self.assertEqual(out[0]["to"], B)


class V2Shape(unittest.TestCase):
    def test_iso_timestamp_parsed(self):
        out = L.clean_eth_items([eth(A, B, ETH, ts=1700000123)])
        self.assertEqual(out[0]["ts"], 1700000123)
        self.assertEqual(L.parse_iso("2024-12-02T09:40:59.000000Z"), 1733132459)

    def test_status_handling(self):
        bad = eth(A, B, ETH, h="0xbad")
        bad["status"], bad["result"] = "error", "out of gas"
        odd = eth(A, B, ETH, h="0xodd")
        odd["status"] = "ok"
        odd["result"] = "reverted"
        good = eth(A, B, ETH, h="0xgood")
        self.assertEqual([t["hash"] for t in L.clean_eth_items([bad, odd, good])], ["0xgood"])

    def test_contract_creation_to_null(self):
        self.assertEqual(L.clean_eth_items([eth(A, None, ETH)]), [])

    def test_decimals_taken_from_token_object(self):
        row = tok(A, B, 150 * 10**6, USDC, sym="USDC", decimals=6)
        self.assertEqual(L.clean_token_items([row])[0]["decimals"], 6)
        row = tok(A, B, 150 * 10**18, DAI, sym="DAI", decimals=18)
        self.assertEqual(L.clean_token_items([row])[0]["decimals"], 18)

    def test_parties_collected(self):
        row = eth(A, B, ETH)
        row["to"]["is_contract"] = True
        row["to"]["name"] = "Router"
        info = L.collect_parties([row])
        self.assertTrue(info[B]["is_contract"])
        self.assertEqual(L.hub_decision(info[B], None), "contract")
        self.assertIsNone(L.hub_decision(info[A], None))


class CleanToken(unittest.TestCase):
    def test_threshold_6_decimals(self):
        out = L.clean_token_items([tok(A, B, 99_999_999, USDT), tok(A, B, 100_000_000, USDT, h="0x2")])
        self.assertEqual([t["hash"] for t in out], ["0x2"])
        self.assertEqual(out[0]["decimals"], 6)

    def test_threshold_18_decimals(self):
        out = L.clean_token_items([tok(A, B, 100 * 10**18 - 1, DAI, sym="DAI"),
                                  tok(A, B, 100 * 10**18, DAI, h="0x2", sym="DAI")])
        self.assertEqual([t["hash"] for t in out], ["0x2"])
        self.assertEqual(out[0]["asset"], "DAI")

    def test_6_decimal_value_not_mistaken_for_18(self):
        # 100 USDC is 10**8 raw, which would be dust if read as 18 decimals
        out = L.clean_token_items([tok(A, B, 10**8, USDC, sym="USDC")])
        self.assertEqual(len(out), 1)

    def test_spam_token_with_whitelisted_symbol_rejected(self):
        spam = "0x" + "9" * 40
        out = L.clean_token_items([tok(A, B, 10**12, spam, sym="USDT")])
        self.assertEqual(out, [])

    def test_case_insensitive_address(self):
        out = L.clean_token_items([tok(A, B, 10**9, USDT.lower(), decimals=6), tok(A, B, 10**9, USDT.upper().replace("0X", "0x"), decimals=6)])
        self.assertEqual(len(out), 2)

    def test_self_and_empty_to(self):
        out = L.clean_token_items([tok(A, A, 10**9, USDT), tok(A, None, 10**9, USDT)])
        self.assertEqual(out, [])


class Combine(unittest.TestCase):
    def test_amounts_count_times_hashes(self):
        ts = L.clean_eth_items([
            eth(A, B, 1 * ETH, 1700000100, "0xa"),
            eth(A, B, 3 * ETH, 1700000000, "0xb"),
            eth(A, B, 2 * ETH, 1700000200, "0xc"),
            eth(A, B, 1 * ETH + 1, 1700000300, "0xd"),
        ])
        f = L.combine_transfers(ts, 2000.0)[f"{A}-{B}-ETH"]
        self.assertAlmostEqual(f["amount"], 7.0, places=9)
        self.assertEqual(f["usd"], round(f["amount"] * 2000, 2))
        self.assertEqual(f["count"], 4)
        self.assertEqual(f["firstAt"], L.iso(1700000000))
        self.assertEqual(f["lastAt"], L.iso(1700000300))
        self.assertEqual(f["txs"], ["0xb", "0xc", "0xd"])

    def test_separate_by_direction_and_asset(self):
        ts = L.clean_eth_items([eth(A, B, ETH), eth(B, A, ETH)]) + \
            L.clean_token_items([tok(A, B, 500 * 10**6, USDC, sym="USDC")])
        flows = L.combine_transfers(ts, 1000.0)
        self.assertEqual(set(flows), {f"{A}-{B}-ETH", f"{B}-{A}-ETH", f"{A}-{B}-USDC"})
        self.assertEqual(flows[f"{A}-{B}-USDC"]["usd"], 500.0)
        self.assertEqual(flows[f"{A}-{B}-USDC"]["amount"], 500.0)

    def test_dai_amount(self):
        ts = L.clean_token_items([tok(A, B, 250 * 10**18, DAI, sym="DAI")])
        f = L.combine_transfers(ts, 1.0)[f"{A}-{B}-DAI"]
        self.assertEqual(f["amount"], 250.0)

    def test_duplicate_hash_listed_once(self):
        ts = L.clean_token_items([tok(A, B, 200 * 10**6, USDT, h="0x1"), tok(A, B, 300 * 10**6, USDT, h="0x1")])
        f = L.combine_transfers(ts, 1.0)[f"{A}-{B}-USDT"]
        self.assertEqual(f["txs"], ["0x1"])
        self.assertEqual(f["count"], 2)


class Ranking(unittest.TestCase):
    def _flows(self):
        ts = L.clean_eth_items([eth(A, B, 1 * ETH), eth(C, A, 1 * ETH)]) + \
            L.clean_token_items([tok(A, B, 600 * 10**6, USDT), tok(D, A, 5000 * 10**6, USDC, sym="USDC"),
                                tok(B, C, 10**12, USDT)])
        return L.combine_transfers(ts, 1000.0)

    def test_sum_across_directions_and_assets(self):
        # B: 1000 (eth) + 600 = 1600 ; C: 1000 ; D: 5000
        self.assertEqual(L.rank_counterparties(A, self._flows()), [D, B, C])

    def test_top_n_and_only_flows_with_subject(self):
        kept, top = L.keep_top_flows(A, self._flows(), n=2)
        self.assertEqual(top, [D, B])
        self.assertTrue(all(A in (f["from"], f["to"]) for f in kept.values()))
        self.assertFalse(any(C in (f["from"], f["to"]) for f in kept.values()))

    def test_top_15_cap(self):
        flows = {}
        for i in range(20):
            other = "0x" + f"{i:040x}"
            flows.update(L.combine_transfers(L.clean_eth_items([eth(A, other, (i + 1) * ETH)]), 1.0))
        kept, top = L.keep_top_flows(A, flows)
        self.assertEqual(len(top), 15)
        self.assertEqual(len(kept), 15)
        self.assertNotIn("0x" + f"{0:040x}", top)


class Hubs(unittest.TestCase):
    def test_contract(self):
        self.assertEqual(L.hub_decision({"is_contract": True}, {}), "contract")

    def test_exchange_tag(self):
        p = {"is_contract": False, "metadata": {"tags": [{"name": "DEPOSIT ADDRESS", "slug": "binance-deposit"}]}}
        self.assertEqual(L.hub_decision(p, {"transactions_count": "1", "token_transfers_count": "1"}), "exchange-label")

    def test_exchange_name(self):
        self.assertEqual(L.hub_decision({"is_contract": False, "name": "Kraken 4", "metadata": None}, None), "exchange-label")

    def test_high_activity_boundary(self):
        p = {"is_contract": False, "metadata": None}
        self.assertIsNone(L.hub_decision(p, {"transactions_count": "1500", "token_transfers_count": "500"}))
        self.assertEqual(L.hub_decision(p, {"transactions_count": "1500", "token_transfers_count": "501"}), "high-activity")

    def test_ordinary(self):
        self.assertIsNone(L.hub_decision({"is_contract": False, "metadata": None}, {"transactions_count": "5", "token_transfers_count": "0"}))

    # Names and tags seen on addresses of the 2026-12-09 snapshot (see crawler/rehub_snapshot.py).
    SERVICE_TAGS = [
        ("Circle: Hot Wallet", "circle-hot-wallet"), ("changehero: Hot Wallet", "changehero-hot-wallet"),
        ("HOT WALLET", "hot-wallet"), ("CoinPayments.net 1", "coinpaymentsnet-1"), ("Payments", "payments"),
        ("Native: PMM 1", "native-pmm-1"), ("NEAR Intents", "near-intents"), ("Shakepay 7", "shakepay-7"),
        ("Tezro 1", "tezro-1"), ("Kuna 2", "kuna-2"), ("Bitpanda 12", "bitpanda-12"), ("LAToken 11", "latoken-11"),
        ("BtcTurk Deprecated 1", "btcturk-deprecated-1"), ("EXMO.me 1", "exmome-1"), ("Nobitex 3", "nobitex-3"),
        ("Swapster", "swapster"), ("Mining", "mining"), ("Cobo: Custody 1", "cobo-custody-1"),
        ("Across Protocol: Relayer 2", "across-protocol-relayer-2"), ("Market Maker", "market-maker"),
    ]
    NOT_SERVICES = [
        ("Ronin Bridge Exploiter 30", "ronin-bridge-exploiter-30"), ("Gitcoin Grants: ZeroPool", "gitcoin-grants-zeropool"),
        ("Farcaster", "warpcast-account"), ("Metamask User", "metamask-user"), ("Contract Deployer", "contract-deployer"),
        ("Kunal", "kunal"), ("DAO Voter", "dao-voter"), ("Alameda Research", "alameda-research"),
    ]

    def test_service_tags_are_hubs(self):
        for name, slug in self.SERVICE_TAGS:
            by_name = {"is_contract": False, "name": name, "metadata": None}
            by_tag = {"is_contract": False, "name": None, "metadata": {"tags": [{"name": name, "slug": slug}]}}
            by_slug = {"is_contract": False, "name": None, "metadata": {"tags": [{"name": None, "slug": slug}]}}
            for p in (by_name, by_tag):
                self.assertEqual(L.hub_decision(p, None), "exchange-label", name)
            self.assertEqual(L.hub_decision(by_slug, None), "exchange-label", slug)

    def test_other_tags_are_not_hubs(self):
        for name, slug in self.NOT_SERVICES:
            p = {"is_contract": False, "name": name, "metadata": {"tags": [{"name": name, "slug": slug}]}}
            self.assertIsNone(L.hub_decision(p, {"transactions_count": "5", "token_transfers_count": "0"}), name)

    def test_no_profile(self):
        self.assertIsNone(L.hub_decision(None, None))


class PublicLabel(unittest.TestCase):
    def test_hub_ordinary_label_kept(self):
        self.assertEqual(L.public_label("Binance: Deposit Address", True), "Binance: Deposit Address")
        self.assertEqual(L.public_label("UniswapV3Pool", True), "UniswapV3Pool")

    def test_non_hub_label_dropped(self):
        self.assertIsNone(L.public_label("Binance: Deposit Address", False))
        self.assertIsNone(L.public_label("skywinder.eth", False))
        self.assertIsNone(L.public_label("Binance 14", None))

    def test_each_blocked_word_dropped_for_hubs(self):
        for w in L.LABEL_BLOCKLIST:
            self.assertIsNone(L.public_label(f"Big {w.upper()} thing", True), w)
        self.assertEqual(len(L.LABEL_BLOCKLIST), 17)

    def test_ens_name_dropped_for_hubs(self):
        self.assertIsNone(L.public_label("vitalik.eth", True))
        self.assertIsNone(L.public_label("Vitalik.ETH", True))
        self.assertEqual(L.public_label("ethereum.eth.limo", True), "ethereum.eth.limo")

    def test_empty_and_null(self):
        for v in ("", "   ", None, 42):
            self.assertIsNone(L.public_label(v, True))
            self.assertIsNone(L.public_label(v, False))

    def test_shared_cases(self):
        import json, os
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "web", "test-data", "label-policy-cases.json")
        with open(path, encoding="utf-8") as f:
            cases = json.load(f)
        self.assertGreaterEqual(len(cases), 30)
        for c in cases:
            self.assertEqual(L.public_label(c["label"], c["hub"]), c["expected"], c["why"])


if __name__ == "__main__":
    unittest.main()

# Snapshot format

The crawler writes one file, `data/snapshot.json`. The web page reads that file and
loads it into Relate. This document is the contract between the two.

All text is UTF-8. All address and transaction hashes are lowercase and start with `0x`.
All timestamps are ISO 8601 in UTC, for example `2026-11-08T03:28:23Z`.

## Top level

```json
{
  "meta": { },
  "addresses": [ ],
  "flows": [ ]
}
```

## `meta`

| Field | Type | Meaning |
|---|---|---|
| `schemaVersion` | number | `1` |
| `generatedAt` | string | When the crawl finished |
| `chain` | string | `"ethereum-mainnet"` |
| `sanctions.source` | string | Human-readable name of the list |
| `sanctions.listUrl` | string | URL the list was downloaded from |
| `sanctions.listUpdatedAt` | string | Date of the list's last update |
| `sanctions.count` | number | Number of flagged addresses in the list |
| `transactions.source` | string | `"Blockscout"` |
| `transactions.baseUrl` | string | API base URL |
| `ethPriceUsd` | number | ETH price used for the approximate USD figures |
| `latestBlock` | number | Chain height when the crawl started |
| `rules` | object | Every threshold used (see below) |
| `counts` | object | `addresses`, `flows`, `flagged`, `hubs`, `expanded`, `controls` |
| `limitations` | string[] | Plain-language limits, shown on the page |

`rules` holds: `minEth` (0.05), `minStable` (100), `tokens` (symbol to
`{address, decimals}`), `topCounterparties` (15), `hubTransferThreshold` (2000),
`rounds` (2), `maxHop1Expansions` (600), `pageSize` (50), `ethOrder`
("largest-first"), `tokenOrder` ("newest-first"), `ethPagesSeed` (10),
`ethPagesOther` (4), `tokenPagesSeed` (6), `tokenPagesOther` (2), `labelPolicy` (a sentence stating the label and tag rule
above; `limitations` repeats it in one plain sentence).

ETH transfers are read largest first, stopping at the dust threshold or the page
cap. Stablecoin transfers are read newest first up to the page cap, per token.

## `addresses[]`

| Field | Type | Meaning |
|---|---|---|
| `hash` | string | The address |
| `flagged` | boolean | On the sanctions list |
| `hop` | number or null | Shortest crawl distance from a flagged address: 0, 1 or 2. `null` for control addresses and their neighbours that were not otherwise reached |
| `control` | boolean | One of the unrelated addresses added on purpose |
| `isContract` | boolean or null | `null` when the profile was not fetched |
| `hub` | boolean | High-traffic address that paths must not pass through |
| `hubReason` | string or null | `"contract"`, `"exchange-label"`, `"high-activity"` or `null` |
| `label` | string or null | Name from Blockscout, kept only for hubs (`hub` is true), where it explains why paths skip the address. `null` for every other address, and for a hub whose name contains launder, compromis, hack, exploit, scam, phish, stolen, theft, thief, heist, drain, fraud, attacker, rug, sanction, ofac or blocked (any case), or ends with `.eth` |
| `tags` | string[] | Always `[]`: explorer tags are not stored |
| `expanded` | boolean | The crawler fetched this address's transfers |
| `truncated` | boolean | The address had more transfers than the crawler read |
| `txCount` | number or null | Blockscout transaction count |
| `tokenTransferCount` | number or null | Blockscout token transfer count |

## `flows[]`

One flow is every transfer of one asset from one address to another, combined.

| Field | Type | Meaning |
|---|---|---|
| `id` | string | `"<from>-<to>-<asset>"` |
| `from` | string | Sender address |
| `to` | string | Receiver address |
| `asset` | string | `"ETH"`, `"USDT"`, `"USDC"` or `"DAI"` |
| `amount` | number | Total in units of the asset |
| `usd` | number | Approximate USD value: ETH at `meta.ethPriceUsd`, stablecoins at 1 |
| `count` | number | Number of transfers combined |
| `firstAt` | string | Time of the earliest transfer |
| `lastAt` | string | Time of the latest transfer |
| `txs` | string[] | Up to 3 transaction hashes, largest first, as evidence |

Every `from` and `to` appears in `addresses`. No flow has `from` equal to `to`.

## How it maps to the graph

```
(:Address {hash, flagged, hop, control, isContract, hub, hubReason, label, expanded, truncated})
  -[:SENT {id, asset, amount, usd, count, firstAt, lastAt, txs}]->
(:Address)
```

Two addresses can have several `SENT` relationships between them, one per asset and direction.

## Rule for paths

A path between a queried address and a flagged address may start or end at a hub,
but may not pass through one. Hubs are exchanges and other high-traffic addresses
that connect nearly everyone, so a path through one says nothing.

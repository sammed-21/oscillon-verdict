# Oscillon Verdict: fee or leak?

> Before your agent adds liquidity to a Uniswap v4 pool, it pays 3¢ in HBAR and gets **GO / AVOID**: will this position earn more in fees than it leaks to arbitrage (LVR)? If the verdict turns out wrong, the buyer is refunded in full automatically. Every sale, quote, refusal, settlement, refund and cost is on a Hedera HCS topic.

The verdict compares the fee rate vs the arbitrage-leak rate for this position over the horizon. It is not a price-direction call. 1h horizon is for the demo; the default is 24h.

## Live proof (Hedera testnet)

- **Seller agent account:** `0.0.11756683` · [HashScan](https://hashscan.io/testnet/account/0.0.11756683)
- **HCS ledger topic:** `0.0.11758197` · [HashScan](https://hashscan.io/testnet/topic/0.0.11758197)
- **Scout (our own buyer, `self_demo`, never counted as revenue):** `0.0.11756696` · [HashScan](https://hashscan.io/testnet/account/0.0.11756696)
- **Paid verdicts so far (self_demo):** `q_eeab16ff…` AVOID · [payment](https://hashscan.io/testnet/transaction/0.0.7162784-1796554514-532480798) (SALE #6, QUOTE #7) · `q_720caa13…` AVOID · [payment](https://hashscan.io/testnet/transaction/0.0.7162784-1796556464-313017965) (SALE #8, QUOTE #9)
- **Refusals, never charged:** REFUSE #4 (`size_cap`), REFUSE #5 (`out_of_range`)
<!-- ADD when it exists:
- **External payment:** `0.0.XXXX` (who) · [payment](https://hashscan.io/testnet/transaction/<tx>) · SALE #N
- **Data input bought by the agent (COST `data_input`):** <provider> (`0.0.XXXX`), <what> · [payment](https://hashscan.io/testnet/transaction/<tx>) · COST #N
- **Refund path (forced demo, self_demo):** `q_eeab16ff…` scored WRONG with `FORCE_OUTCOME=WRONG` · [refund](https://hashscan.io/testnet/transaction/<tx>) · SETTLE #N (`"forced": true`, real replay numbers) · REFUND #N
- **Honest settlement:** `q_720caa13…` → <CORRECT/WRONG/PUSH> (fees $x, LVR $y, net $z) · SETTLE #N · bundle `bundles/q_720caa13-fb66-4d67-9925-48d6b8c965ff.json`
  -->

Payment transaction IDs start with `0.0.7162784`, the Blocky402 facilitator that submits the transfer. The HBAR moves from the buyer to the seller inside that transaction.

<!-- PASTE the books here when ready, then remove this comment's markers:
## The books (live HCS ledger)
External payers only; self_demo listed separately and never added in.

| Received | Refunded | Open | Costs | Net (settled only) | Settled | Correct | Wrong | Push | Refused |
|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | |

**Self-demo (not revenue):** received … · refunded … · count …
-->

## How an agent calls it

- **Server:** `GET <PUBLIC_URL>/verdict`. `GET /pools` (free) lists the two allowlisted pools with their tick and price; `GET /health` is free too.
- **Price:** 3¢ per verdict, paid in native HBAR via x402 (Blocky402 facilitator, `hedera:testnet`, asset `0.0.0`). At the configured rate of $0.17/HBAR that is **17,647,059 tinybar**.
- **Refused requests return HTTP 422 before any payment is requested.** They are never charged.

```
GET /verdict?pool=<poolId>&tickLower=<int>&tickUpper=<int>&size_usd=10000&horizon_h=1
```

| Pool (Base, Uniswap v4, native ETH / USDC, no hooks) | PoolId                                                               |
| ---------------------------------------------------- | -------------------------------------------------------------------- |
| ETH/USDC 0.05% (tick spacing 10)                     | `0x96d4b53a38337a5733179751781178a2613306063c511b78cd02684739288c0a` |
| ETH/USDC 0.30% (tick spacing 60)                     | `0xe070797535b13431808f8fc81fdbe7b41362960ed0b55bc2b6117c49c51b7eb9` |

**Buy one verdict from your own testnet account** (create one at https://portal.hedera.com; use the DER private key):

```
git clone <this repo> && cd <repo> && npm install
BUYER_ACCOUNT_ID=0.0.xxxx BUYER_PRIVATE_KEY=3030... VERDICT_URL=<PUBLIC_URL> npx tsx src/scout/buyer.ts
```

It makes one paid call (capped at 1 HBAR), then prints the verdict and the HashScan link of your payment. Your key never leaves your machine.

**A real paid response** (quote `q_eeab16ff…`, Scout, 6 Dec 2026; `stats_snapshot` shortened here). The scope sentence above is now appended to every `reason`; this quote predates that change.

```json
{
  "quote_id": "q_eeab16ff-3154-4be6-8dfe-bdce689a498e",
  "verdict": "AVOID",
  "request": { "pool": "0x96d4b53a38337a5733179751781178a2613306063c511b78cd02684739288c0a", "tickLower": -204320, "tickUpper": -203320, "size_usd": "10000", "horizon_h": 1 },
  "exp_fees_usd": "2.280692",
  "exp_lvr_usd": "10.108273",
  "net_usd": "-7.827581",
  "breakeven_volume_usd": "1044240.364512",
  "max_profitable_size_usd": "0.000000",
  "push_threshold_usd": "0.500000",
  "samples": 75191,
  "reason": "fees $2.28 vs LVR $10.11 over 1h; pool leaks at any size",
  "stats_snapshot": {
    "pair": "ETH/USDC",
    "fee_pips": 500,
    "current_tick": -203816,
    "price": "1408.73",
    "sigma_daily": "0.078625",
    "volume_usd_daily_in_typical_range": "235608.10",
    "lvr_ratio": "0.7751",
    "window_days": 7,
    "ref_src": "binance:ETHUSDT:1s",
    "…": "…"
  }
}
```

Payment: [0.0.7162784@1796554514.532480798](https://hashscan.io/testnet/transaction/0.0.7162784-1796554514-532480798).

## Architecture

1. **Stats** (`engine/make_pool_stats.py`): 7 days of Uniswap v4 `Swap` logs from Base, plus Binance ETHUSDT 1-second closes → volatility, calibrated volume and `lvr_ratio` per pool (`engine/pools/*.json`).
2. **Verdict** (`src/server/verdict.ts`, pure): expected fees vs expected LVR (σ²·L·√P/4 × `lvr_ratio`) for the requested range, size and horizon → GO / AVOID, or REFUSE when too close to call.
3. **Sale** (`src/server/index.ts`): validation runs before the x402 paywall, so a refusal is a free 422. Paid verdicts are stored, then SALE + QUOTE go to HCS.
4. **Settlement** (`engine/settle.py`): after the horizon, it rebuilds the quotes from HCS, replays the real swaps against the Binance price (`engine/replay.py`, pure Decimal), writes `bundles/<quote_id>.json` and publishes SETTLE with the bundle's sha256.
5. **Refund:** WRONG → the exact paid tinybars go back from the seller, at most once (checked locally, on the topic, and against the Mirror Node's transfers) → REFUND on HCS.
6. **Costs:** the agent pays for its own data input from the seller account (`src/input/buyInput.ts`) → COST `data_input` on HCS.

Anyone can rerun a settlement: `.venv/bin/python engine/replay.py --bundle bundles/<quote_id>.json --check`. Settlement rule: [SETTLEMENT_SPEC.md](SETTLEMENT_SPEC.md).

## Economics

- **3¢ per verdict**, paid in HBAR at quote time.
- **WRONG → full refund** of what was paid. **CORRECT → kept.**
- **PUSH → no refund (disclosed).** PUSH applies when |net| < max(0.5 bps × size, $0.01), or when a reference price is missing.
- **REFUSE → free.** HTTP 422, no payment requested.
- **Reserve rule:** the server refuses new quotes unless the seller's balance covers every open quote's refund plus 1 HBAR.
- **Our own purchases** (Scout, `self_demo`) are never counted as revenue.

More in [ECONOMICS.md](ECONOMICS.md).

## Known limitations

- **HBAR/USD is a fixed placeholder rate** (`HBAR_USD=0.17` in the config), not a live price. Every SALE records the rate used.
- **Pool stats are refreshed by hand** (`make_pool_stats.py`, about 3 minutes). The server refuses quotes when the stats file is more than 2 hours old, and the tick and price in a verdict come from that file, not from the live pool.
- **`lvr_ratio` and the fee volume are calibrated on 7 days** of replays of one ±5% $10k position per day.
  - The latest run measured `lvr_ratio` at 0.749 (0.05% pool) and 0.782 (0.3% pool).
  - On position shapes not used in the fit (±2% $2k, ±10% $50k), the model is within 0.80–1.55× of the replay on fees and on LVR.
  - A one-day units check gave 0.689 and 0.681 for measured LVR ÷ formula.
  - These are backtest numbers, not revenue.
- **Testnet money, mainnet data.** Payments, refunds and the ledger are on Hedera testnet; the pools, swaps and prices are real Base mainnet and Binance data.
- **Settlement runs by hand on the operator's machine**, not on a schedule. The QUOTE messages so far carry `settle_sha: "unset"`; SETTLE messages carry the git commit of `settle.py`.
- **USDT is treated as USD** for the reference price.

## Setup

```
npm install
cp .env.example .env                       # fill in values
npm run topic                              # once: creates the HCS topic → HCS_TOPIC_ID
python3.11 -m venv .venv && .venv/bin/pip install -r engine/requirements.txt
.venv/bin/python engine/make_pool_stats.py # writes engine/pools/*.json (about 3 min)
npm test && npm run test:refuse && .venv/bin/python -m unittest discover -s engine
npm run server                             # http://localhost:4021/health
cloudflared tunnel --url http://localhost:4021   # public URL
```

```
.venv/bin/python engine/settle.py --dry-run          # preview
.venv/bin/python engine/settle.py                    # settle due quotes; running it again does nothing
FORCE_OUTCOME=WRONG .venv/bin/python engine/settle.py # refund demo: one self_demo quote, once per topic
npm run input -- --to 0.0.PROVIDER --provider "<who>" --what "<what>" --cents 5   # paid input
```

The required variables are listed in [.env.example](.env.example). `BASE_RPC_URL` must allow `eth_getLogs` (we used `https://base-rpc.publicnode.com`).

## Prior-work disclosure

The swap-replay math (the LP inventory replay in our earlier research backtest) existed before this event. It was ported to Decimal and to Uniswap v4 data here. The agent, x402 payments, verdict server, settlement, refunds, the paid input and the HCS ledger were built during Agentic Markets.

## What's next

- 24h and 7-day horizons as the default product (1h is for the demo).
- Per-pool reports for issuers and vault curators.
- Live calibration: publish every settled verdict's outcome and re-fit `lvr_ratio` and the fee volume from them, with every wrong verdict listed.

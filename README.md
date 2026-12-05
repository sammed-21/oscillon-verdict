# Oscillon Verdict: fee or leak?

> Before your agent adds liquidity, it pays 3¢ and gets **GO / AVOID**: will this Uniswap v4 position earn more in fees than it leaks to arbitrage (LVR)? If the verdict is wrong, the buyer is refunded in full automatically. Every quote, settlement, refund and cost is on Hedera HCS.

_TODO: fill as you build._

## Live proof
- Seller agent account: `0.0.X` · [HashScan]()
- HCS ledger topic: `0.0.Y` · [HashScan]()
- External payers: (account IDs + who they are; self-demo calls listed separately)
- Data input purchased: (provider name, what was bought, COST txId · [HashScan]())

## How an agent calls it

- **Endpoint:** `GET <TODO: public URL>/verdict`
- **Price:** 3¢ per verdict, paid in HBAR via x402 (converted at the HBAR/USD rate recorded at quote time). Refused requests (HTTP 422) are never charged.

**Request**
```
GET /verdict?pool=<poolId>&tickLower=<int>&tickUpper=<int>&size_usd=10000&horizon_h=1
```

**402 response (payment required)**
```
TODO (step 3): paste the real 402 response captured from the server.
Its shape comes from the x402 package confirmed in the Blocky402 / Hedera docs.
```

**Paid response**
```json
{
  "quote_id": "TODO",
  "verdict": "GO | AVOID",
  "exp_fees_usd": "TODO",
  "exp_lvr_usd": "TODO",
  "net_usd": "TODO",
  "breakeven_volume_usd": "TODO",
  "max_profitable_size_usd": "TODO",
  "samples": 0,
  "reason": "TODO",
  "hashscan": "TODO"
}
```
_TODO (step 3): replace with a real captured response._

**x402 client (≈10 lines)**
```ts
// TODO (step 6): paste the working snippet from src/scout/buyer.ts,
// using the x402 client package confirmed in the Blocky402 / Hedera docs.
```

## Why the verdicts are worth buying (30-day frozen replay)

Backtest only. **None of these numbers count as revenue.**

- Pools, period and frozen parameters: _TODO_
- Verdicts: GO / AVOID / REFUSE counts: _TODO_
- Wrong rate vs the naive baseline: _TODO_
- How to rerun: _TODO_

## The business (live HCS ledger)

Live figures only, read from the HCS topic by `scripts/pnl.ts`. External payers only; self-demo is listed separately.

| Received | Refunded | Open (pending) | Costs | Net (settled only) | Settled | Correct | Wrong | Push | Refused | Wrong rate | Cost per quote |
|---|---|---|---|---|---|---|---|---|---|---|---|

- **Net** = payments on settled quotes − refunds − costs (= CORRECT + PUSH revenue − costs).
- **Cost per quote** = total costs ÷ settled quotes.

**Costs by category**
| data_input | network_hcs | network_schedule | hosting |
|---|---|---|---|

**Self-demo (not revenue):** received _TODO_ · refunded _TODO_ · count _TODO_ (includes the forced-WRONG refund demo).

## Architecture
Buyer agent → x402 (Blocky402) → verdict (replay engine on Uniswap v4 data) → HCS QUOTE → settle after the horizon (replay vs Pyth) → SETTLE → REFUND if wrong → P&L on HCS.

Each hourly settlement window is also locked in advance by a Hedera scheduled transaction with no admin key. At the deadline it publishes `SETTLE_DUE` to the topic. The cron settlement is the primary mechanism; the schedule just makes the deadline public and impossible to cancel.

## Economic model
See `ECONOMICS.md`.

## Settlement rule
See `SETTLEMENT_SPEC.md`.

## Setup
_TODO_

## Prior-work disclosure
The swap-replay engine existed before this event. The agent, x402 payments, settlement, refunds, Scout and the HCS ledger were built during Agentic Markets.

## What's next
The 3¢ endpoint proves the rail. The business is per-pool measurement for issuers and vault curators: a screener across pools, a monthly per-pool report, and public calibration with every wrong day listed.

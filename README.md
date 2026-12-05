# Oscillon Verdict: fee or leak?

> Before your agent adds liquidity, it pays 3¢ and gets **GO / AVOID**: will this Uniswap v4 position earn more in fees than it leaks to arbitrage (LVR)? If the verdict is wrong, the buyer is refunded in full automatically. Every quote, settlement, refund and cost is on Hedera HCS.

_TODO: fill as you build._

## Live proof
- Seller agent account: `0.0.X` · [HashScan]()
- HCS ledger topic: `0.0.Y` · [HashScan]()
- External payers: (account IDs + who they are; self-demo calls listed separately)

## Books (demo period)
| External revenue | Refunds | Costs | Net | Quotes | Correct | Wrong | Push | Refused | Wrong rate |
|---|---|---|---|---|---|---|---|---|---|

## Architecture
Buyer agent → x402 (Blocky402) → verdict (replay engine on Uniswap v4 data) → HCS QUOTE → settle after the horizon (replay vs Pyth) → SETTLE → REFUND if wrong → P&L on HCS.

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

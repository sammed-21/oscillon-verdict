# Economics

## Pricing and outcomes
- **Price:** 3¢ per verdict, paid in HBAR at the HBAR/USD rate recorded at quote time.
- **WRONG:** 100% refund of the exact tinybars paid, sent automatically after settlement.
- **PUSH** (too close to call at settlement): no refund, disclosed up front.
- **REFUSE** (can't defend a verdict, stale data, reserve too low): never charged.
- **Reserve rule:** new quotes are refused if the balance < Σ(open quote payments) + buffer, so every possible refund is always covered.

## Books (live, from the HCS ledger)
External payers only. Self-demo payments (Scout, test calls, the forced-WRONG refund demo) are listed separately and never added in.

- **Received:** all external payments.
- **Refunded:** all refunds sent on WRONG verdicts.
- **Open:** payments for quotes not yet settled. Pending, so not counted in net.
- **Net (settled only):** payments on settled quotes − refunds − costs. This equals CORRECT + PUSH revenue − costs, because each WRONG payment is returned in full.

## Costs
| Category | What |
|---|---|
| `data_input` | a named data purchase, paid from the seller account (provider and item named in the COST note) |
| `network_hcs` | Hedera fees for writing the ledger messages |
| `network_schedule` | Hedera fees for the hourly settlement-deadline schedules (ScheduleCreate + the scheduled submit) |
| `hosting` | server hosting |

Every cost is a `COST` message on HCS, with a txId where one exists.

**Cost per quote** = total costs ÷ settled quotes (all settled quotes, including self-demo, since costs are incurred for both).

## Expected revenue per quote
**3¢ × (1 − wrong_rate) − cost_per_quote**
- wrong_rate: from the 30-day frozen replay, then from live settlements. The two are reported separately.
- cost_per_quote: measured from the COST messages above.

_TODO: fill in the measured cost per quote, the backtest wrong rate and the live wrong rate._

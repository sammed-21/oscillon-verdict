# Economics

- **Price:** 3¢ per verdict, paid in HBAR at the HBAR/USD rate recorded at quote time.
- **WRONG:** 100% refund of the exact tinybars paid, sent automatically after settlement.
- **PUSH** (too close to call at settlement): no refund, disclosed up front.
- **REFUSE** (can't defend a verdict, stale data, reserve too low): never charged.
- **Expected revenue per quote** = 3¢ × (1 − wrong_rate) − cost_per_quote
  - wrong_rate: from the frozen backtest, then live
  - cost_per_quote: HCS messages + amortized data purchases, logged as COST on HCS
- **Reserve rule:** new quotes are refused if the balance < Σ(open quote payments) + buffer, so every possible refund is always covered.
- **Revenue counted:** external payers only. Self-demo (Scout, test calls) is listed separately.

_TODO: fill in measured cost per quote and the backtest wrong rate._

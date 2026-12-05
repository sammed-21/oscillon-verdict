# src/scout/: the buyer agent + external buyer script (build step 6)

Scout makes the agent-to-agent loop visible in the demo. Its payments are **self_demo**: they never count as revenue.

## Files
- `index.ts` (Scout)
  - Own account (`SCOUT_ACCOUNT_ID`), budget cap 2 HBAR, max 5 paid quotes per run, stop when the remaining budget < 2× the quote price.
  - Candidates: a small preset list in the file, e.g. ETH/USDC v4 at ±2%, ±5%, ±10% ranges, $10k, horizon 1h.
  - For each candidate:
    1. **Worth buying?** rough risk = `size_usd × sigma_daily² / 8 × horizon/24` (sigma from `engine/pools/<id>.json`). If risk < quote price → don't buy; log `DECISION {paid:false, reason:"not worth 3¢"}`.
    2. Otherwise pay via the x402 **client** pattern from the Blocky402/Hedera examples → read the verdict.
    3. GO → `action:"enter"` (simulated; log only). AVOID → `"skip"`. 422 REFUSE → `"skip"`, unpaid.
    4. Submit `DECISION` to HCS with the reason (cite exp_fees, exp_lvr, max_profitable_size).
  - Print a readable live feed (this is filmed for the demo), e.g.
    `🔎 ETH/USDC ±5% $10k → risk $6 > 3¢, buying… 💸 paid [hashscan] → ⛔ AVOID (fees $4 vs leak $6; profitable only ≤ $3.2k) → skip`
- `buyer.ts` (for external volunteers)
  - Reads `BUYER_ACCOUNT_ID` + `BUYER_PRIVATE_KEY` from **their** env, makes **one** paid call to the public endpoint, and prints the verdict + HashScan link.
  - Has a top-of-file comment with the exact command to run. Keep it under ~60 lines. No other dependencies beyond what's in package.json.

## Exit check
Scout runs end to end: at least 1 unpaid decision and 2 paid decisions, with DECISION messages visible on HCS. `buyer.ts` works from a fresh testnet account.

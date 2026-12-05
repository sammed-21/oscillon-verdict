# src/server/: the seller agent's x402 endpoint (build steps 3–4)

## First, before writing code
Read the Blocky402 docs (https://blocky402.com/), the Hedera x402 examples and Scaffold-HBAR (https://docs.hedera.com/solutions/tools/scaffold-hbar). Use their server middleware pattern and package names exactly. Confirm with the developer whether testnet settlement is **HBAR or USDC**; default to HBAR.

## Files
- `index.ts`: HTTP server (Hono or Express, whichever the x402 example uses).
  - `GET /health` → `{ok, seller, topic, paused}`
  - `GET /verdict?pool&tickLower&tickUpper&size_usd&horizon_h`
    1. `validate()` + `computeVerdict()`, both cheap with no network calls. If REFUSE (including "too close to call", stale stats or reserve too low) → **HTTP 422** + best-effort REFUSE to HCS. **Never issue a 402 for a refused request.**
    2. Otherwise apply the x402 paywall: price = `usdCentsToTinybars(PRICE_USD_CENTS, rate)`, payTo = seller.
    3. After the facilitator confirms settlement: save the quote (`store.ts`) → respond with the verdict JSON + `quote_id` + HashScan link → async HCS `SALE` + `QUOTE`.
    4. If the payer is the seller or Scout account → `payer_type: "self_demo"`.
- `validate.ts`: allowlisted pool; tickLower < tickUpper; current tick inside the range; size ≤ cap; horizon ∈ {1, 24}; stats age ≤ `STATS_MAX_AGE_MIN`; **reserve rule**: seller balance ≥ Σ(paid amounts of OPEN quotes) + buffer, otherwise REFUSE `reserve`. Simple in-memory rate limit per payer/IP.
- `verdict.ts`: a **pure function** `computeVerdict(stats, req)` implementing root CLAUDE.md §7, including `breakeven_volume_usd` and `max_profitable_size_usd`. Unit test it with 3 cases: an obvious GO, an obvious AVOID, and a near-zero net giving REFUSE.
- `store.ts`: `quotes.json` (or SQLite) with `{id, status: OPEN|SETTLED|REFUNDED, payer, payer_type, paid_tinybar, payment_tx, verdict, request, stats_snapshot, start_ts, settle_after, hbar_usd}`. Write the file atomically.

## Exit check
- **Step 3** (hardcoded verdict OK): Scout or curl pays once → payment on HashScan → SALE + QUOTE on HCS → verdict returned only after payment.
- **Step 4:** real `engine/pools/*.json` drives the verdict; a refused request returns 422 with no payment requested.

Stop after each and show the links.

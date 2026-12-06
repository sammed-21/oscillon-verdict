# engine/: Python LVR engine (stats, replay, settlement) (build steps 4–5)

Read root `CLAUDE.md` §7 and §10, and `LEARN.md` §1–§4 (formulas). The developer may already have a v3 replay engine: **reuse its math and adapt only the data input to Uniswap v4.** Don't rewrite working math.

## Rules
- Python 3.11+, deps in `requirements.txt` (web3, requests, python-dotenv) pinned.
- All price/amount math in `Decimal` or ints. Handle token decimals explicitly (USDC 6, ETH 18). Native ETH may be currency0 (address 0) in v4.
- `replay.py` must be **pure**: no network, no clock, no randomness. Same bundle → same output.
- **Never guess** the PoolManager/StateView addresses or the v4 `Swap` event ABI: read the Uniswap v4 docs/source and confirm with the developer.

## Files
- `fetch_swaps.py`: `fetch_swaps(pool_id, from_block, to_block) -> list[Swap]` from PoolManager `Swap` logs on Base (RPC `getLogs`, chunked by block range). `block_for_timestamp(ts)` by binary search. `pool_state_at(block)` via StateView (`getSlot0`, `getLiquidity`).
- `reference.py`: `ref_price_at(ts) -> Decimal | None`: Binance ETHUSDT 1s close (`binance:ETHUSDT:1s`), public klines endpoint, no key. Cache responses to disk. Return None if the candle is missing; never substitute another source.
- `replay.py`: `replay(position, swaps, ref_prices, start_sqrt_price) -> {fees_usd, lvr_usd, net_usd, in_range_swaps}` per LEARN.md §3:
  - clip each price move to [pa, pb]
  - Δx = L(1/√b − 1/√a), Δy = L(√b − √a)
  - fee share = fee × in-range input × L/(L_active+L)
  - lvr_i = −(Δx·P_ref + Δy)
- `make_pool_stats.py`: writes `pools/<poolId>.json`:
  - `sigma_daily` (EWMA from the Binance ETHUSDT reference over the last 7d)
  - `volume_usd_daily_in_typical_range`
  - `active_liquidity`, `fee_pips`, `current_tick`, `price`
  - `lvr_ratio` (realized replay LVR ÷ formula, last 7–30d)
  - `samples`, `stats_updated_at`

  Run by hand. Refresh before the demo.
- `settle.py`: root §10. Runs locally. Rebuilds the quotes from the **HCS ledger** (QUOTE + SALE via the Mirror Node), not from `quotes.json` (that lives on the server's volume). For each quote whose window ended ≥ 10 min ago and that is not finished on the ledger:
  1. fetch swaps + refs → write `bundles/<quote_id>.json` (reused if present; never edited after SETTLE)
  2. compute sha256 → replay → outcome with push threshold `max(0.5bps×size, $0.01)`; missing ref → PUSH `ref_missing`
  3. SETTLE to HCS via `scripts/hcs_submit.ts` (TS CLI reusing `hcs.ts`)
  4. if WRONG and no existing refund (local `data/settlements.json`, REFUND on the topic, refund transfer on the Mirror Node) → `scripts/refund.ts` (re-checks the topic and Mirror Node itself, refunds the exact SALE tinybars) → REFUND to HCS
  5. status in `data/settlements.json` (SETTLED / REFUNDED); the ledger is the source of truth

  A refund is marked started before sending; a run that finds it started with no tx only checks, never resends.
  `settle_sha` = `SETTLE_GIT_SHA` if set, else `git rev-parse HEAD` (+`+dirty` if `engine/` has local changes).
  `FORCE_OUTCOME=WRONG` env for a one-time refund demo: only a `self_demo` quote, only once per topic, SETTLE carries `forced: true` and the real replay numbers.
  `--dry-run` writes and sends nothing and also previews quotes that are not due yet.
- Sanity script `check_units.py`: for one pool and one day, compare realized replay LVR vs `σ²·L·√P/4`. Print the ratio. **Must be within about 0.2–1.5×** before trusting anything.

## Exit checks
- **Step 4:** `check_units.py` ratio is sane; `pools/*.json` exists for 2 pools.
- **Step 5:** a forced WRONG quote settles → refund tx on HashScan → SETTLE + REFUND on HCS → running settle.py again does nothing (idempotent).

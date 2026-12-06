# engine/pools/: precomputed pool stats (one JSON per allowlisted pool)

Written by `engine/make_pool_stats.py`. Read by `src/server/verdict.ts` and Scout. Refresh by hand before the demo (the server refuses stats older than 2h).

## Schema (`<poolId>.json`)

```json
{
  "pool_id": "0x6c561B446416E1A00E8E93E221854d6eA4171372",
  "chain": "base",
  "pair": "ETH/USDC",
  "fee_pips": 3000,
  "tick_spacing": 10,
  "current_tick": 0,
  "price": "3150.12",
  "token0_decimals": 18,
  "token1_decimals": 6,
  "active_liquidity": "0",
  "sigma_daily": "0.031",
  "volume_usd_daily_in_typical_range": "0",
  "lvr_ratio": "0.62",
  "samples": 0,
  "window_days": 7,
  "ref_src": "binance:ETHUSDT:1s",
  "stats_updated_at": "2026-12-05T00:00:00Z"
}
```

Numbers are strings, to avoid float loss. The values shown are placeholders: never ship them.

How each value is measured (details in `make_pool_stats.py`, window = last 7 days):
- `fee_pips` = slot0 `lpFee` (protocol fee excluded); `protocol_fee_packed` recorded alongside.
- `sigma_daily` = EWMA (half-life 24h) of hourly realized variance of 1-minute Binance log returns, × 24, sqrt.
- `lvr_ratio` = Σ replay LVR ÷ Σ σ_day²·L·√P/4 × time in range, one ±5% $10k position per day.
- `volume_usd_daily_in_typical_range` is **calibrated** like `lvr_ratio`: the V for which the verdict's
  fee formula `V·f·L/(L_now+L)` reproduces the replay fees of the same daily ±5% $10k positions.
  Raw volume overstates fees 2–5× on these pools (liquidity at swap time ≠ L_now; big moves carry
  volume out of a range). The plain average is kept as `volume_usd_daily_raw`.
- `calibration.holdout`: replay ÷ model for position shapes not used in the fit (±2% $2k, ±10% $50k).
- Extra fields (`protocol_fee_packed`, `volume_usd_daily_raw`, `window`, `calibration`) are informational.

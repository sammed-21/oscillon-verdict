// SYNTHETIC pool stats for tests only. Not real pool data: never copy into engine/pools/.
import type { PoolStats } from "./verdict.js";

export const FIXTURE_POOL = "0x" + "ab".repeat(32);
/** ETH/USDC at ≈ $3000 (token0 ETH 18 dec, token1 USDC 6 dec). */
export const FIXTURE_TICK = Math.floor(Math.log(3000e-12) / Math.log(1.0001));
export const FIXTURE_ALIGNED_TICK = Math.floor(FIXTURE_TICK / 10) * 10;

export function syntheticStats(nowMs: number, over: Partial<PoolStats> = {}): PoolStats {
  return {
    pool_id: FIXTURE_POOL,
    chain: "base",
    pair: "ETH/USDC",
    fee_pips: 500,
    tick_spacing: 10,
    current_tick: FIXTURE_TICK,
    price: (Math.pow(1.0001, FIXTURE_TICK) * 1e12).toFixed(2),
    token0_decimals: 18,
    token1_decimals: 6,
    active_liquidity: "100000000000000000",
    sigma_daily: "0.03",
    volume_usd_daily_in_typical_range: "50000000",
    lvr_ratio: "0.6",
    samples: 1000,
    window_days: 7,
    ref_src: "binance:ETHUSDT:1s",
    stats_updated_at: new Date(nowMs - 10 * 60_000).toISOString(),
    ...over,
  };
}

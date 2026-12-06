// PURE verdict function (root CLAUDE.md §7). No IO, no clock, no randomness.
//
// Units: everything on-chain is in RAW token units. active_liquidity from StateView is
// L = sqrt(x_raw · y_raw), and sqrt prices come from ticks: √P_raw = 1.0001^(tick/2),
// where P_raw = token1_raw per token0_raw. The position's L is computed in the same raw
// units, so the fee share L/(L_active+L) is consistent. Values in token1 raw units are
// divided by 10^token1_decimals to get USD (token1 must be the USD stablecoin, e.g.
// ETH/USDC where currency0 = native ETH and currency1 = USDC).
//
// Estimates use JS doubles (relative precision ~1e-16, ample for a forecast).
// Money that actually moves (tinybars) is bigint elsewhere.

export interface PoolStats {
  pool_id: string;
  chain: string;
  pair: string; // "ETH/USDC": token0/token1
  fee_pips: number; // 500 = 0.05%
  tick_spacing: number;
  current_tick: number;
  price: string; // human token1 per token0, e.g. "3150.12"
  token0_decimals: number;
  token1_decimals: number;
  active_liquidity: string; // raw L
  sigma_daily: string; // daily vol, e.g. "0.031"
  volume_usd_daily_in_typical_range: string;
  lvr_ratio: string; // realized / formula
  samples: number;
  window_days: number;
  ref_src: string;
  stats_updated_at: string; // ISO
}

export interface VerdictRequest {
  pool: string;
  tickLower: number;
  tickUpper: number;
  size_usd: number;
  horizon_h: number;
}

export interface VerdictNumbers {
  verdict: "GO" | "AVOID";
  exp_fees_usd: number;
  exp_lvr_usd: number;
  net_usd: number;
  push_threshold_usd: number;
  breakeven_volume_usd: number; // daily in-range volume at which fees = LVR
  max_profitable_size_usd: number; // 0 → pool leaks at any size
  position_liquidity: number; // raw L
  fee_share: number; // L / (L_active + L)
  samples: number;
  reason: string;
}

export type VerdictResult =
  | ({ kind: "VERDICT" } & VerdictNumbers)
  | { kind: "REFUSE"; reason: string; exp_fees_usd?: number; exp_lvr_usd?: number; net_usd?: number };

/** Appended to every verdict reason (and stated in the README): what the verdict is and is not. */
export const VERDICT_SCOPE =
  "The verdict compares the fee rate vs the arbitrage-leak rate for this position over the horizon. " +
  "It is not a price-direction call. 1h horizon is for the demo; the default is 24h.";

export const PUSH_BPS = 0.5;
export const PUSH_MIN_USD = 0.01;

export const sqrtPriceAtTick = (tick: number): number => Math.pow(1.0001, tick / 2);

/** USD value of one unit of raw L for range [tickLower, tickUpper] at the current tick. */
export function usdPerLiquidity(stats: PoolStats, tickLower: number, tickUpper: number): number {
  const sa = sqrtPriceAtTick(tickLower);
  const sb = sqrtPriceAtTick(tickUpper);
  const sp = sqrtPriceAtTick(stats.current_tick);
  // x = L(1/√p − 1/√b) token0, y = L(√p − √a) token1; value in token1 = x·p + y
  const token1RawPerL = 2 * sp - sa - (sp * sp) / sb;
  return token1RawPerL / 10 ** stats.token1_decimals;
}

const usd = (n: number) => `$${n.toFixed(2)}`;

export function computeVerdict(stats: PoolStats, req: VerdictRequest): VerdictResult {
  const valuePerL = usdPerLiquidity(stats, req.tickLower, req.tickUpper);
  if (!(valuePerL > 0)) return { kind: "REFUSE", reason: "out_of_range: current price not inside the range" };

  const L = req.size_usd / valuePerL;
  const Lact = Number(stats.active_liquidity);
  const f = stats.fee_pips / 1e6;
  const V = Number(stats.volume_usd_daily_in_typical_range);
  const sigma = Number(stats.sigma_daily);
  const lvrRatio = Number(stats.lvr_ratio);
  const sp = sqrtPriceAtTick(stats.current_tick);
  const hf = req.horizon_h / 24;

  const share = L / (Lact + L);
  // LVR per unit L per day in USD: σ²·√P/4 · lvr_ratio (token1 raw → USD)
  const lvrPerLDay = (sigma * sigma * sp * lvrRatio) / 4 / 10 ** stats.token1_decimals;

  const exp_fees = V * f * share * hf;
  const exp_lvr = lvrPerLDay * L * hf;
  const net = exp_fees - exp_lvr;
  const T = Math.max((PUSH_BPS / 1e4) * req.size_usd, PUSH_MIN_USD);

  if (Math.abs(net) <= T) {
    return {
      kind: "REFUSE",
      reason: `too_close: net ${usd(net)} within ±${usd(T)} push threshold`,
      exp_fees_usd: exp_fees,
      exp_lvr_usd: exp_lvr,
      net_usd: net,
    };
  }

  // Daily in-range volume at which fees = LVR for this position.
  const breakeven_volume = f * share > 0 ? (lvrPerLDay * L) / (f * share) : Infinity;
  // Largest L with V·f/(L_active+L) ≥ lvrPerLDay  →  L_max = V·f/lvrPerLDay − L_active
  const Lmax = lvrPerLDay > 0 ? (V * f) / lvrPerLDay - Lact : Infinity;
  const max_size = Lmax > 0 ? Lmax * valuePerL : 0;

  const verdict = net > T ? "GO" : "AVOID";
  const sizeNote =
    max_size === 0 ? "pool leaks at any size" : Number.isFinite(max_size) ? `profitable up to ${usd(max_size)}` : "no LVR";
  return {
    kind: "VERDICT",
    verdict,
    exp_fees_usd: exp_fees,
    exp_lvr_usd: exp_lvr,
    net_usd: net,
    push_threshold_usd: T,
    breakeven_volume_usd: breakeven_volume,
    max_profitable_size_usd: max_size,
    position_liquidity: L,
    fee_share: share,
    samples: stats.samples,
    reason: `fees ${usd(exp_fees)} vs LVR ${usd(exp_lvr)} over ${req.horizon_h}h; ${sizeNote}. ${VERDICT_SCOPE}`,
  };
}

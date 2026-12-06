// Request checks that run BEFORE the x402 paywall. Every refusal carries a reason that
// starts with a stable code ("bad_param:", "stale_stats:", ...).
// Pure functions (time is passed in), plus a small in-memory per-IP rate limiter.
import { HORIZONS, SIZE_CAP_USD, STATS_MAX_AGE_MIN } from "../config.js";
import { type PoolStats, type VerdictRequest } from "./verdict.js";

export type Check<T> = { ok: true; value: T } | { ok: false; reason: string };

const MIN_TICK = -887272;
const MAX_TICK = 887272;
const POOL_ID_RE = /^0x[0-9a-f]{64}$/;
const INT_RE = /^-?\d+$/;
const DEC_RE = /^\d+(\.\d+)?$/;

const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

/** Parse + validate query params. Size string is kept as given for the record. */
export function parseVerdictQuery(
  q: Record<string, unknown>,
  allowlist: readonly string[],
): Check<VerdictRequest & { size_usd_str: string }> {
  const str = (k: string) => (typeof q[k] === "string" ? (q[k] as string).trim() : undefined);
  const pool = str("pool")?.toLowerCase();
  const tl = str("tickLower");
  const tu = str("tickUpper");
  const size = str("size_usd");
  const h = str("horizon_h") ?? "24";

  if (!pool || !POOL_ID_RE.test(pool)) return fail("bad_param: pool must be a 0x-prefixed 32-byte v4 PoolId");
  if (!allowlist.includes(pool)) return fail("pool_not_allowed: pool is not on the allowlist");
  if (!tl || !INT_RE.test(tl) || !tu || !INT_RE.test(tu)) return fail("bad_param: tickLower and tickUpper must be integers");
  const tickLower = Number(tl);
  const tickUpper = Number(tu);
  if (tickLower < MIN_TICK || tickUpper > MAX_TICK) return fail(`bad_param: ticks must be within [${MIN_TICK}, ${MAX_TICK}]`);
  if (tickLower >= tickUpper) return fail("bad_param: tickLower must be < tickUpper");
  if (!size || !DEC_RE.test(size) || !(Number(size) > 0)) return fail("bad_param: size_usd must be a positive number");
  const size_usd = Number(size);
  if (size_usd > SIZE_CAP_USD) return fail(`size_cap: size_usd ${size} exceeds cap ${SIZE_CAP_USD}`);
  if (!INT_RE.test(h) || !(HORIZONS as readonly number[]).includes(Number(h))) {
    return fail(`bad_param: horizon_h must be one of ${HORIZONS.join(", ")}`);
  }
  return { ok: true, value: { pool, tickLower, tickUpper, size_usd, size_usd_str: size, horizon_h: Number(h) } };
}

/** Checks that need the pool stats: freshness, range contains the price, tick alignment, unit sanity. */
export function checkAgainstStats(stats: PoolStats, req: VerdictRequest, nowMs: number): string | null {
  const updated = Date.parse(stats.stats_updated_at);
  if (!Number.isFinite(updated)) return "stats_invalid: stats_updated_at is not a date";
  const ageMin = (nowMs - updated) / 60_000;
  if (ageMin > STATS_MAX_AGE_MIN) return `stale_stats: updated ${Math.round(ageMin)} min ago (max ${STATS_MAX_AGE_MIN})`;
  if (ageMin < -5) return "stats_invalid: stats_updated_at is in the future";

  if (req.tickLower % stats.tick_spacing !== 0 || req.tickUpper % stats.tick_spacing !== 0) {
    return `bad_param: ticks must be multiples of tick_spacing ${stats.tick_spacing}`;
  }
  // Uniswap convention: in range iff tickLower <= tick < tickUpper
  if (!(req.tickLower <= stats.current_tick && stats.current_tick < req.tickUpper)) {
    return `out_of_range: current tick ${stats.current_tick} not in [${req.tickLower}, ${req.tickUpper})`;
  }
  // Units guard: the human price must match the tick (catches decimals bugs in the stats file).
  const priceFromTick = Math.pow(1.0001, stats.current_tick) * 10 ** (stats.token0_decimals - stats.token1_decimals);
  const drift = Math.abs(priceFromTick / Number(stats.price) - 1);
  if (!(drift < 0.01)) return `stats_invalid: price ${stats.price} disagrees with tick (${priceFromTick.toFixed(2)})`;
  return null;
}

/** Treasury rule: balance must cover every possible refund of OPEN quotes plus a buffer. */
export function checkReserve(balanceTinybar: bigint, openLiabilityTinybar: bigint, bufferTinybar: bigint): string | null {
  const need = openLiabilityTinybar + bufferTinybar;
  return balanceTinybar < need ? `reserve: balance ${balanceTinybar} < open refunds ${openLiabilityTinybar} + buffer ${bufferTinybar} tinybar` : null;
}

/** Fixed-window per-key rate limiter. */
export class RateLimiter {
  private hits = new Map<string, { windowStart: number; count: number }>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Returns true if the request is allowed. */
  hit(key: string, nowMs: number): boolean {
    const h = this.hits.get(key);
    if (!h || nowMs - h.windowStart >= this.windowMs) {
      this.hits.set(key, { windowStart: nowMs, count: 1 });
      if (this.hits.size > 10_000) this.prune(nowMs);
      return true;
    }
    h.count += 1;
    return h.count <= this.limit;
  }

  private prune(nowMs: number) {
    for (const [k, h] of this.hits) if (nowMs - h.windowStart >= this.windowMs) this.hits.delete(k);
  }
}

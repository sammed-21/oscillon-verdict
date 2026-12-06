// Unit tests: npm test
// Pool stats come from fixtures.ts: SYNTHETIC, for testing the math only.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { FIXTURE_ALIGNED_TICK, FIXTURE_POOL, FIXTURE_TICK, syntheticStats } from "./fixtures.js";
import { checkAgainstStats, checkReserve, parseVerdictQuery, RateLimiter } from "./validate.js";
import { computeVerdict, usdPerLiquidity, VERDICT_SCOPE, type PoolStats, type VerdictRequest } from "./verdict.js";

const POOL = FIXTURE_POOL;
const NOW = Date.parse("2026-12-06T12:00:00Z");
const TICK = FIXTURE_TICK;
const ALIGNED = FIXTURE_ALIGNED_TICK;
const fixture = (over: Partial<PoolStats> = {}): PoolStats => syntheticStats(NOW, over);

const req = (over: Partial<VerdictRequest> = {}): VerdictRequest => ({
  pool: POOL,
  tickLower: ALIGNED - 500,
  tickUpper: ALIGNED + 500,
  size_usd: 10_000,
  horizon_h: 24,
  ...over,
});

describe("computeVerdict", () => {
  it("obvious GO: heavy in-range volume", () => {
    const v = computeVerdict(fixture(), req());
    assert.equal(v.kind, "VERDICT");
    if (v.kind !== "VERDICT") return;
    assert.equal(v.verdict, "GO");
    assert.ok(v.exp_fees_usd > 10 * v.exp_lvr_usd, `fees ${v.exp_fees_usd} vs lvr ${v.exp_lvr_usd}`);
    assert.ok(v.max_profitable_size_usd > 10_000);
  });

  it("obvious AVOID: thin volume, same volatility", () => {
    const v = computeVerdict(fixture({ volume_usd_daily_in_typical_range: "100000" }), req());
    assert.equal(v.kind, "VERDICT");
    if (v.kind !== "VERDICT") return;
    assert.equal(v.verdict, "AVOID");
    assert.ok(v.exp_lvr_usd > 5 * v.exp_fees_usd);
    assert.equal(v.max_profitable_size_usd, 0); // pool leaks at any size
    assert.match(v.reason, /leaks at any size/);
    assert.ok(v.reason.endsWith(VERDICT_SCOPE), "reason ends with the scope sentence");
  });

  it("too close to call → REFUSE (volume set to the breakeven)", () => {
    const go = computeVerdict(fixture(), req());
    assert.equal(go.kind, "VERDICT");
    if (go.kind !== "VERDICT") return;
    const v = computeVerdict(fixture({ volume_usd_daily_in_typical_range: go.breakeven_volume_usd.toFixed(6) }), req());
    assert.equal(v.kind, "REFUSE");
    assert.match(v.reason, /^too_close:/);
    assert.ok(Math.abs(v.net_usd ?? NaN) < 0.01);
  });

  it("breakeven_volume: fees equal LVR at that volume", () => {
    const go = computeVerdict(fixture(), req());
    if (go.kind !== "VERDICT") return assert.fail("expected verdict");
    const fees = go.breakeven_volume_usd * 0.0005 * go.fee_share;
    assert.ok(Math.abs(fees / go.exp_lvr_usd - 1) < 1e-9);
  });

  it("max_profitable_size: net ≈ 0 at exactly that size", () => {
    const go = computeVerdict(fixture(), req());
    if (go.kind !== "VERDICT") return assert.fail("expected verdict");
    const s = fixture();
    const r = req({ size_usd: go.max_profitable_size_usd });
    const L = r.size_usd / usdPerLiquidity(s, r.tickLower, r.tickUpper);
    const share = L / (Number(s.active_liquidity) + L);
    const fees = 50_000_000 * 0.0005 * share;
    const lvr = ((0.03 ** 2 * Math.pow(1.0001, TICK / 2) * 0.6) / 4 / 1e6) * L;
    assert.ok(Math.abs(fees - lvr) / lvr < 1e-9, `fees ${fees} lvr ${lvr}`);
  });

  it("units: full-range LVR equals σ²/8 × value × lvr_ratio (LEARN.md §2)", () => {
    const s = fixture({ volume_usd_daily_in_typical_range: "0.000001" });
    const v = computeVerdict(s, req({ tickLower: -887270, tickUpper: 887270, size_usd: 10_000 }));
    assert.ok(v.exp_lvr_usd !== undefined);
    const expected = (0.03 ** 2 / 8) * 10_000 * 0.6;
    assert.ok(Math.abs(v.exp_lvr_usd! / expected - 1) < 1e-3, `${v.exp_lvr_usd} vs ${expected}`);
  });

  it("horizon scales fees and LVR linearly", () => {
    const d = computeVerdict(fixture(), req({ horizon_h: 24 }));
    const h = computeVerdict(fixture(), req({ horizon_h: 1 }));
    if (d.kind !== "VERDICT" || h.kind !== "VERDICT") return assert.fail("expected verdicts");
    assert.ok(Math.abs((d.exp_fees_usd / h.exp_fees_usd) / 24 - 1) < 1e-12);
    assert.ok(Math.abs((d.exp_lvr_usd / h.exp_lvr_usd) / 24 - 1) < 1e-12);
  });
});

describe("validate", () => {
  const q = (over: Record<string, string> = {}) => ({
    pool: POOL,
    tickLower: String(ALIGNED - 500),
    tickUpper: String(ALIGNED + 500),
    size_usd: "10000",
    horizon_h: "1",
    ...over,
  });
  const reasonOf = (r: ReturnType<typeof parseVerdictQuery>) => (r.ok ? "ok" : r.reason);

  it("accepts a good query", () => assert.equal(reasonOf(parseVerdictQuery(q(), [POOL])), "ok"));
  it("rejects a pool not on the allowlist", () => assert.match(reasonOf(parseVerdictQuery(q(), ["0x" + "cd".repeat(32)])), /^pool_not_allowed/));
  it("rejects tickLower >= tickUpper", () => assert.match(reasonOf(parseVerdictQuery(q({ tickLower: "10", tickUpper: "10" }), [POOL])), /^bad_param/));
  it("rejects size over the cap", () => assert.match(reasonOf(parseVerdictQuery(q({ size_usd: "50001" }), [POOL])), /^size_cap/));
  it("rejects horizon not in {1,24}", () => assert.match(reasonOf(parseVerdictQuery(q({ horizon_h: "5" }), [POOL])), /^bad_param: horizon/));
  it("rejects non-numeric size", () => assert.match(reasonOf(parseVerdictQuery(q({ size_usd: "1e4" }), [POOL])), /^bad_param/));

  it("stale stats (> 120 min)", () => {
    const s = fixture({ stats_updated_at: new Date(NOW - 121 * 60_000).toISOString() });
    assert.match(checkAgainstStats(s, req(), NOW) ?? "", /^stale_stats/);
  });
  it("current tick outside the range", () => {
    assert.match(checkAgainstStats(fixture(), req({ tickLower: ALIGNED + 100, tickUpper: ALIGNED + 500 }), NOW) ?? "", /^out_of_range/);
  });
  it("ticks not aligned to tick_spacing", () => {
    assert.match(checkAgainstStats(fixture(), req({ tickLower: ALIGNED - 505 }), NOW) ?? "", /tick_spacing/);
  });
  it("price inconsistent with tick (decimals bug guard)", () => {
    assert.match(checkAgainstStats(fixture({ price: "3.00" }), req(), NOW) ?? "", /^stats_invalid/);
  });
  it("fresh, in-range stats pass", () => assert.equal(checkAgainstStats(fixture(), req(), NOW), null));

  it("reserve rule", () => {
    assert.equal(checkReserve(300n, 100n, 200n), null);
    assert.match(checkReserve(299n, 100n, 200n) ?? "", /^reserve/);
  });

  it("rate limiter: N per window per key", () => {
    const rl = new RateLimiter(2, 1000);
    assert.deepEqual([rl.hit("a", 0), rl.hit("a", 1), rl.hit("a", 2), rl.hit("b", 2), rl.hit("a", 1000)], [true, true, false, true, true]);
  });
});


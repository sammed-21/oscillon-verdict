"""
Writes engine/pools/<poolId>.json from real data (schema: engine/pools/POOL.md).

    python engine/make_pool_stats.py [--pool 0x…] [--days 7] [--dry-run]

Default: every pool in POOL_IDS. Run by hand; the server refuses stats older than 2h,
so refresh right before a demo.

Fields and how they are measured (window = last `days` days, ending 2 min ago):
  current_tick, price, active_liquidity, fee_pips
        StateView slot0 / liquidity at the window end. fee_pips = lpFee (the protocol fee is
        excluded, as in replay.py); protocol_fee_packed is recorded too.
  sigma_daily
        Binance ETHUSDT 1s closes sampled every minute → 1-minute log returns → realized
        variance per hour → EWMA over the hours (half-life 24h, oldest first) → × 24 → sqrt.
  volume_usd_daily_in_typical_range
        CALIBRATED, like lvr_ratio. The verdict prices fees as V·f·L/(L_now+L) per day in range.
        V is the value for which that formula reproduces the fees the replay measured for one
        ±5% $10k position per day (opened at the day's opening price), with today's L_now:
            V = Σ_days replay_fees ÷ Σ_days [ f·L/(L_now+L) × fraction of the day in range ]
        Raw volume over-predicts fees: liquidity at swap time differs from L_now, a position's
        share saturates when liquidity is thin, and big moves carry volume out of a range.
        The plain average of gross swap input (USDC at face value, ETH at the Binance price of
        that second) is recorded as volume_usd_daily_raw.
  lvr_ratio
        Σ realized replay LVR ÷ Σ formula LVR, over one ±5% $10k position per day centred on
        that day's opening price. Formula per day = σ_day²·L·√P/4 × fraction of the day in range
        (σ_day from that day's 1-minute returns).
  samples
        Number of swaps in the window.
  calibration.holdout (diagnostic)
        The same daily replays for position shapes NOT used in the fit (±2% $2k, ±10% $50k):
        replay ÷ model for fees and for LVR, and net replay vs net model. Near 1 = it generalizes.

Never invents values: any missing input (no swaps, no reference prices) aborts that pool.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from dotenv import load_dotenv  # noqa: E402

from check_units import range_ticks, time_in_range  # noqa: E402
from fetch_swaps import KNOWN_POOLS, block_for_timestamp, fetch_swaps, log, pool_state_at  # noqa: E402
from reference import REF_SRC, ref_prices_at  # noqa: E402
from replay import replay  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
POOLS_DIR = Path(__file__).resolve().parent / "pools"
Q96 = 2**96
DAY = 86400
EWMA_HALF_LIFE_H = 24
RATIO_WIDTH = 0.05
RATIO_SIZE_USD = "10000"
HOLDOUTS = [(0.02, "2000"), (0.10, "50000")]  # checked, never fitted


def dec_str(x: Decimal | float, places: int) -> str:
    """Plain decimal string (no exponent), as POOL.md requires."""
    q = Decimal(str(x)).quantize(Decimal(1).scaleb(-places))
    return format(q, "f")


def minute_returns(start_ts: int, end_ts: int) -> list[tuple[int, float]]:
    """(ts of the later close, log return) for consecutive 1-minute Binance closes."""
    ts = list(range(start_ts, end_ts + 1, 60))
    px = ref_prices_at(ts)
    out = []
    for (t0, p0), (t1, p1) in zip(zip(ts, px), zip(ts[1:], px[1:])):
        if p0 is not None and p1 is not None:
            out.append((t1, math.log(float(p1) / float(p0))))
    missing = sum(p is None for p in px)
    if missing > len(px) * 0.01:
        raise SystemExit(f"{missing}/{len(px)} minute closes missing from {REF_SRC}; refusing to estimate σ")
    return out


def sigma_ewma(rets: list[tuple[int, float]], start_ts: int, end_ts: int) -> float:
    hours = (end_ts - start_ts) // 3600
    rv = [0.0] * hours
    for t, r in rets:
        h = min(hours - 1, (t - start_ts - 1) // 3600)
        rv[h] += r * r
    lam = 0.5 ** (1 / EWMA_HALF_LIFE_H)
    ewma = rv[0]
    for v in rv[1:]:
        ewma = lam * ewma + (1 - lam) * v
    return math.sqrt(ewma * 24)


def input_usd(sw: dict[str, Any], p_ref: Decimal, dec0: int, dec1: int) -> Decimal:
    """Gross input of a swap in USD: the token with the negative (swapper-pays) amount."""
    a0, a1 = int(sw["amount0"]), int(sw["amount1"])
    if a1 < 0:
        return Decimal(-a1) / Decimal(10) ** dec1
    if a0 < 0:
        return Decimal(-a0) / Decimal(10) ** dec0 * p_ref
    return Decimal(0)


def make_stats(pool_id: str, days: int) -> dict[str, Any]:
    key = KNOWN_POOLS.get(pool_id)
    if key is None:
        raise SystemExit(f"unknown pool {pool_id}; known: {', '.join(KNOWN_POOLS)}")
    end_ts = int(time.time()) - 120
    start_ts = end_ts - days * DAY

    b0, b1 = block_for_timestamp(start_ts), block_for_timestamp(end_ts)
    start = pool_state_at(pool_id, b0)
    now = pool_state_at(pool_id, b1)
    swaps = fetch_swaps(pool_id, b0 + 1, b1, chunk=50_000)
    if not swaps:
        raise SystemExit(f"{pool_id}: no swaps in the last {days}d; refusing to write stats")
    log(f"[stats] {len(swaps)} swaps over {days}d; reference prices from {REF_SRC}")
    refs = ref_prices_at([sw["ts"] for sw in swaps])
    if any(r is None for r in refs):
        raise SystemExit(f"{sum(r is None for r in refs)} swaps without a reference price; refusing")

    # sigma_daily (EWMA) and per-day σ for the ratio
    rets = minute_returns(start_ts, end_ts)
    sigma = sigma_ewma(rets, start_ts, end_ts)

    # volume: raw average (recorded only) and the per-swap USD input used below
    l_now = float(int(now["liquidity"]))
    if l_now <= 0:
        raise SystemExit(f"{pool_id}: zero active liquidity now; refusing to write stats")
    inputs = [input_usd(sw, r, key.decimals0, key.decimals1) for sw, r in zip(swaps, refs)]
    vol_raw_daily = sum(inputs, Decimal(0)) / days
    f_lp = int(now["lpFee"]) / 1e6

    day_idx = [[i for i, sw in enumerate(swaps) if start_ts + d * DAY < sw["ts"] <= start_ts + (d + 1) * DAY]
               for d in range(days)]
    day_sigma = []
    for d in range(days):
        r_d = [r for t, r in rets if start_ts + d * DAY < t <= start_ts + (d + 1) * DAY]
        day_sigma.append(math.sqrt(sum(r * r for r in r_d) * 1440 / len(r_d)))

    def daily_replays(width: float, size_usd: str) -> list[dict[str, float]]:
        """One ±width position worth size_usd per day, opened at that day's opening price.
        fee_unit = the verdict's fee formula per $1 of daily volume: f·L/(L_now+L) × time in range.
        formula = σ_day²·L·√P/4 × time in range (the verdict's LVR formula before lvr_ratio)."""
        out = []
        for d in range(days):
            d0, d1 = start_ts + d * DAY, start_ts + (d + 1) * DAY
            first = day_idx[d][0] if day_idx[d] else len(swaps)
            opener = swaps[first - 1] if first > 0 else start
            t_lo, t_hi = range_ticks(int(opener["tick"]), width, key.tick_spacing)
            day_swaps = [swaps[i] for i in day_idx[d]]
            res = replay({
                "quote": {"tickLower": t_lo, "tickUpper": t_hi, "size_usd": size_usd},
                "start_state": {"sqrtPriceX96": opener["sqrtPriceX96"]},
                "swaps": day_swaps,
                "ref_prices": [str(refs[i]) for i in day_idx[d]],
                "params": {"token0_decimals": key.decimals0, "token1_decimals": key.decimals1,
                           "protocol_fee": start["protocolFee"]},
            })
            L = float(Decimal(res["position_liquidity"]))
            s0 = int(opener["sqrtPriceX96"]) / Q96
            frac = time_in_range(opener, day_swaps, d0, d1, 1.0001 ** (t_lo / 2), 1.0001 ** (t_hi / 2))
            out.append({
                "swaps": len(day_swaps), "raw_vol": float(sum((inputs[i] for i in day_idx[d]), Decimal(0))),
                "sigma": day_sigma[d], "frac": frac,
                "fees": float(res["fees_usd"]), "lvr": float(res["lvr_usd"]),
                "fee_unit": f_lp * L / (l_now + L) * frac,
                "formula": day_sigma[d] ** 2 * L * s0 / 4 / 10**key.decimals1 * frac,
            })
        return out

    # Calibrate both sides of the verdict on the typical position (±5%, $10k), one per day.
    cal = daily_replays(RATIO_WIDTH, RATIO_SIZE_USD)
    fee_unit_sum = sum(x["fee_unit"] for x in cal)
    formula_sum = sum(x["formula"] for x in cal)
    if fee_unit_sum <= 0 or formula_sum <= 0:
        raise SystemExit("position never in range over the window; cannot calibrate")
    vol_daily = sum(x["fees"] for x in cal) / fee_unit_sum
    lvr_ratio = sum(x["lvr"] for x in cal) / formula_sum

    log(f"\n[stats] {pool_id} ({key.pair} {key.fee / 1e4:g}%) daily ±{RATIO_WIDTH * 100:g}% ${RATIO_SIZE_USD} replays:")
    log("  day  swaps   raw vol$   σ_day  in-range  fees$ replay/model     LVR$ replay/model")
    for d, x in enumerate(cal):
        log(f"  {d:>3} {x['swaps']:>6} {x['raw_vol']:>10,.0f}  {x['sigma']:.4f}    {x['frac'] * 100:5.1f}%  "
            f"{x['fees']:8.2f} / {float(vol_daily) * x['fee_unit']:8.2f}   "
            f"{x['lvr']:8.2f} / {x['formula'] * lvr_ratio:8.2f}")
    log(f"  volume/day raw ${float(vol_raw_daily):,.0f}; in typical range (calibrated) ${vol_daily:,.0f}; "
        f"lvr_ratio {lvr_ratio:.3f}")

    # Holdout: position shapes NOT used for calibration. replay ÷ model, both sides, summed over the days.
    holdout = {}
    for width, size in HOLDOUTS:
        h = daily_replays(width, size)
        fee_model = sum(x["fee_unit"] for x in h) * vol_daily
        lvr_model = sum(x["formula"] for x in h) * lvr_ratio
        net_replay = sum(x["fees"] - x["lvr"] for x in h)
        label = f"pm{width * 100:g}pct_{size}usd"
        holdout[label] = {
            "fees_replay_over_model": dec_str(sum(x["fees"] for x in h) / fee_model, 3) if fee_model else None,
            "lvr_replay_over_model": dec_str(sum(x["lvr"] for x in h) / lvr_model, 3) if lvr_model else None,
            "net_replay_usd": dec_str(net_replay, 2),
            "net_model_usd": dec_str(fee_model - lvr_model, 2),
        }
        log(f"  holdout ±{width * 100:g}% ${size}: fees replay/model {holdout[label]['fees_replay_over_model']}, "
            f"LVR replay/model {holdout[label]['lvr_replay_over_model']}, "
            f"net replay ${net_replay:,.2f} vs model ${fee_model - lvr_model:,.2f}")

    price = Decimal(int(now["sqrtPriceX96"])) ** 2 / Decimal(Q96) ** 2 * Decimal(10) ** (key.decimals0 - key.decimals1)
    return {
        "pool_id": pool_id,
        "chain": "base",
        "pair": key.pair,
        "fee_pips": int(now["lpFee"]),
        "protocol_fee_packed": int(now["protocolFee"]),
        "tick_spacing": key.tick_spacing,
        "current_tick": int(now["tick"]),
        "price": dec_str(price, 2),
        "token0_decimals": key.decimals0,
        "token1_decimals": key.decimals1,
        "active_liquidity": str(int(now["liquidity"])),
        "sigma_daily": dec_str(sigma, 6),
        "volume_usd_daily_in_typical_range": dec_str(vol_daily, 2),
        "volume_usd_daily_raw": dec_str(vol_raw_daily, 2),
        "lvr_ratio": dec_str(lvr_ratio, 4),
        "samples": len(swaps),
        "window_days": days,
        "window": {"start_ts": start_ts, "end_ts": end_ts, "start_block": b0, "end_block": b1},
        "calibration": {"width": RATIO_WIDTH, "size_usd": RATIO_SIZE_USD, "holdout": holdout},
        "ref_src": REF_SRC,
        "stats_updated_at": datetime.fromtimestamp(end_ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


def main(argv: list[str] | None = None) -> int:
    load_dotenv(ROOT / ".env")
    ap = argparse.ArgumentParser()
    ap.add_argument("--pool", help="one PoolId (default: every pool in POOL_IDS)")
    ap.add_argument("--days", type=int, default=7)
    ap.add_argument("--dry-run", action="store_true", help="print, don't write")
    args = ap.parse_args(argv)

    pools = [args.pool.lower()] if args.pool else [
        p.strip().lower() for p in os.environ.get("POOL_IDS", "").split(",") if p.strip()]
    if not pools:
        raise SystemExit("no pools: pass --pool or set POOL_IDS in .env")

    for pool_id in pools:
        stats = make_stats(pool_id, args.days)
        text = json.dumps(stats, indent=2) + "\n"
        print(text)
        if not args.dry_run:
            POOLS_DIR.mkdir(parents=True, exist_ok=True)
            path = POOLS_DIR / f"{pool_id}.json"
            tmp = path.with_suffix(".tmp")
            tmp.write_text(text)
            tmp.replace(path)
            log(f"[stats] wrote {path.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

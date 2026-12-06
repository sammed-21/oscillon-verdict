"""
Units sanity check (engine/ENGINE.md, LEARN.md §4): realized replay LVR vs the formula σ²·L·√P/4.

    python engine/check_units.py [--pool 0x…] [--hours 24] [--width 0.05] [--size 10000]

For one pool over the last `hours`:
  1. Pool state at the window start (StateView), swaps in the window (PoolManager logs).
  2. A ±width position worth `size` USD centred on the start price (ticks aligned outward).
  3. replay() with Binance ETHUSDT 1s reference prices → realized LVR (and fees).
  4. σ_daily from Binance closes over the same window (realized variance of 1-minute log
     returns, scaled to 24h; 5-minute shown too as a noise check).
  5. Formula per day = σ²·L·√P/4 (L raw, √P raw token1/token0, token1 raw → USD), scaled to
     the window length and to the fraction of time the price sat inside the range
     (the formula assumes the position is in range the whole time).

Prints realized ÷ formula. Exit 2 if it is outside 0.2–1.5× (a likely units bug).
Read-only: no Hedera, no files written except the Binance cache.
"""

from __future__ import annotations

import argparse
import math
import sys
import time
from decimal import Decimal
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from dotenv import load_dotenv  # noqa: E402

from fetch_swaps import (  # noqa: E402
    KNOWN_POOLS,
    block_for_timestamp,
    block_ts,
    fetch_swaps,
    human_price,
    log,
    pool_state_at,
)
from reference import REF_SRC, ref_prices_at  # noqa: E402
from replay import replay  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_POOL = "0x96d4b53a38337a5733179751781178a2613306063c511b78cd02684739288c0a"  # ETH/USDC 0.05%
RATIO_OK = (0.2, 1.5)
Q96 = 2**96


def range_ticks(tick0: int, width: float, spacing: int) -> tuple[int, int]:
    """Ticks for price × (1 ± width) around tick0, aligned outward to the tick spacing."""
    lo = tick0 + math.log(1 - width) / math.log(1.0001)
    hi = tick0 + math.log(1 + width) / math.log(1.0001)
    return math.floor(lo / spacing) * spacing, math.ceil(hi / spacing) * spacing


def window_state(pool_id: str, start_ts: int, end_ts: int) -> tuple[dict[str, Any], list[dict[str, Any]], int, int]:
    """(state at the last block ≤ start_ts, swaps in (that block, last block ≤ end_ts]), blocks."""
    b0 = block_for_timestamp(start_ts)
    b1 = block_for_timestamp(end_ts)
    state = pool_state_at(pool_id, b0)
    swaps = fetch_swaps(pool_id, b0 + 1, b1)
    return state, swaps, b0, b1


def sigma_daily(start_ts: int, end_ts: int, step_s: int) -> tuple[float, int]:
    """sqrt(Σ r² × 86400 / window) from Binance closes sampled every step_s seconds."""
    ts = list(range(start_ts, end_ts + 1, step_s))
    px = [p for p in ref_prices_at(ts) if p is not None]
    rets = [math.log(float(b) / float(a)) for a, b in zip(px, px[1:])]
    if len(rets) < 10:
        raise SystemExit(f"too few reference prices for σ ({len(rets)} returns)")
    var = sum(r * r for r in rets) * 86400 / (step_s * len(rets))
    return math.sqrt(var), len(rets)


def time_in_range(state: dict[str, Any], swaps: list[dict[str, Any]], start_ts: int, end_ts: int,
                  sa: float, sb: float) -> float:
    """Fraction of [start_ts, end_ts] the pool price sat inside [sa, sb] (sqrt raw prices)."""
    inside = 0
    s, t = int(state["sqrtPriceX96"]) / Q96, start_ts
    for sw in swaps:
        if sa <= s <= sb:
            inside += sw["ts"] - t
        s, t = int(sw["sqrtPriceX96"]) / Q96, sw["ts"]
    if sa <= s <= sb:
        inside += end_ts - t
    return inside / (end_ts - start_ts)


def main(argv: list[str] | None = None) -> int:
    load_dotenv(ROOT / ".env")
    ap = argparse.ArgumentParser()
    ap.add_argument("--pool", default=DEFAULT_POOL)
    ap.add_argument("--hours", type=float, default=24.0)
    ap.add_argument("--width", type=float, default=0.05, help="range half-width, 0.05 = ±5%%")
    ap.add_argument("--size", default="10000", help="position size in USD")
    args = ap.parse_args(argv)

    pool_id = args.pool.lower()
    key = KNOWN_POOLS.get(pool_id)
    if key is None:
        raise SystemExit(f"unknown pool {pool_id}; known: {', '.join(KNOWN_POOLS)}")

    end_ts = int(time.time()) - 120  # Binance 1s candles for the last seconds may not be final yet
    start_ts = end_ts - int(args.hours * 3600)
    state, swaps, b0, b1 = window_state(pool_id, start_ts, end_ts)
    t_lo, t_hi = range_ticks(int(state["tick"]), args.width, key.tick_spacing)

    log(f"[check] {len(swaps)} swaps; fetching {REF_SRC} for each")
    refs = ref_prices_at([sw["ts"] for sw in swaps])
    missing = sum(r is None for r in refs)

    bundle = {
        "quote": {"tickLower": t_lo, "tickUpper": t_hi, "size_usd": args.size},
        "start_state": {"sqrtPriceX96": state["sqrtPriceX96"]},
        "swaps": swaps,
        "ref_prices": [str(r) if r is not None else None for r in refs],
        "params": {"token0_decimals": key.decimals0, "token1_decimals": key.decimals1,
                   "protocol_fee": state["protocolFee"]},
    }
    res = replay(bundle)

    sig1, n1 = sigma_daily(start_ts, end_ts, 60)
    sig5, _ = sigma_daily(start_ts, end_ts, 300)
    L = float(Decimal(res["position_liquidity"]))
    s0 = int(state["sqrtPriceX96"]) / Q96
    sa, sb = 1.0001 ** (t_lo / 2), 1.0001 ** (t_hi / 2)
    in_range = time_in_range(state, swaps, start_ts, end_ts, sa, sb)
    days = (end_ts - start_ts) / 86400
    per_day = sig1 * sig1 * L * s0 / 4 / 10**key.decimals1
    formula_full = per_day * days
    formula = formula_full * in_range
    realized = float(res["lvr_usd"])
    ratio = realized / formula if formula > 0 else float("nan")
    ratio_5m = ratio * (sig1 / sig5) ** 2
    scale = 10 ** (key.decimals0 - key.decimals1)
    price_lo, price_hi = 1.0001**t_lo * scale, 1.0001**t_hi * scale

    p0 = human_price(int(state["sqrtPriceX96"]), key.decimals0, key.decimals1)
    p1 = human_price(int(swaps[-1]["sqrtPriceX96"]), key.decimals0, key.decimals1) if swaps else p0
    fee_pct = key.fee / 1e4
    print(f"pool        {pool_id} ({key.pair} {fee_pct:g}%)")
    print(f"window      {start_ts}..{end_ts} ({args.hours:g}h), blocks {b0}..{b1}")
    print(f"price       start ${p0:,.2f}  end ${p1:,.2f}  ({(p1 / p0 - 1) * 100:+.2f}%)")
    print(f"position    ${args.size} ±{args.width * 100:g}%  ticks [{t_lo}, {t_hi}]  "
          f"(${price_lo:,.2f}–${price_hi:,.2f})  L={res['position_liquidity']}")
    print(f"swaps       {res['swaps']} total, {res['in_range_swaps']} moved price inside the range, "
          f"{missing} without a reference price")
    print(f"in range    {in_range * 100:.1f}% of the window")
    print(f"sigma_daily {sig1:.4f} (1m returns, n={n1})   {sig5:.4f} (5m returns)")
    print(f"protocolFee packed {state['protocolFee']}  lpFee {state['lpFee']}")
    print()
    print(f"realized    fees ${res['fees_usd']}   LVR ${res['lvr_usd']}   net ${res['net_usd']}")
    print(f"formula     σ²·L·√P/4 = ${per_day:.4f}/day → ${formula_full:.4f} over window, "
          f"× {in_range:.3f} in range = ${formula:.4f}")
    print(f"RATIO       realized / formula = {ratio:.3f}   (with σ from 5m returns: {ratio_5m:.3f})")

    ok = RATIO_OK[0] <= ratio <= RATIO_OK[1]
    print(f"{'OK' if ok else 'STOP'}: ratio {'inside' if ok else 'OUTSIDE'} {RATIO_OK[0]}–{RATIO_OK[1]}×")
    return 0 if ok else 2


if __name__ == "__main__":
    sys.exit(main())

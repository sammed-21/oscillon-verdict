"""
Pure replay: fees earned vs LVR for one hypothetical Uniswap v4 position over a list of swaps.

    python engine/replay.py --bundle bundles/<quote_id>.json [--check]

PURE: no network, no clock, no randomness. All math in Decimal under a fixed local context,
so the same bundle gives byte-identical output on any machine.

Math reused from research-backtest/src/lp_inventory_replay.py (ported from float to Decimal):
  - sqrt price at a tick: 1.0001^(tick/2)
  - position amounts at a sqrt price s clamped to [sa, sb]:
        x = L·(1/s − 1/sb)   (token0, raw)      y = L·(s − sa)   (token1, raw)
    so between clamped prices a → b:  Δx = L·(1/b − 1/a),  Δy = L·(b − a)   (LEARN.md §3)
  - v4 Swap event amounts are from the SWAPPER's perspective (positive = swapper receives),
    so the token entering the pool has a NEGATIVE event amount.

Per swap i (LEARN.md §3), prices in raw units (token1_raw per token0_raw):
  1. p_before = previous swap's sqrtPriceX96 (or the start state), p_after = this swap's.
  2. a = clamp(p_before), b = clamp(p_after) to the position range; if a == b → unaffected, skip.
  3. Δx, Δy as above (the swap path is assumed unchanged by our small position).
  4. fee_i = in-range input × fee × L/(L_active + L), where the in-range fraction of the
     input is measured along the path (Δ√P for token1 in, Δ(1/√P) for token0 in), fee is the
     LP part of the event fee (event fee − protocol fee for that direction), and L_active is the
     pool liquidity reported by the event. Token0 fees are valued at P_ref.
  5. lvr_i = −(Δx·P_ref + Δy)   (token1 units; positive = LP lost vs the reference price)
  6. fees = Σ fee_i, lvr = Σ lvr_i, net = fees − lvr; token1 is the USD stablecoin.

Bundle input fields used (written by engine/settle.py):
  quote:       tickLower, tickUpper, size_usd
  start_state: sqrtPriceX96
  swaps:       [{block, log_index, amount0, amount1, sqrtPriceX96, liquidity, fee}]  (ints as str/int)
  ref_prices:  [str USD per token0, one per swap]
  params:      token0_decimals, token1_decimals, protocol_fee (packed slot0 value at the start)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from decimal import ROUND_HALF_EVEN, Context, Decimal, localcontext
from pathlib import Path
from typing import Any

CTX = Context(prec=60, rounding=ROUND_HALF_EVEN)
Q96 = 2**96
USD_QUANT = Decimal("0.000001")
TICK_BASE = Decimal("1.0001")


def sqrt_ratio_at_tick(tick: int) -> Decimal:
    return TICK_BASE ** (Decimal(tick) / 2)


def _clamp(s: Decimal, lo: Decimal, hi: Decimal) -> Decimal:
    return lo if s < lo else hi if s > hi else s


def position_value_token1_raw(liq: Decimal, s: Decimal, sa: Decimal, sb: Decimal) -> Decimal:
    """Value of the position in token1 raw units at sqrt price s (pool price)."""
    c = _clamp(s, sa, sb)
    x = liq * (1 / c - 1 / sb)
    y = liq * (c - sa)
    return x * s * s + y


def liquidity_for_usd(size_usd: Decimal, s: Decimal, sa: Decimal, sb: Decimal, dec1: int) -> Decimal:
    """Raw L such that the position is worth size_usd at sqrt price s (token1 = USD stablecoin)."""
    per_l = position_value_token1_raw(Decimal(1), s, sa, sb)
    if per_l <= 0:
        raise ValueError("position has zero value per unit L")
    return size_usd * (Decimal(10) ** dec1) / per_l


def replay(bundle: dict[str, Any]) -> dict[str, Any]:
    """Pure: bundle → {fees_usd, lvr_usd, net_usd, in_range_swaps, swaps, position_liquidity}."""
    with localcontext(CTX):
        q = bundle["quote"]
        p = bundle["params"]
        swaps = bundle["swaps"]
        refs = bundle["ref_prices"]
        # v4 protocol fee (slot0.protocolFee, packed): low 12 bits = zeroForOne (token0 in),
        # high 12 bits = oneForZero (token1 in). The event `fee` is the total swapFee; the protocol
        # takes gross_in × protocolFee / 1e6 (v4-core Pool.swap), so the LP rate is fee − protocolFee.
        packed = int(p.get("protocol_fee", 0))
        pf_token0_in, pf_token1_in = packed & 0xFFF, packed >> 12
        if len(refs) != len(swaps):
            raise ValueError(f"ref_prices ({len(refs)}) must align with swaps ({len(swaps)})")
        order = [(int(s["block"]), int(s["log_index"])) for s in swaps]
        if order != sorted(order) or len(set(order)) != len(order):
            raise ValueError("swaps must be strictly ordered by (block, log_index)")

        dec0, dec1 = int(p["token0_decimals"]), int(p["token1_decimals"])
        to_raw_price = Decimal(10) ** (dec1 - dec0)  # human USD/token0 → token1_raw/token0_raw
        usd_per_t1_raw = Decimal(10) ** -dec1

        sa = sqrt_ratio_at_tick(int(q["tickLower"]))
        sb = sqrt_ratio_at_tick(int(q["tickUpper"]))
        s_prev = Decimal(int(bundle["start_state"]["sqrtPriceX96"])) / Q96
        L = liquidity_for_usd(Decimal(str(q["size_usd"])), s_prev, sa, sb, dec1)

        fees = Decimal(0)
        lvr = Decimal(0)
        in_range = 0
        for i, sw in enumerate(swaps):
            s_next = Decimal(int(sw["sqrtPriceX96"])) / Q96
            a, b = _clamp(s_prev, sa, sb), _clamp(s_next, sa, sb)
            if a != b:
                if refs[i] is None:
                    raise ValueError(f"missing reference price for swap {i}")
                p_ref = Decimal(str(refs[i])) * to_raw_price
                dx = L * (1 / b - 1 / a)
                dy = L * (b - a)
                lvr += -(dx * p_ref + dy)

                pf = pf_token1_in if s_next > s_prev else pf_token0_in
                if int(sw["fee"]) < pf:
                    raise ValueError(f"swap {i}: event fee {sw['fee']} < protocol fee {pf}")
                fee_rate = Decimal(int(sw["fee"]) - pf) / Decimal(1_000_000)
                l_active = Decimal(int(sw["liquidity"]))
                share = L / (l_active + L)
                if s_next > s_prev:  # price up: token1 enters the pool (negative event amount1)
                    gross_in = -Decimal(int(sw["amount1"]))
                    frac = (b - a) / (s_next - s_prev)
                    fee_t1 = gross_in * frac * fee_rate * share
                else:  # price down: token0 enters the pool, valued at the reference price
                    gross_in = -Decimal(int(sw["amount0"]))
                    frac = (1 / b - 1 / a) / (1 / s_next - 1 / s_prev)
                    fee_t1 = gross_in * frac * fee_rate * share * p_ref
                if gross_in < 0:
                    raise ValueError(f"swap {i}: input amount sign disagrees with price direction")
                fees += fee_t1
                in_range += 1
            s_prev = s_next

        fees_usd = (fees * usd_per_t1_raw).quantize(USD_QUANT)
        lvr_usd = (lvr * usd_per_t1_raw).quantize(USD_QUANT)
        return {
            "fees_usd": str(fees_usd),
            "lvr_usd": str(lvr_usd),
            "net_usd": str(fees_usd - lvr_usd),
            "in_range_swaps": in_range,
            "swaps": len(swaps),
            "position_liquidity": str(L.quantize(Decimal(1))),
        }


def canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def bundle_sha256(bundle: dict[str, Any]) -> str:
    """sha256 over the canonical JSON of the bundle's inputs (everything except `result`)."""
    inputs = {k: v for k, v in bundle.items() if k != "result"}
    return hashlib.sha256(canonical_json(inputs).encode("utf-8")).hexdigest()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Replay a settlement bundle (pure, deterministic).")
    ap.add_argument("--bundle", required=True, type=Path)
    ap.add_argument("--check", action="store_true", help="exit 1 unless the stored result is reproduced")
    args = ap.parse_args(argv)

    bundle = json.loads(args.bundle.read_text(encoding="utf-8"))
    result = replay(bundle)
    print(json.dumps({"bundle_sha256": bundle_sha256(bundle), "result": result}, indent=2, sort_keys=True))
    if args.check:
        stored = bundle.get("result") or {}
        mismatched = {k: (stored.get(k), v) for k, v in result.items() if stored.get(k) != v}
        if mismatched:
            print(f"MISMATCH vs stored result: {mismatched}", file=sys.stderr)
            return 1
        print("stored result reproduced exactly", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())

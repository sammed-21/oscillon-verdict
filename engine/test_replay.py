"""Tests for engine/replay.py.   Run: .venv/bin/python -m unittest discover -s engine -v
Bundles here are SYNTHETIC (ETH/USDC-shaped, decimals 18/6), built to be self-consistent."""

from __future__ import annotations

import copy
import json
import subprocess
import sys
import tempfile
import unittest
from decimal import Decimal, localcontext
from pathlib import Path

ENGINE = Path(__file__).resolve().parent
sys.path.insert(0, str(ENGINE))

from replay import CTX, Q96, bundle_sha256, replay, sqrt_ratio_at_tick  # noqa: E402

DEC0, DEC1 = 18, 6
FEE = 500  # pips
L_POOL = 10**17


def sqrt_x96(human_price: str) -> int:
    with localcontext(CTX):
        raw = Decimal(human_price) * Decimal(10) ** (DEC1 - DEC0)
        return int(raw.sqrt() * Q96)


def swap(i: int, before: str, after: str) -> dict:
    """A swap moving the pool from `before` to `after` (human USD/ETH), amounts consistent with L_POOL."""
    with localcontext(CTX):
        s0, s1 = Decimal(sqrt_x96(before)) / Q96, Decimal(sqrt_x96(after)) / Q96
        gross = 1 / (1 - Decimal(FEE) / Decimal(1_000_000))
        if s1 > s0:  # token1 in (negative, swapper perspective), token0 out (positive)
            a1 = -int(L_POOL * (s1 - s0) * gross)
            a0 = int(L_POOL * (1 / s0 - 1 / s1))
        else:
            a0 = -int(L_POOL * (1 / s1 - 1 / s0) * gross)
            a1 = int(L_POOL * (s0 - s1))
    return {"block": 100 + i, "log_index": 1, "ts": 1_796_000_000 + 2 * i, "amount0": str(a0), "amount1": str(a1),
            "sqrtPriceX96": str(sqrt_x96(after)), "liquidity": str(L_POOL), "tick": 0, "fee": FEE}


PATH = ["3000", "3010", "2995", "3020", "3005"]
TICK_3000 = -196257  # floor(log_1.0001(3000e-12))


def bundle(size_usd: str = "10000", tick_lower: int = TICK_3000 - 600, tick_upper: int = TICK_3000 + 600) -> dict:
    swaps = [swap(i, PATH[i], PATH[i + 1]) for i in range(len(PATH) - 1)]
    return {
        "quote": {"id": "q_test", "tickLower": tick_lower, "tickUpper": tick_upper, "size_usd": size_usd},
        "start_state": {"block": 99, "sqrtPriceX96": str(sqrt_x96(PATH[0]))},
        "swaps": swaps,
        "ref_prices": PATH[1:],  # reference = the post-swap price (arb closes the gap)
        "params": {"token0_decimals": DEC0, "token1_decimals": DEC1, "protocol_fee": 0},
        "settle_sha": "test",
    }


class ReplayTests(unittest.TestCase):
    def test_same_bundle_twice_identical(self):
        b = bundle()
        r1, r2 = replay(copy.deepcopy(b)), replay(copy.deepcopy(b))
        self.assertEqual(r1, r2)
        self.assertEqual(bundle_sha256(b), bundle_sha256(copy.deepcopy(b)))
        self.assertGreater(Decimal(r1["lvr_usd"]), 0)
        self.assertGreater(Decimal(r1["fees_usd"]), 0)

    def test_cli_twice_byte_identical(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "b.json"
            p.write_text(json.dumps(bundle()))
            run = lambda: subprocess.run([sys.executable, str(ENGINE / "replay.py"), "--bundle", str(p)],
                                         capture_output=True, text=True, check=True).stdout
            self.assertEqual(run(), run())

    def test_out_of_range_position_zero(self):
        r = replay(bundle(tick_lower=TICK_3000 + 5000, tick_upper=TICK_3000 + 6000))
        self.assertEqual((r["fees_usd"], r["lvr_usd"], r["in_range_swaps"]), ("0.000000", "0.000000", 0))

    def test_doubling_size_doubles_lvr(self):
        r1, r2 = replay(bundle("10000")), replay(bundle("20000"))
        self.assertLessEqual(abs(Decimal(r2["position_liquidity"]) - 2 * Decimal(r1["position_liquidity"])), 1)
        lvr_ratio = Decimal(r2["lvr_usd"]) / Decimal(r1["lvr_usd"])
        fee_ratio = Decimal(r2["fees_usd"]) / Decimal(r1["fees_usd"])
        self.assertAlmostEqual(float(lvr_ratio), 2.0, places=5)
        self.assertTrue(1.9 < fee_ratio <= 2, fee_ratio)  # share L/(La+L) is slightly sublinear

    def test_single_swap_matches_closed_form(self):
        # One up-move a→b with P_ref = b²: lvr = L·(b−a)²/a (token1 raw).
        b0 = bundle()
        b0["swaps"], b0["ref_prices"] = b0["swaps"][:1], b0["ref_prices"][:1]
        r = replay(b0)
        with localcontext(CTX):
            a = Decimal(int(b0["start_state"]["sqrtPriceX96"])) / Q96
            b = Decimal(int(b0["swaps"][0]["sqrtPriceX96"])) / Q96
            L = Decimal(r["position_liquidity"])
            p_ref = Decimal(b0["ref_prices"][0]) * Decimal(10) ** (DEC1 - DEC0)
            expected = -(L * (1 / b - 1 / a) * p_ref + L * (b - a)) / Decimal(10) ** DEC1
        self.assertAlmostEqual(float(Decimal(r["lvr_usd"])), float(expected), places=5)

    def test_partial_crossing_counts_in_range_fraction_only(self):
        # One up-swap 3000→3010 against a range whose upper edge (tick +20 ≈ $3006) cuts the move.
        # Fee per unit of fee share must equal the in-range fraction (b'−a)/(b−a) of the full-path fee.
        def one(tick_upper: int) -> tuple[Decimal, Decimal]:
            b0 = bundle(tick_upper=tick_upper)
            b0["swaps"], b0["ref_prices"] = b0["swaps"][:1], b0["ref_prices"][:1]
            r = replay(b0)
            L = Decimal(r["position_liquidity"])
            return Decimal(r["fees_usd"]) / (L / (L_POOL + L)), L
        full, _ = one(TICK_3000 + 600)
        cut, _ = one(TICK_3000 + 20)
        with localcontext(CTX):
            a = Decimal(sqrt_x96("3000")) / Q96
            b = Decimal(sqrt_x96("3010")) / Q96
            edge = sqrt_ratio_at_tick(TICK_3000 + 20)
            frac = (edge - a) / (b - a)
        self.assertTrue(0 < frac < 1)
        self.assertAlmostEqual(float(cut / full), float(frac), places=4)

    def test_missing_reference_in_range_raises(self):
        b0 = bundle()
        b0["ref_prices"][1] = None
        with self.assertRaises(ValueError):
            replay(b0)

    def test_protocol_fee_is_excluded_from_lp_fees(self):
        # Pool with lpFee 500 and protocolFee 125 each way: events report swapFee 625
        # (= 125 + 500 − 125·500/1e6), LPs keep 625 − 125 = 500, so fees equal the no-protocol case.
        plain = replay(bundle())
        b0 = bundle()
        b0["params"]["protocol_fee"] = (125 << 12) | 125
        for sw in b0["swaps"]:
            sw["fee"] = 625
        self.assertEqual(replay(b0)["fees_usd"], plain["fees_usd"])
        self.assertEqual(replay(b0)["lvr_usd"], plain["lvr_usd"])

    def test_unordered_swaps_raise(self):
        b0 = bundle()
        b0["swaps"][0], b0["swaps"][1] = b0["swaps"][1], b0["swaps"][0]
        with self.assertRaises(ValueError):
            replay(b0)


if __name__ == "__main__":
    unittest.main()

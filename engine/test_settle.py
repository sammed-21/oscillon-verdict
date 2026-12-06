"""Tests for engine/settle.py: scoring and the exactly-once refund path.
Run: .venv/bin/python -m unittest discover -s engine -v

No network, no Hedera: the TS CLIs (run_ts) and the bundle builder are replaced by fakes,
and DATA_DIR / BUNDLES point at a temp directory."""

from __future__ import annotations

import argparse
import os
import sys
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path
from unittest import mock

ENGINE = Path(__file__).resolve().parent
sys.path.insert(0, str(ENGINE))

import settle  # noqa: E402
from test_replay import bundle as synthetic_bundle  # noqa: E402

QID = "q_00000000-0000-4000-8000-000000000001"
PAYER = "0.0.9999"
PAID = "17647059"


def quote(verdict: str = "AVOID") -> dict:
    return {"type": "QUOTE", "id": QID, "pool": "0x96d4b53a38337a5733179751781178a2613306063c511b78cd02684739288c0a",
            "chain": "base", "tickLower": -1, "tickUpper": 1, "size_usd": "10000", "start_ts": 1_000,
            "horizon_h": 1, "verdict": verdict, "ref_src": settle.REF_SRC, "_seq": 7}


def sale(payer_type: str = "self_demo") -> dict:
    return {"type": "SALE", "quote_id": QID, "payer": PAYER, "payer_type": payer_type, "amount_tinybar": PAID,
            "_seq": 6}


class FakeHedera:
    """Stands in for scripts/hcs_submit.ts and scripts/refund.ts."""

    def __init__(self, refund_rc: int = 0, check_tx: str | None = None):
        self.calls: list[tuple[str, ...]] = []
        self.seq = 100
        self.refund_rc = refund_rc
        self.check_tx = check_tx

    def __call__(self, script: str, *args: str):
        self.calls.append((script, *args))
        if script == "hcs_submit.ts":
            self.seq += 1
            return 0, {"sequence": self.seq, "txId": f"0.0.1@1.{self.seq:09d}"}
        if args and args[0] == "--check":
            return 0, {"already": self.check_tx is not None, "tx": self.check_tx}
        if self.refund_rc != 0:
            return self.refund_rc, None
        return 0, {"already": False, "tx": "0.0.1@2.000000001"}

    def count(self, script: str, msg_type: str | None = None) -> int:
        return sum(1 for c in self.calls if c[0] == script and (msg_type is None or f'"type":"{msg_type}"' in c[1]))

    def sends(self) -> int:
        return sum(1 for c in self.calls if c[0] == "refund.ts" and c[1] != "--check")


class SettleTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        tmp = Path(self.tmp.name)
        self.patches = [
            mock.patch.dict(os.environ, {"DATA_DIR": str(tmp / "data")}),
            mock.patch.object(settle, "BUNDLES", tmp / "bundles"),
            mock.patch.object(settle, "ROOT", tmp),
            mock.patch.object(settle, "build_bundle", lambda q, end_ts, sha: self._bundle()),
        ]
        for p in self.patches:
            p.start()
        self.args = argparse.Namespace(dry_run=False, quote=None)

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def _bundle(self) -> dict:
        b = synthetic_bundle()
        b["params"] |= {"start_block": 100, "end_block": 200}
        b["settle_sha"] = "test"
        return b

    def _run(self, led: settle.Ledger, fake: FakeHedera, force: bool, verdict: str = "AVOID") -> str:
        state = settle.load_state()
        with mock.patch.object(settle, "run_ts", fake):
            return settle.settle_one(quote(verdict), led.sales[QID], led, state, self.args, force, "test", 10**10)

    # ---- scoring
    def test_push_band_and_outcomes(self):
        size = Decimal("10000")  # band = max(0.5 bps × 10k = $0.50, $0.01)
        self.assertEqual(settle.score("GO", Decimal("0.49"), size), ("PUSH", "push_band"))
        self.assertEqual(settle.score("AVOID", Decimal("-0.49"), size), ("PUSH", "push_band"))
        self.assertEqual(settle.score("GO", Decimal("0.50"), size), ("CORRECT", None))
        self.assertEqual(settle.score("AVOID", Decimal("0.50"), size), ("WRONG", None))
        self.assertEqual(settle.score("GO", Decimal("-0.50"), size), ("WRONG", None))
        self.assertEqual(settle.score("AVOID", Decimal("-0.50"), size), ("CORRECT", None))
        self.assertEqual(settle.score("GO", Decimal("0.009"), Decimal("10")), ("PUSH", "push_band"))  # $0.01 floor

    # ---- refund path
    def test_forced_wrong_refunds_once_then_nothing(self):
        led = settle.Ledger([quote(), sale()])
        fake = FakeHedera()
        self.assertEqual(self._run(led, fake, force=True), "WRONG (refunded)")
        self.assertEqual(fake.count("hcs_submit.ts", "SETTLE"), 1)
        self.assertIn('"forced":true', next(c[1] for c in fake.calls if c[0] == "hcs_submit.ts"))
        self.assertEqual(fake.sends(), 1)
        self.assertEqual(fake.count("hcs_submit.ts", "REFUND"), 1)
        self.assertEqual(settle.load_state()[QID]["status"], "REFUNDED")
        self.assertTrue((settle.BUNDLES / f"{QID}.json").exists())

        # second run sees SETTLE + REFUND on the ledger (as the Mirror Node would show them)
        self.assertEqual(self._run(led, fake2 := FakeHedera(), force=False), "WRONG (refunded earlier)")
        self.assertEqual(fake2.calls, [])

    def test_external_quote_is_never_forced(self):
        led = settle.Ledger([quote(), sale(payer_type="external")])
        fake = FakeHedera()
        out = self._run(led, fake, force=True)
        self.assertNotIn("WRONG", out)
        self.assertEqual(fake.sends(), 0)

    def test_settled_on_topic_is_not_rescored(self):
        settle_msg = {"type": "SETTLE", "quote_id": QID, "outcome": "CORRECT", "bundle_sha256": "x", "_seq": 9}
        led = settle.Ledger([quote(), sale(), settle_msg])
        fake = FakeHedera()
        self.assertEqual(self._run(led, fake, force=True), "CORRECT")
        self.assertEqual(fake.calls, [])

    def test_wrong_without_refund_message_refunds(self):
        # SETTLE WRONG reached the topic, then the run died before refunding
        settle_msg = {"type": "SETTLE", "quote_id": QID, "outcome": "WRONG", "bundle_sha256": "x", "_seq": 9}
        led = settle.Ledger([quote(), sale(), settle_msg])
        fake = FakeHedera()
        self.assertEqual(self._run(led, fake, force=False), "WRONG (refunded)")
        self.assertEqual(fake.sends(), 1)
        self.assertEqual(fake.count("hcs_submit.ts", "SETTLE"), 0)

    def test_started_refund_without_tx_is_never_resent(self):
        settle_msg = {"type": "SETTLE", "quote_id": QID, "outcome": "WRONG", "bundle_sha256": "x", "_seq": 9}
        led = settle.Ledger([quote(), sale(), settle_msg])
        settle.save_state({QID: {"refund_started": "2026-12-06T00:00:00+00:00"}})
        fake = FakeHedera(check_tx=None)
        self.assertIn("manual check", self._run(led, fake, force=False))
        self.assertEqual(fake.sends(), 0)
        # ...but adopts the transfer once the Mirror Node shows it, and writes the REFUND message
        fake = FakeHedera(check_tx="0.0.1@3.000000001")
        self.assertEqual(self._run(led, fake, force=False), "WRONG (refunded)")
        self.assertEqual(fake.sends(), 0)
        self.assertEqual(fake.count("hcs_submit.ts", "REFUND"), 1)
        self.assertEqual(settle.load_state()[QID]["refund_tx"], "0.0.1@3.000000001")

    def test_refund_checks_failing_before_send_clear_the_lock(self):
        settle_msg = {"type": "SETTLE", "quote_id": QID, "outcome": "WRONG", "bundle_sha256": "x", "_seq": 9}
        led = settle.Ledger([quote(), sale(), settle_msg])
        with self.assertRaises(RuntimeError):
            self._run(led, FakeHedera(refund_rc=settle.EXIT_BEFORE_SEND), force=False)
        self.assertNotIn("refund_started", settle.load_state()[QID])

    def test_refund_failing_while_sending_keeps_the_lock(self):
        settle_msg = {"type": "SETTLE", "quote_id": QID, "outcome": "WRONG", "bundle_sha256": "x", "_seq": 9}
        led = settle.Ledger([quote(), sale(), settle_msg])
        with self.assertRaises(RuntimeError):
            self._run(led, FakeHedera(refund_rc=1), force=False)
        self.assertIn("refund_started", settle.load_state()[QID])


class MirrorRetryTests(unittest.TestCase):
    def _resp(self, status: int, body: object = None):
        r = mock.Mock(status_code=status)
        r.json.return_value = body
        r.raise_for_status.side_effect = None if status < 400 else Exception(f"HTTP {status}")
        return r

    def test_retries_503_then_succeeds(self):
        replies = [self._resp(503), self._resp(503), self._resp(200, {"messages": []})]
        with mock.patch.object(settle.requests, "get", side_effect=replies) as get, \
                mock.patch.object(settle.time, "sleep") as sleep:
            self.assertEqual(settle.mirror_get("https://mirror/x"), {"messages": []})
        self.assertEqual(get.call_count, 3)
        self.assertEqual([c.args[0] for c in sleep.call_args_list], [0.5, 1.0])

    def test_gives_up_after_five(self):
        with mock.patch.object(settle.requests, "get", return_value=self._resp(503)), \
                mock.patch.object(settle.time, "sleep"):
            with self.assertRaises(RuntimeError):
                settle.mirror_get("https://mirror/x")

    def test_404_is_not_retried(self):
        with mock.patch.object(settle.requests, "get", return_value=self._resp(404)) as get, \
                mock.patch.object(settle.time, "sleep"):
            with self.assertRaises(Exception):
                settle.mirror_get("https://mirror/x")
        self.assertEqual(get.call_count, 1)


if __name__ == "__main__":
    unittest.main()

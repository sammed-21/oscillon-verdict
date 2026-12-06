"""
Settlement (root SPEC.md §10, SETTLEMENT_SPEC.md). Idempotent: run it as often as you like.

    python engine/settle.py               settle every due quote
    python engine/settle.py --dry-run     show what would happen; also previews quotes not due
                                          yet (window cut at now); writes and sends nothing
    FORCE_OUTCOME=WRONG python engine/settle.py
                                          refund demo: score ONE due self_demo quote WRONG
                                          (once per topic; the SETTLE carries forced:true and
                                          the real replay numbers)

Quotes come from the HCS ledger (QUOTE + SALE via the Mirror Node), not from quotes.json:
the server's store may live on a remote volume. Local state: $DATA_DIR/settlements.json.

Per quote whose window ended ≥ 10 min ago:
  1. If its SETTLE is already on the topic, take the outcome from there (never re-score).
  2. Else: bundles/<quote_id>.json (reused if it exists; never edited after SETTLE):
     start state at the last block ≤ start_ts, swaps in (that block, last block ≤ end_ts],
     Binance 1s closes → replay → outcome with push band max(0.5 bps × size, $0.01);
     missing reference price → PUSH (ref_missing). SETTLE to HCS via scripts/hcs_submit.ts.
  3. If WRONG and no refund exists (settlements.json, REFUND on the topic, refund transfer on
     the Mirror Node): refund the exact paid tinybars via scripts/refund.ts (which re-checks
     the topic and Mirror Node itself), then REFUND to HCS.
     A refund is marked "started" locally BEFORE sending. If a later run finds it started
     with no tx, it only checks the Mirror Node and never sends again on its own.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

import requests  # noqa: E402
from dotenv import load_dotenv  # noqa: E402

from fetch_swaps import CHAIN_ID, KNOWN_POOLS, POOLMANAGER, block_for_timestamp, fetch_swaps, log, pool_state_at  # noqa: E402
from reference import REF_SRC, ref_prices_at  # noqa: E402
from replay import bundle_sha256, replay  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
BUNDLES = ROOT / "bundles"
TSX = ROOT / "node_modules" / ".bin" / "tsx"
SETTLE_DELAY_S = 600
PUSH_BPS = Decimal("0.00005")  # 0.5 bps
PUSH_MIN_USD = Decimal("0.01")
EXIT_BEFORE_SEND = 2  # scripts/refund.ts: failed before any transfer was attempted


def env(name: str) -> str:
    v = os.environ.get(name, "").strip()
    if not v:
        raise SystemExit(f"{name} is not set in .env")
    return v


def git_sha() -> str:
    """SETTLE_GIT_SHA from .env if set, else `git rev-parse HEAD` (read-only), with "+dirty" when
    engine/ has uncommitted changes, so a SETTLE never claims a commit that is not what ran."""
    v = os.environ.get("SETTLE_GIT_SHA", "").strip()
    if v:
        return v
    try:
        sha = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True,
                             check=True).stdout.strip()
        dirty = subprocess.run(["git", "status", "--porcelain", "--", "engine/"], cwd=ROOT, capture_output=True,
                               text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError) as e:
        raise SystemExit(f"SETTLE_GIT_SHA not set and git rev-parse failed: {e}")
    return sha + ("+dirty" if dirty else "")


# ---- local state -------------------------------------------------------------------
def state_path() -> Path:
    return ROOT / os.environ.get("DATA_DIR", "data") / "settlements.json"


def load_state() -> dict[str, dict[str, Any]]:
    p = state_path()
    return json.loads(p.read_text()) if p.exists() else {}


def save_state(state: dict[str, dict[str, Any]]) -> None:
    write_atomic(state_path(), json.dumps(state, indent=2, sort_keys=True) + "\n")


def write_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(path)


# ---- ledger (Mirror Node) ----------------------------------------------------------
MIRROR_RETRY_STATUS = {429, 500, 502, 503, 504}


def mirror_get(url: str, attempts: int = 5) -> Any:
    """GET JSON from the Mirror Node, retrying 429/5xx and network errors (0.5, 1, 2, 4 s).
    Reads only, so retrying can never duplicate anything."""
    for i in range(attempts):
        try:
            r = requests.get(url, timeout=20)
            if r.status_code not in MIRROR_RETRY_STATUS:
                r.raise_for_status()
                return r.json()
            err = f"HTTP {r.status_code}"
        except requests.ConnectionError as e:
            err = f"network error: {e}"
        except requests.Timeout:
            err = "timeout"
        if i == attempts - 1:
            raise RuntimeError(f"Mirror Node unavailable after {attempts} tries ({err}): {url}")
        wait = 0.5 * 2**i
        log(f"[mirror] {err}; retry in {wait:.1f}s")
        time.sleep(wait)
    raise AssertionError("unreachable")


def topic_messages() -> list[dict[str, Any]]:
    base = env("MIRROR_URL").rstrip("/")
    nxt: str | None = f"/api/v1/topics/{env('HCS_TOPIC_ID')}/messages?limit=100&order=asc"
    out = []
    while nxt:
        page = mirror_get(base + nxt)
        for m in page.get("messages", []):
            try:
                data = json.loads(base64.b64decode(m["message"]).decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                continue
            if isinstance(data, dict):
                data["_seq"] = m["sequence_number"]
                out.append(data)
        nxt = (page.get("links") or {}).get("next")
    return out


class Ledger:
    def __init__(self, msgs: list[dict[str, Any]]):
        by = lambda t, k: {m[k]: m for m in msgs if m.get("type") == t and k in m}  # noqa: E731
        self.quotes = by("QUOTE", "id")
        self.sales = by("SALE", "quote_id")
        self.settles = by("SETTLE", "quote_id")
        self.refunds = by("REFUND", "quote_id")
        self.forced_used = any(m.get("forced") is True for m in self.settles.values())


# ---- TS CLIs -------------------------------------------------------------------------
def run_ts(script: str, *args: str) -> tuple[int, dict[str, Any] | None]:
    if not TSX.exists():
        raise SystemExit(f"{TSX} missing: run npm install")
    p = subprocess.run([str(TSX), f"scripts/{script}", *args], cwd=ROOT, capture_output=True, text=True, timeout=300)
    for line in p.stderr.splitlines():
        log(f"    [{script}] {line}")
    lines = [ln for ln in p.stdout.splitlines() if ln.strip()]
    result = json.loads(lines[-1]) if p.returncode == 0 and lines else None
    return p.returncode, result


def hcs_submit(msg: dict[str, Any]) -> dict[str, Any]:
    rc, res = run_ts("hcs_submit.ts", json.dumps(msg, separators=(",", ":")))
    if rc != 0 or res is None:
        raise RuntimeError(f"hcs_submit {msg['type']} failed (exit {rc})")
    return res


# ---- scoring ------------------------------------------------------------------------
def score(verdict: str, net: Decimal, size_usd: Decimal) -> tuple[str, str | None]:
    threshold = max(size_usd * PUSH_BPS, PUSH_MIN_USD)
    if abs(net) < threshold:
        return "PUSH", "push_band"
    if net >= 0:
        return ("CORRECT" if verdict == "GO" else "WRONG"), None
    return ("CORRECT" if verdict == "AVOID" else "WRONG"), None


def build_bundle(q: dict[str, Any], end_ts: int, settle_sha: str) -> dict[str, Any]:
    pool = q["pool"].lower()
    key = KNOWN_POOLS[pool]
    start_ts = int(q["start_ts"])
    b0, b1 = block_for_timestamp(start_ts), block_for_timestamp(end_ts)
    state = pool_state_at(pool, b0)
    swaps = fetch_swaps(pool, b0 + 1, b1)
    refs = ref_prices_at([sw["ts"] for sw in swaps])
    return {
        "quote": {k: q[k] for k in ("id", "pool", "chain", "tickLower", "tickUpper", "size_usd", "start_ts",
                                    "horizon_h", "verdict", "ref_src")} | {"quote_seq": q["_seq"]},
        "start_state": state,
        "swaps": swaps,
        "ref_prices": [str(r) if r is not None else None for r in refs],
        "params": {
            "chain_id": CHAIN_ID, "pool_manager": POOLMANAGER, "pair": key.pair,
            "fee_pips": key.fee, "tick_spacing": key.tick_spacing,
            "token0_decimals": key.decimals0, "token1_decimals": key.decimals1,
            "protocol_fee": state["protocolFee"], "ref_src": REF_SRC,
            "start_block": b0, "end_block": b1, "end_ts": end_ts,
        },
        "settle_sha": settle_sha,
    }


def run_replay(bundle: dict[str, Any]) -> dict[str, Any] | None:
    """replay() result, or None when a reference price the replay needs is missing."""
    try:
        return replay(bundle)
    except ValueError as e:
        if "missing reference price" in str(e):
            return None
        raise


# ---- per quote ----------------------------------------------------------------------
def settle_one(q: dict[str, Any], sale: dict[str, Any], led: Ledger, state: dict[str, dict[str, Any]],
               args: argparse.Namespace, force: bool, settle_sha: str, now: int) -> str:
    qid = q["id"]
    st = state.setdefault(qid, {})
    end_ts = int(q["start_ts"]) + int(q["horizon_h"]) * 3600

    # 1 + 2: outcome (from the topic if already settled, else from a replay)
    if qid in led.settles:
        sm = led.settles[qid]
        outcome = sm["outcome"]
        if st.get("settle_seq") is None:
            st.update(status="SETTLED", outcome=outcome, settle_seq=sm["_seq"], bundle_sha256=sm["bundle_sha256"],
                      forced=sm.get("forced") is True)
            save_state(state)
        log(f"[settle] {qid}: SETTLE already on topic (#{sm['_seq']}, {outcome})")
    else:
        preview = args.dry_run and now < end_ts + SETTLE_DELAY_S
        window_end = min(end_ts, now - 120) if preview else end_ts
        path = BUNDLES / f"{qid}.json"
        if path.exists() and not args.dry_run:
            bundle = json.loads(path.read_text(encoding="utf-8"))
            log(f"[settle] {qid}: reusing {path.relative_to(ROOT)}")
        else:
            bundle = build_bundle(q, window_end, settle_sha)
        result = run_replay(bundle)
        size = Decimal(str(q["size_usd"]))
        if result is None:
            outcome, reason = "PUSH", "ref_missing"
            nums = {"fees_usd": "0", "lvr_usd": "0", "net_usd": "0"}
            bundle["result"] = {"ref_missing": True}
        else:
            outcome, reason = score(q["verdict"], Decimal(result["net_usd"]), size)
            nums = {k: result[k] for k in ("fees_usd", "lvr_usd", "net_usd")}
            if "result" in bundle and bundle["result"] != result:
                raise SystemExit(f"{path}: stored result differs from a fresh replay; refusing to settle")
            bundle["result"] = result
        forced = False
        if force and sale.get("payer_type") == "self_demo" and not preview:
            outcome, reason, forced = "WRONG", "forced_demo", True
        sha = bundle_sha256(bundle)
        tag = "PREVIEW (not due; window cut at now)" if preview else "would SETTLE" if args.dry_run else "SETTLE"
        log(f"[settle] {qid}: {tag}: verdict {q['verdict']}, fees ${nums['fees_usd']} − LVR ${nums['lvr_usd']} = "
            f"net ${nums['net_usd']} over {len(bundle['swaps'])} swaps → {outcome}"
            f"{f' ({reason})' if reason else ''}{' [FORCED]' if forced else ''}")
        if args.dry_run:
            return f"dry-run {outcome}"

        if not path.exists():
            write_atomic(path, json.dumps(bundle, indent=2, sort_keys=True) + "\n")
            log(f"[settle] {qid}: wrote {path.relative_to(ROOT)} sha256={sha}")
        msg = {"v": 1, "type": "SETTLE", "quote_id": qid,
               "start_block": bundle["params"]["start_block"], "end_block": bundle["params"]["end_block"],
               **nums, "outcome": outcome, "bundle_sha256": sha,
               "bundle_path": str(path.relative_to(ROOT)), "settle_sha": settle_sha}
        if reason:
            msg["reason"] = reason
        if forced:
            msg["forced"] = True
        res = hcs_submit(msg)
        led.settles[qid] = msg | {"_seq": res["sequence"]}
        if forced:
            led.forced_used = True
        st.update(status="SETTLED", outcome=outcome, settle_seq=res["sequence"], settle_tx=res["txId"],
                  bundle_sha256=sha, forced=forced, settled_at=datetime.now(timezone.utc).isoformat())
        save_state(state)

    if outcome != "WRONG":
        return outcome

    # 3: refund, exactly once
    payer, amount = sale["payer"], sale["amount_tinybar"]
    if qid in led.refunds:
        rm = led.refunds[qid]
        st.update(status="REFUNDED", refund_tx=rm["tx"], refund_seq=rm["_seq"])
        save_state(state)
        return "WRONG (refunded earlier)"
    if args.dry_run:
        log(f"[settle] {qid}: would refund {amount} tinybar to {payer}")
        return "dry-run WRONG"

    tx = st.get("refund_tx")
    if tx is None and st.get("refund_started"):
        rc, res = run_ts("refund.ts", "--check", qid, payer, amount)
        if rc == 0 and res and res["tx"]:
            tx = res["tx"]
        else:
            log(f"[settle] {qid}: a refund was started at {st['refund_started']} but no transfer is visible on "
                f"the Mirror Node. NOT resending. Check HashScan for a transfer to {payer} with memo "
                f"'oscillon-verdict refund {qid}'; if none exists, delete refund_started for this quote in "
                f"{state_path().relative_to(ROOT)} and run again.")
            return "WRONG (refund needs a manual check)"
    if tx is None:
        st["refund_started"] = datetime.now(timezone.utc).isoformat()
        save_state(state)
        rc, res = run_ts("refund.ts", qid, payer, amount)
        if rc == EXIT_BEFORE_SEND:
            st.pop("refund_started")
            save_state(state)
            raise RuntimeError(f"{qid}: refund checks failed before sending; nothing was sent")
        if rc != 0 or res is None:
            raise RuntimeError(f"{qid}: refund.ts failed while sending (exit {rc}); see the log, check HashScan")
        tx = res["tx"]
        log(f"[settle] {qid}: refund {'found' if res['already'] else 'sent'} {tx}")
    st["refund_tx"] = tx
    save_state(state)

    res = hcs_submit({"v": 1, "type": "REFUND", "quote_id": qid, "to": payer, "amount_tinybar": amount, "tx": tx})
    led.refunds[qid] = {"tx": tx, "_seq": res["sequence"]}
    st.update(status="REFUNDED", refund_seq=res["sequence"])
    save_state(state)
    return "WRONG (refunded)"


def main(argv: list[str] | None = None) -> int:
    load_dotenv(ROOT / ".env")
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--quote", help="only this quote id")
    args = ap.parse_args(argv)

    force_env = os.environ.get("FORCE_OUTCOME", "").strip()
    if force_env and force_env != "WRONG":
        raise SystemExit("FORCE_OUTCOME only accepts WRONG")
    settle_sha = git_sha()
    now = int(time.time())

    led = Ledger(topic_messages())
    state = load_state()
    if force_env and led.forced_used:
        raise SystemExit("FORCE_OUTCOME=WRONG was already used on this topic (a SETTLE with forced:true exists)")
    force_left = bool(force_env)

    summary: list[tuple[str, str]] = []
    for qid, q in led.quotes.items():
        if args.quote and qid != args.quote:
            continue
        sale = led.sales.get(qid)
        done = qid in led.settles and (led.settles[qid]["outcome"] != "WRONG" or qid in led.refunds)
        if done:
            continue
        end_ts = int(q["start_ts"]) + int(q["horizon_h"]) * 3600
        if sale is None:
            summary.append((qid, "skip: no SALE on the topic"))
        elif q.get("pool", "").lower() not in KNOWN_POOLS or q.get("ref_src") != REF_SRC:
            summary.append((qid, f"skip: unsettleable under this spec (pool {q.get('pool')}, ref_src {q.get('ref_src')})"))
        elif now < end_ts + SETTLE_DELAY_S and not (args.dry_run and qid not in led.settles):
            due = datetime.fromtimestamp(end_ts + SETTLE_DELAY_S, timezone.utc).strftime("%H:%M:%SZ")
            summary.append((qid, f"not due until {due}"))
        else:
            force = force_left and sale.get("payer_type") == "self_demo" and qid not in led.settles
            try:
                summary.append((qid, settle_one(q, sale, led, state, args, force, settle_sha, now)))
            except Exception as e:  # noqa: BLE001  (one bad quote must not block the others)
                summary.append((qid, f"ERROR: {e}"))
            if force and led.forced_used:
                force_left = False

    print(f"\nsettle.py {'(dry run) ' if args.dry_run else ''}— {len(summary)} quote(s) needing attention")
    for qid, s in summary:
        print(f"  {qid}  {s}")
    if not summary:
        print("  nothing to do")
    return 1 if any(s.startswith("ERROR") for _, s in summary) else 0


if __name__ == "__main__":
    sys.exit(main())

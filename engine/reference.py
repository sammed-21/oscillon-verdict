"""
Reference price for settlement: Binance ETHUSDT 1-second kline CLOSE at a unix second.

    python engine/reference.py --ts 1796549000 [--count 5]

SINGLE SOURCE, NO FALLBACK (SETTLEMENT_SPEC.md). USDT is treated as ≈ USD.
  - price for second t = close of the 1s candle whose open time is t (covers [t, t+1)).
    Binance emits a candle for every second (a quiet second repeats the previous close).
  - candle absent for that second → None (settlement: PUSH `ref_missing`).
  - Binance unreachable or blocked (HTTP 451/403 from US-hosted IPs) → raises. That is an
    outage, not missing data, so settlement retries later instead of scoring PUSH.

Public endpoint, no API key: GET https://api.binance.com/api/v3/klines
  ?symbol=ETHUSDT&interval=1s&startTime=<ms>&endTime=<ms>&limit=1000
  row = [openTime, open, high, low, close, volume, closeTime, ...]

Cache: engine/.cache/binance_ETHUSDT_1s/<window_start>.json, one file per 1000-second window,
written only once the window is complete (fully in the past).
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from decimal import Decimal
from pathlib import Path
from typing import Iterable

import requests

REF_SRC = "binance:ETHUSDT:1s"
URL = "https://api.binance.com/api/v3/klines"
SYMBOL = "ETHUSDT"
WINDOW = 1000  # seconds per request (Binance max limit = 1000 candles)
CACHE_DIR = Path(__file__).resolve().parent / ".cache" / "binance_ETHUSDT_1s"
SETTLED_LAG_S = 60  # a window is cacheable once it ended this long ago


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def _fetch_window(start: int) -> dict[int, str]:
    params = {"symbol": SYMBOL, "interval": "1s", "startTime": start * 1000,
              "endTime": (start + WINDOW - 1) * 1000, "limit": WINDOW}
    for attempt in range(4):
        try:
            r = requests.get(URL, params=params, timeout=20)
        except requests.RequestException as e:
            err = f"network error: {e}"
        else:
            if r.status_code in (403, 451):
                raise RuntimeError(f"Binance refused this IP (HTTP {r.status_code}); run settlement from an "
                                   "unrestricted location. No fallback source is used.")
            if r.status_code == 200:
                rows = r.json()
                log(f"[binance] klines {SYMBOL} 1s {start}..{start + WINDOW - 1} → {len(rows)} candles")
                return {int(row[0]) // 1000: str(row[4]) for row in rows}
            err = f"HTTP {r.status_code}: {r.text[:120]}"
        wait = 0.5 * 2**attempt
        log(f"[binance] {err}; retry in {wait:.1f}s")
        time.sleep(wait)
    raise RuntimeError(f"Binance klines unavailable for window {start}: {err}")


def _window(start: int) -> dict[int, str]:
    path = CACHE_DIR / f"{start}.json"
    if path.exists():
        return {int(k): v for k, v in json.loads(path.read_text()).items()}
    closes = _fetch_window(start)
    if start + WINDOW + SETTLED_LAG_S <= time.time():
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(closes, sort_keys=True))
        tmp.replace(path)
    return closes


def ref_prices_at(timestamps: Iterable[int]) -> list[Decimal | None]:
    """USD (USDT) per ETH at each unix second; None where Binance has no candle."""
    ts_list = [int(t) for t in timestamps]
    now = time.time()
    windows: dict[int, dict[int, str]] = {}
    out: list[Decimal | None] = []
    for t in ts_list:
        if t >= now:
            out.append(None)  # no price from the future
            continue
        start = t - t % WINDOW
        if start not in windows:
            windows[start] = _window(start)
        close = windows[start].get(t)
        out.append(Decimal(close) if close is not None else None)
    return out


def ref_price_at(ts: int) -> Decimal | None:
    return ref_prices_at([ts])[0]


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ts", type=int, required=True, help="unix seconds")
    ap.add_argument("--count", type=int, default=1, help="consecutive seconds to print")
    args = ap.parse_args(argv)
    ts = list(range(args.ts, args.ts + args.count))
    for t, p in zip(ts, ref_prices_at(ts)):
        print(f"{t}  {p if p is not None else 'MISSING'}  ({REF_SRC})")
    return 0


if __name__ == "__main__":
    sys.exit(main())

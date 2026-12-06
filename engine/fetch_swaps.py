"""
Uniswap v4 data on Base: Swap logs for one PoolId, block ↔ timestamp, pool state via StateView.

    python engine/fetch_swaps.py --pool <poolId> --hours 1        # print swaps for the last hour
    python engine/fetch_swaps.py --survey --hours 1               # swap counts for the known pools

Sources (verified, not guessed):
  - PoolManager / StateView on Base (8453): Uniswap v4 deployments page
    https://developers.uniswap.org/docs/protocols/v4/deployments
  - Swap event: v4-core src/interfaces/IPoolManager.sol
        event Swap(PoolId indexed id, address indexed sender, int128 amount0, int128 amount1,
                   uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)
    amounts are from the swapper's perspective (see engine/replay.py).
  - StateView: v4-periphery src/lens/StateView.sol
        getSlot0(PoolId) → (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)
        getLiquidity(PoolId) → uint128
  - PoolId = keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks)): v4-core PoolId.sol

Needs BASE_RPC_URL in .env: an archive-capable Base RPC that allows wide eth_getLogs ranges.
Tested working: https://base-rpc.publicnode.com (50k-block ranges, blockTimestamp in logs).
https://mainnet.base.org rejects eth_getLogs (429). Base produces 0.2 s blocks (432k blocks/day).
The RPC URL is never printed (it usually embeds an API key).
"""

from __future__ import annotations

import argparse
import os
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from eth_abi import decode, encode
from web3 import Web3

ROOT = Path(__file__).resolve().parents[1]
load_dotenv(ROOT / ".env")

CHAIN_ID = 8453
POOLMANAGER = "0x498581ff718922c3f8e6a244956af099b2652b2b"
STATEVIEW = "0xa3c0c9b65bad0b08107aa264b0f3db444b867a71"
USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"  # on-chain: symbol USDC, decimals 6
NATIVE = "0x0000000000000000000000000000000000000000"
NO_HOOKS = NATIVE

SWAP_SIG = "Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)"
SWAP_TOPIC0 = Web3.keccak(text=SWAP_SIG)
SWAP_DATA_TYPES = ["int128", "int128", "uint160", "uint128", "int24", "uint24"]

STATEVIEW_ABI = [
    {"name": "getSlot0", "type": "function", "stateMutability": "view",
     "inputs": [{"name": "poolId", "type": "bytes32"}],
     "outputs": [{"name": "sqrtPriceX96", "type": "uint160"}, {"name": "tick", "type": "int24"},
                 {"name": "protocolFee", "type": "uint24"}, {"name": "lpFee", "type": "uint24"}]},
    {"name": "getLiquidity", "type": "function", "stateMutability": "view",
     "inputs": [{"name": "poolId", "type": "bytes32"}], "outputs": [{"name": "liquidity", "type": "uint128"}]},
]


@dataclass(frozen=True)
class PoolKey:
    currency0: str
    currency1: str
    fee: int
    tick_spacing: int
    hooks: str
    pair: str
    decimals0: int
    decimals1: int

    @property
    def pool_id(self) -> str:
        enc = encode(["address", "address", "uint24", "int24", "address"],
                     [self.currency0, self.currency1, self.fee, self.tick_spacing, self.hooks])
        return "0x" + Web3.keccak(enc).hex().removeprefix("0x")


# Native ETH / USDC v4 pools without hooks. PoolIds are DERIVED from the key, never typed in.
KNOWN_POOLS = {
    k.pool_id: k
    for k in (
        PoolKey(NATIVE, USDC, 500, 10, NO_HOOKS, "ETH/USDC", 18, 6),
        PoolKey(NATIVE, USDC, 3000, 60, NO_HOOKS, "ETH/USDC", 18, 6),
    )
}


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def _check_address(env_name: str, verified: str) -> str:
    v = os.environ.get(env_name, "").strip()
    if v and v.lower() != verified.lower():
        raise SystemExit(f"{env_name}={v} differs from the Uniswap-documented {verified}; refusing to continue")
    return Web3.to_checksum_address(verified)


_w3: Web3 | None = None


def w3() -> Web3:
    global _w3
    if _w3 is None:
        url = os.environ.get("BASE_RPC_URL", "").strip()
        if not url:
            raise SystemExit("BASE_RPC_URL is not set in .env (needs a Base RPC that allows eth_getLogs)")
        _w3 = Web3(Web3.HTTPProvider(url, request_kwargs={"timeout": 30}))
        cid = _w3.eth.chain_id
        if cid != CHAIN_ID:
            raise SystemExit(f"BASE_RPC_URL is chain {cid}, expected Base ({CHAIN_ID})")
    return _w3


def _rpc(fn, what: str, attempts: int = 5):
    """Call fn() with backoff on rate limits / transient errors; log the call."""
    for i in range(attempts):
        try:
            return fn()
        except Exception as e:  # noqa: BLE001  (web3 raises many types)
            msg = str(e)
            if i == attempts - 1:
                raise
            wait = 0.5 * 2**i
            log(f"[rpc] {what} failed ({msg[:100]}); retry in {wait:.1f}s")
            time.sleep(wait)
    raise AssertionError("unreachable")


# ---- blocks <-> time -----------------------------------------------------------------
_ts_cache: dict[int, int] = {}


def block_ts(block: int) -> int:
    if block not in _ts_cache:
        _ts_cache[block] = int(_rpc(lambda: w3().eth.get_block(block)["timestamp"], f"getBlock {block}"))
    return _ts_cache[block]


def head_block() -> int:
    return int(_rpc(lambda: w3().eth.block_number, "blockNumber"))


def block_for_timestamp(ts: int) -> int:
    """The last block with timestamp <= ts (binary search, bracket seeded from the measured block time)."""
    hi = head_block()
    if block_ts(hi) <= ts:
        return hi
    blocks_per_s = max(1, 1000 // max(1, block_ts(hi) - block_ts(hi - 1000)))  # Base: 5 (0.2 s blocks)
    guess = max(0, hi - (block_ts(hi) - ts) * blocks_per_s)
    lo = guess
    step = 64
    while lo > 0 and block_ts(lo) > ts:  # widen down until lo is at/before ts
        lo = max(0, lo - step)
        step *= 2
    while hi - lo > 1:  # invariant: ts(lo) <= ts < ts(hi)
        mid = (lo + hi) // 2
        if block_ts(mid) <= ts:
            lo = mid
        else:
            hi = mid
    return lo


def _log_ts(lg: Any) -> int | None:
    """blockTimestamp carried in the log itself (newer nodes, e.g. publicnode), else None."""
    v = lg.get("blockTimestamp") if hasattr(lg, "get") else None
    if v is None:
        return None
    return int(v, 16) if isinstance(v, str) else int(v)


# ---- swaps -------------------------------------------------------------------------
def fetch_swaps(pool_id: str, from_block: int, to_block: int, chunk: int = 20_000) -> list[dict[str, Any]]:
    """All PoolManager Swap events for pool_id in [from_block, to_block], ordered by (block, log_index).
    Chunked getLogs; the chunk shrinks automatically when the RPC rejects a range."""
    pm = _check_address("POOLMANAGER_ADDRESS", POOLMANAGER)
    pid = bytes.fromhex(pool_id.removeprefix("0x"))
    if len(pid) != 32:
        raise ValueError("pool_id must be 32 bytes")
    raw: list[Any] = []
    start = from_block
    while start <= to_block:
        end = min(to_block, start + chunk - 1)
        try:
            logs = w3().eth.get_logs({"address": pm, "fromBlock": start, "toBlock": end, "topics": [SWAP_TOPIC0, pid]})
        except Exception as e:  # noqa: BLE001
            if chunk > 10:
                chunk = max(10, chunk // 4)
                log(f"[rpc] getLogs {start}-{end} rejected ({str(e)[:80]}); chunk → {chunk}")
                continue
            logs = _rpc(lambda: w3().eth.get_logs({"address": pm, "fromBlock": start, "toBlock": end,
                                                    "topics": [SWAP_TOPIC0, pid]}), f"getLogs {start}-{end}")
        log(f"[rpc] getLogs {start}-{end} → {len(logs)} swaps")
        raw.extend(logs)
        start = end + 1

    swaps = []
    for lg in raw:
        a0, a1, sqrt_p, liq, tick, fee = decode(SWAP_DATA_TYPES, bytes(lg["data"]))
        blk = int(lg["blockNumber"])
        swaps.append({
            "block": blk,
            "log_index": int(lg["logIndex"]),
            "ts": _log_ts(lg) if _log_ts(lg) is not None else block_ts(blk),
            "tx": "0x" + bytes(lg["transactionHash"]).hex().removeprefix("0x"),
            "sender": "0x" + bytes(lg["topics"][2])[-20:].hex(),
            "amount0": str(a0),
            "amount1": str(a1),
            "sqrtPriceX96": str(sqrt_p),
            "liquidity": str(liq),
            "tick": tick,
            "fee": fee,
        })
    swaps.sort(key=lambda s: (s["block"], s["log_index"]))
    return swaps


# ---- pool state --------------------------------------------------------------------
def pool_state_at(pool_id: str, block: int) -> dict[str, Any]:
    """StateView getSlot0 + getLiquidity at a block (historical eth_call)."""
    sv = w3().eth.contract(_check_address("STATEVIEW_ADDRESS", STATEVIEW), abi=STATEVIEW_ABI)
    pid = bytes.fromhex(pool_id.removeprefix("0x"))
    sqrt_p, tick, protocol_fee, lp_fee = _rpc(lambda: sv.functions.getSlot0(pid).call(block_identifier=block),
                                              f"getSlot0@{block}")
    liq = _rpc(lambda: sv.functions.getLiquidity(pid).call(block_identifier=block), f"getLiquidity@{block}")
    log(f"[rpc] state@{block}: tick={tick} L={liq} lpFee={lp_fee} protocolFee={protocol_fee}")
    if sqrt_p == 0:
        raise ValueError(f"pool {pool_id} not initialized at block {block}")
    return {"block": block, "sqrtPriceX96": str(sqrt_p), "tick": tick, "protocolFee": protocol_fee,
            "lpFee": lp_fee, "liquidity": str(liq)}


def human_price(sqrt_price_x96: int, dec0: int, dec1: int) -> float:
    """Display only (USD per token0). Money math uses Decimal elsewhere."""
    return (sqrt_price_x96 / 2**96) ** 2 * 10 ** (dec0 - dec1)


# ---- CLI ---------------------------------------------------------------------------
def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pool", help="PoolId (0x…32 bytes)")
    ap.add_argument("--survey", action="store_true", help="swap counts for KNOWN_POOLS")
    ap.add_argument("--hours", type=float, default=1.0)
    ap.add_argument("--show", type=int, default=5)
    args = ap.parse_args(argv)

    now = int(time.time())
    to_b = block_for_timestamp(now)
    from_b = block_for_timestamp(now - int(args.hours * 3600)) + 1
    print(f"window: blocks {from_b}..{to_b} ({args.hours}h, {block_ts(from_b)}..{block_ts(to_b)})")

    pools = list(KNOWN_POOLS) if args.survey else [args.pool.lower()] if args.pool else []
    if not pools:
        ap.error("--pool or --survey required")
    for pool in pools:
        key = KNOWN_POOLS.get(pool)
        dec0, dec1 = (key.decimals0, key.decimals1) if key else (18, 6)
        st = pool_state_at(pool, to_b)
        swaps = fetch_swaps(pool, from_b, to_b)
        vol1 = sum(abs(int(s["amount1"])) for s in swaps) / 10**dec1
        label = f"{key.pair} fee {key.fee} spacing {key.tick_spacing}" if key else "unknown key"
        print(f"\n{pool}  [{label}]")
        print(f"  now: price {human_price(int(st['sqrtPriceX96']), dec0, dec1):.2f}  tick {st['tick']}  "
              f"L {st['liquidity']}  lpFee {st['lpFee']}  protocolFee {st['protocolFee']}")
        print(f"  swaps: {len(swaps)} in {args.hours}h, |token1| volume ≈ ${vol1:,.0f}")
        for s in swaps[: args.show]:
            print(f"   blk {s['block']}#{s['log_index']} ts {s['ts']} a0 {int(s['amount0'])/10**dec0:+.6f} "
                  f"a1 {int(s['amount1'])/10**dec1:+.2f} price {human_price(int(s['sqrtPriceX96']), dec0, dec1):.2f} "
                  f"tick {s['tick']} fee {s['fee']}")
        if swaps:  # consistency: the last swap's price must equal slot0 at its block
            last = swaps[-1]
            st_last = pool_state_at(pool, last["block"])
            same = st_last["sqrtPriceX96"] == last["sqrtPriceX96"]
            print(f"  check: slot0@{last['block']} == last swap sqrtPriceX96: {'OK' if same else 'MISMATCH'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

# Settlement specification (v1)

**Claim scored:** for a position (pool, tickLower, tickUpper, size) over [start, start + horizon], in-range fees earned > in-range LVR, measured against the reference price.

- **Data:** Uniswap v4 PoolManager `Swap` events for the poolId over the block range covering the window; starting pool state from StateView.
- **Reference:** `binance:ETHUSDT:1s`: the close of the Binance ETHUSDT 1-second candle for each swap's block timestamp (second). **Single source, no fallback.** Missing → PUSH (`ref_missing`).
- USDT treated as ≈ USD; missing price → PUSH/REFUSE.
- **Replay:** the position is hypothetical and assumed not to change other traders' swaps.
  - Fees = in-range input × fee × L/(L_active + L).
  - LVR = Σ −(Δx·P_ref + Δy) while in range.
- **Excluded:** directional price exposure (IL beyond LVR) and gas.
- **Push band:** |net| < max(0.5 bps × size, $0.01) → PUSH.
- **Outcome:** net ≥ 0 → GO correct, AVOID wrong. net < 0 → AVOID correct, GO wrong.
- **Reproducibility:** the bundle JSON is committed in `bundles/`, its sha256 is published on HCS, and the script version is the git SHA published in the QUOTE.
- **Refund:** on WRONG, exactly once (checked against local state and the Mirror Node).

# LEARN: the six areas behind Oscillon Verdict

Read each section in about 10 minutes now, and properly after the hackathon. The goal is to understand what you're building well enough to explain it to a judge.

---

## 1. AMMs and concentrated liquidity (the market)

- A pool holds two tokens (token0, token1). The price is token1 per token0, for example USDC per ETH.
- In Uniswap v3/v4 you provide liquidity only between two prices, [pa, pb], expressed as ticks (price = 1.0001^tick).
- **Liquidity L** is the size of your position in "curve units". While the price p is inside your range:
  - token0 held: `x = L · (1/√p − 1/√pb)`
  - token1 held: `y = L · (√p − √pa)`
- Outside the range you hold only one token, and earn no fees and suffer no LVR.
- **Fees:** each swap pays `fee` (in pips: 3000 = 0.30%) on the input amount. LPs active at that price split it in proportion to their L. Your share = `L_you / (L_active + L_you)`.
- **Price from the chain:** `sqrtPriceX96` is √p × 2^96. So `p = (sqrtPriceX96 / 2^96)² × 10^(dec0 − dec1)`. Decimals are where most bugs live: USDC has 6, ETH has 18.

## 2. LVR: the leak you're measuring

- When ETH's price moves on Binance, the pool's price is stale until an arbitrageur trades it back. The arbitrageur buys from you at the stale price, and the difference is your loss.
- **LVR (loss-versus-rebalancing)** is that loss: your LP's performance versus a portfolio that holds the same tokens but rebalances at the true market price. Paper: Milionis, Moallemi, Roughgarden, Zhang, *Automated Market Making and Loss-Versus-Rebalancing* (arXiv, 2022).
- **The forecast formula:** for a position with liquidity L at price P, with σ = daily volatility:
  `LVR per day ≈ σ² · L · √P / 4`
  For a full-range position this equals `σ²/8 × position value`. LVR grows with **volatility squared**.
- **Why real LVR is lower than the formula:** arbitrageurs only trade when the gap beats the fee, and blocks are discrete. Your engine measures `lvr_ratio = realized ÷ formula` per pool. That ratio is your edge over a calculator.
- **LVR is not impermanent loss.** IL mixes LVR with plain directional price exposure ("ETH went down"). Your verdict covers only the leak, not the direction.

## 3. The LVR engine: how replay works

Inputs: a position (tickLower, tickUpper, L), the ordered list of swaps (from PoolManager Swap events), the reference price at each swap's timestamp (Binance ETHUSDT 1s close; USDT ≈ USD), and the pool's starting price.

For each swap i, in order:
1. The price moved from `p_before` (the previous swap's resulting price, or the start price) to `p_after` (from this swap's sqrtPriceX96).
2. **Clip to your range:** `a = clamp(p_before, pa, pb)`, `b = clamp(p_after, pa, pb)`. If a = b, you weren't affected: skip.
3. **Your token changes** (the path is assumed unchanged by your small position):
   - `Δx = L · (1/√b − 1/√a)`
   - `Δy = L · (√b − √a)`
4. **Fee earned:** the swap's input amount × fee × `L / (L_active + L)`. Count only the part of the swap inside your range; if it crosses a boundary, take the in-range fraction.
5. **LVR (markout at reference):** `lvr_i = −(Δx · P_ref + Δy)` in token1 units (USD if token1 is USDC). Positive means you lost value versus the true price.
6. Sum: `fees = Σ fee_i`, `lvr = Σ lvr_i`, `net = fees − lvr`.

**Sanity checks before you trust it:**
- Over a day, the realized `lvr` should be within roughly 0.3–1.0× the formula `σ²·L·√P/4`. A 10× gap means a units bug.
- A range that never contains the price must give fees = 0 and lvr = 0.
- Doubling L must double both fees (approximately) and lvr.
- Running twice on the same bundle must give identical output.

**Honest limits to state:** per-swap markout includes both informed flow (arbitrage, a loss) and noise flow (retail, a gain). It's the standard practical estimate of LVR, not a perfect one.

## 4. Uniswap v4: where the data lives

- **PoolManager** is a single contract holding all v4 pools. Each pool is identified by a `PoolId` (a hash of currency0, currency1, fee, tickSpacing, hooks).
- **Swap events** are emitted by PoolManager with the PoolId, amounts, `sqrtPriceX96`, `liquidity`, `tick` and `fee`. Filter logs by PoolId.
- **StateView** is a read helper: `getSlot0(poolId)` gives the current price and tick; `getLiquidity(poolId)` gives the active liquidity.
- **Hooks** are contracts a pool can call before or after swaps and liquidity changes (e.g. `beforeAddLiquidity`). That's where a future "VerdictGate" would live.
- Native ETH can be currency0 (address 0) in v4; handle it.

## 5. Hedera: the cash register and record book

- **Accounts** look like `0.0.12345`. Your agent has its own account and key. HBAR amounts are in **tinybars** (1 HBAR = 100,000,000 tinybars).
- **HCS (Consensus Service):** you create a **topic** and submit messages to it. Each message gets a consensus timestamp and a sequence number that nobody can rewrite. That's your public ledger.
- **Mirror Node:** a free public REST API for reading transactions and topic messages. **HashScan** is the block explorer: every link a judge clicks.
- **Scheduled transactions:** a transaction whose contents are fixed now and which runs later (e.g. at an expiry time). It can lock a deadline, but it can't compute anything. Treat it as a backup, not the core.
- **Agent Kit / Scaffold-HBAR / Hedera Skills:** starter code and templates; check them for x402 examples before writing from scratch.

## 6. x402: how agents pay per request

1. The client calls `GET /verdict`.
2. The server replies **HTTP 402 Payment Required** with the payment details (amount, asset, payTo, network).
3. The client signs a payment, a Hedera transfer, and retries with the payment attached in a header.
4. The server's middleware asks the **facilitator** (Blocky402) to verify and settle.
5. Once settled, the server returns the content.

No accounts, no API keys: payment *is* the authentication. Your rule: **do the cheap validation before step 2**, so a refused request is never charged.

## 7. Backtesting hygiene (what makes judges believe numbers)

- **Look-ahead bias:** a decision at time t may only use data up to t.
- **Frozen parameters:** set parameters first, run once, publish the result even if it disappoints.
- **Out-of-sample:** tune on one period, test on a later one.
- **Pick fair pools:** stablecoin pairs make "always GO" look good. Use volatile pools to show skill.
- **Baseline:** always compare against the naive strategy (deposit on fee APR, or "tomorrow equals today").

## 8. System design ideas used here

- **Pure core, impure shell:** `verdict.ts` and `replay.py` are pure functions (easy to test, deterministic). Network and money code wraps them.
- **Idempotency:** running settlement twice must not settle or refund twice. Use a status machine (`OPEN → SETTLED | REFUNDED`) and check before acting.
- **Ledger as truth:** HCS is the record; local files are a cache you could rebuild.
- **Fail before charging:** validate, then charge, then deliver.

## How it all connects (one picture in words)

Buyer → (x402 payment on **Hedera**) → your server → verdict from **pool stats** (computed by the **LVR engine** from **Uniswap v4** data) → receipt on **HCS** → after the horizon, **replay** the real swaps vs **Binance ETHUSDT** → SETTLE on HCS → refund in **HBAR** if wrong → daily books on HCS → judges verify everything on **HashScan**.

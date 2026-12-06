# BUILD BRIEF: Oscillon Verdict (ETHGlobal Agentic Markets, Hedera "Most Profitable Agent")

You are helping a solo developer ship a hackathon project in **about 4.5 hours**. Optimize for a working end-to-end loop, not polish. Do not add features beyond this brief. Do not guess library APIs or contract addresses: read the official docs or the package source, and verify them. When unsure, ask the developer.

---

## 1. What we're building (one paragraph)

**Oscillon Verdict** is an agent with its own Hedera testnet account. It sells a **GO / AVOID verdict** on a Uniswap v4 concentrated-liquidity position, charging **3¢ (paid in HBAR) via x402**: "Will this position (pool, tick range, size) earn more in swap fees than it loses to arbitrage (LVR) over the next H hours?"
- Every sale, cost, quote, settlement and refund is written to a **Hedera Consensus Service (HCS) topic**, which is its public ledger.
- After the horizon passes, a settlement script replays the pool's actual swaps against a reference price and scores the verdict CORRECT / WRONG / PUSH.
- **If WRONG, the agent automatically refunds the buyer the full amount in HBAR.**
- A second small agent, **Scout**, is a buyer: it has its own account and budget, decides whether a verdict is worth buying, pays, then decides enter or skip.
- No LLM is used anywhere in the verdict or settlement path.

## 2. Prize requirements (each must be demonstrably true)

- Agent has its own Hedera account that **earns and spends**.
- At least **one payment received from an external counterparty** (not the builder's wallets).
- At least **one payment made for its own input** (data, inference or compute), visible on HashScan.
- **Revenue and cost ledger** for the demo period, with transactions on HashScan. Bonus if the ledger is on HCS (it will be).
- Public GitHub repo + README covering setup, architecture and economic model.
- Demo video ≤ 5 minutes.

## 3. Scope (strict)

**IN:** x402 seller server · verdict from precomputed pool JSON · HCS ledger · settlement script with HBAR refund · Scout buyer script · one outgoing paid-input call · README.

**OUT (do not build):** web frontend, wallet UI, Uniswap hooks, mainnet, ENS, LLM features, stats worker daemon, dashboards, databases beyond SQLite/JSON, Docker.

**Demo horizon:** quotes accept `horizon_hours` (default 24, allowed values 1 or 24). The demo uses **1h** so settlement happens inside the hackathon window.

## 4. Repo layout (create this)

```
oscillon-verdict/
  README.md
  ECONOMICS.md
  SETTLEMENT_SPEC.md
  .env.example
  package.json            # TS/Node workspace for server + scout + hedera utils
  tsconfig.json
  src/
    config.ts             # env loading + constants (price, pools allowlist, caps)
    hedera/
      client.ts           # Hedera SDK client for seller + scout accounts (testnet)
      hcs.ts              # submitMessage(topicId, json) → returns sequence number; JSON schemas
      transfer.ts         # sendHbar(to, tinybars, memo) → txId (used for refunds + paid input)
      mirror.ts           # read topic messages + transactions from Mirror Node REST
    server/
      index.ts            # HTTP server with x402 paywall on GET /verdict
      verdict.ts          # pure function: (poolStats, request) → {verdict, numbers} | REFUSE
      validate.ts         # allowlist, size cap, horizon, freshness, rate limit
      store.ts            # quotes.json / SQLite: id, status OPEN|SETTLED|REFUNDED, payer, paid amount
    scout/
      index.ts            # buyer agent: budget, decision to buy, x402 pay, enter/skip, log to HCS
    input/
      buyInput.ts         # seller pays another service (x402 or plain HBAR) for data → COST to HCS
  engine/                 # Python
    requirements.txt
    pools/                # <poolId>.json precomputed stats (hand-refreshed)
    fetch_swaps.py        # pull Uniswap v4 PoolManager Swap logs for a poolId and block range (Base)
    reference.py          # Binance ETHUSDT 1s close at timestamps (historical)
    replay.py             # pure replay: fees + LVR for a position over a swap list
    make_pool_stats.py    # computes pools/<id>.json (σ, volume, liquidity, fee, tick, lvr_ratio)
    settle.py             # finds due quotes → replay → outcome → bundle JSON + sha256 → SETTLE/REFUND
  bundles/                # settlement bundles (inputs + results), committed to git
  scripts/
    create_accounts.ts    # optional helper: create scout account, fund it
    create_topic.ts       # create HCS topic, print id
    schedule_window.ts    # ScheduleCreate (no admin key) locking an hourly settlement deadline (§10.1)
    pnl.ts                # read the topic from the Mirror Node, print the books (§13), optionally submit PNL
```

## 5. Versions and tooling

- Node.js LTS (≥ 20), TypeScript, `tsx` to run TS directly.
- Hedera: `@hashgraph/sdk` (latest; pin the version you install).
- x402 on Hedera: **find the correct packages in the Blocky402 docs (https://blocky402.com/) and Hedera's x402 examples, including Scaffold-HBAR templates (https://docs.hedera.com/solutions/tools/scaffold-hbar) and Hedera Skills (https://github.com/hedera-dev/hedera-skills).** Use their server-middleware and client patterns. Confirm whether settlement is **native HBAR or HTS USDC** on testnet; default to HBAR.
- HTTP: Hono or Express (whichever the x402 example uses).
- Python 3.11+: `web3` (Base RPC logs), `requests` (Binance klines), `python-dotenv`. Use `Decimal` or Python ints for all money and price math.
- Pin every version you install in package.json / requirements.txt.

## 6. Environment variables (.env.example)

```
HEDERA_NETWORK=testnet
SELLER_ACCOUNT_ID=0.0.x
SELLER_PRIVATE_KEY=...
SCOUT_ACCOUNT_ID=0.0.y
SCOUT_PRIVATE_KEY=...
HCS_TOPIC_ID=0.0.z
MIRROR_URL=https://testnet.mirrornode.hedera.com
X402_FACILITATOR_URL=...          # from Blocky402 docs
PRICE_USD_CENTS=3
BASE_RPC_URL=...                  # Base mainnet RPC (read-only; Uniswap v4 data)
POOLMANAGER_ADDRESS=...           # Uniswap v4 PoolManager on Base: look it up in Uniswap docs, do not guess
STATEVIEW_ADDRESS=...             # Uniswap v4 StateView on Base: look it up in Uniswap docs
POOL_IDS=0x...,0x...              # 2 allowlisted v4 poolIds (e.g. ETH/USDC)
SETTLE_GIT_SHA=...                # filled by settle.py from `git rev-parse HEAD`
```

Never commit `.env`. Add it to .gitignore.

## 7. The verdict (server, pure function, no network calls)

Input: `pool`, `tickLower`, `tickUpper`, `amountUsd` (size), `horizon_hours`.
Pool stats (from `engine/pools/<id>.json`): `sigma_daily`, `volume_usd_daily_in_typical_range`, `active_liquidity`, `fee_pips`, `current_tick`, `price`, `lvr_ratio` (realized ÷ theoretical, from replay), `stats_updated_at`.

Steps:
1. Validate: allowlisted pool; tickLower < tickUpper; current price inside the range; size ≤ cap (e.g. $50k); horizon ∈ {1, 24}; stats less than 2h old. On failure → `REFUSE` with a reason, **before any payment is requested**.
2. Compute position liquidity `L` from amountUsd and the range at the current price (standard v3/v4 formulas, see LEARN.md).
3. `exp_fees = volume_in_range × (fee_pips/1e6) × L/(L_active+L) × (horizon/24)`
4. `exp_lvr = (sigma_daily² × L × sqrt(P) / 4) × lvr_ratio × (horizon/24)` (P in token1 per token0, with units consistent with L)
5. `net = exp_fees − exp_lvr`. Push threshold `T = max(0.5 bps × size, $0.01)`.
   - `net > T` → GO
   - `net < −T` → AVOID
   - else → REFUSE ("too close to call"), with no charge.
6. Return `{verdict, exp_fees_usd, exp_lvr_usd, net_usd, breakeven_volume_usd, max_profitable_size_usd, samples, reason}`. `breakeven_volume` = the volume at which exp_fees = exp_lvr.
7. `max_profitable_size_usd`: solve `V·f/(L_active+L) = σ²·√P·lvr_ratio/4` for L, giving `L_max = 4·V·f/(σ²·√P·lvr_ratio) − L_active`. Convert L_max to USD at the current price for the requested ticks. If L_max ≤ 0, return 0 with the reason "pool leaks at any size". Include it in QUOTE.

## Git rules (strict)

- **Never run `git commit`, `git push`, `git add`, `git reset`, `git rebase` or any command that changes git history or remotes.** The developer commits and pushes everything.
- After each step, stop and give the developer: (1) the list of files changed, (2) a suggested commit message in Conventional Commits style (e.g. `feat(hedera): add HCS submit + topic script`), and (3) how to verify the step.
- One step = one commit. Keep diffs small and focused.

## How to work in this repo

Each folder has its own `CLAUDE.md` describing its job, files, interfaces and exit check. **Work one build step (section 14) at a time, and stop after each exit check so the developer can verify it on HashScan.** Do not start the next step without confirmation.

## 8. Request flow (server)

1. `GET /verdict?...` → validate + compute (cheap). If REFUSE → HTTP 422 JSON, and write `REFUSE` to HCS (best effort). **No 402.**
2. Otherwise respond **402** with x402 payment requirements: 3¢ converted to tinybars at the current HBAR/USD rate. Store the rate used.
3. On the paid retry, the x402 middleware verifies settlement via the facilitator. **Only then** return the verdict.
4. Persist the quote (`status=OPEN`, payer account, paid tinybars, payment txId, verdict, inputs, created_at, settle_after = start + horizon).
5. Write to HCS: `SALE` and `QUOTE` (schemas below). Writing to HCS must not block the response for long: send it async with retry, and record the sequence number when done.
6. If the payer account is SELLER or SCOUT (builder-owned), mark `payer_type: "self_demo"`.

## 9. HCS message schemas (JSON, `v:1`, one topic)

```
SALE    {v,type:"SALE",quote_id,payer,payer_type:"external|self_demo",amount_tinybar,usd_cents,hbar_usd,payment_tx}
QUOTE   {v,type:"QUOTE",id,pool,chain:"base",tickLower,tickUpper,size_usd,start_ts,horizon_h,
         ref_src:"binance:ETHUSDT:1s",settle_sha,verdict,exp_fees_usd,exp_lvr_usd,net_usd,breakeven_volume_usd}
REFUSE  {v,type:"REFUSE",pool,reason}
COST    {v,type:"COST",category:"data_input|network_hcs|network_schedule|hosting",to,amount_tinybar,usd_cents,tx,note}
SETTLE_DUE {v,type:"SETTLE_DUE",window_start,window_end,quote_ids_hash}   # submitted by the scheduled transaction (§10.1)
SETTLE  {v,type:"SETTLE",quote_id,start_block,end_block,fees_usd,lvr_usd,net_usd,
         outcome:"CORRECT|WRONG|PUSH",bundle_sha256,bundle_path,settle_sha}
REFUND  {v,type:"REFUND",quote_id,to,amount_tinybar,tx}
DECISION{v,type:"DECISION",agent:"scout",pool,range,size_usd,paid:true|false,verdict,action:"enter|skip",reason}
PNL     {v,type:"PNL",period,received_usd,refunded_usd,open_usd,costs_usd,net_usd,
         settled,correct,wrong,push,cost_per_quote_usd,self_demo_received_usd}
```

PNL money fields are **external payers only** (definitions in §13); `self_demo_received_usd` is the only self-demo figure and is never added to them.

Keep each message under the HCS size limit (check the docs; chunk or trim if needed).

## 10. Settlement (engine/settle.py)

Runs by hand or in a loop every 5 minutes. Must be **idempotent**.

For each quote with `status=OPEN` and `now ≥ settle_after + 10min`:
1. Map [start_ts, start_ts + horizon] to Base block numbers. Fetch all PoolManager `Swap` events for the poolId in that range, plus the pool state at the start block. **Verify the Swap event ABI from Uniswap v4 source; do not guess.** It includes the pool id, amounts, sqrtPriceX96, liquidity, tick and fee.
2. Fetch the Binance ETHUSDT 1s close (`binance:ETHUSDT:1s`) at each swap's block timestamp. If any required price is missing → outcome `PUSH` with reason `ref_missing`.
3. Build the bundle `{quote, swaps, ref_prices, params, settle_sha}`, then compute `sha256` of its canonical JSON. Save to `bundles/<quote_id>.json`.
4. `replay.py` (pure): see LEARN.md "LVR engine". Returns `fees_usd, lvr_usd, net_usd`.
5. Outcome:
   - `|net| < T` → PUSH
   - net ≥ 0 → GO correct, AVOID wrong
   - net < 0 → AVOID correct, GO wrong
6. Write SETTLE to HCS. **If WRONG:** check the store **and** the Mirror Node for an existing REFUND for this quote_id. Only if none exists, send an HBAR refund of the exact tinybars paid, then write REFUND. Update status.
7. Test hook: env `FORCE_OUTCOME=WRONG` lets the developer prove the refund path once. Label that quote `self_demo` and mention it in the README.

### 10.1 Deadline lock (Hedera scheduled transaction)

The cron settlement above is the **primary mechanism**. The schedule only commits the deadline publicly, so nobody (including us) can quietly skip a window.

- **Window:** hourly, `[window_start, window_end)`. A quote belongs to the window that contains its `settle_after`. Since every horizon is ≥ 1h, all quotes in a window already exist when the window opens.
- **One `ScheduleCreate` per window**, created by `scripts/schedule_window.ts` at `window_start`, **without an admin key** (so it cannot be deleted).
- **Scheduled contents:** an HCS `ConsensusSubmitMessage` to `HCS_TOPIC_ID` with `SETTLE_DUE {window_start, window_end, quote_ids_hash}`.
  - `quote_ids_hash` = sha256 of the canonical JSON array of the window's quote IDs, sorted ascending.
- **`waitForExpiry = true`**, with the expiration time at `window_end + 10 min` (the same moment cron settlement becomes due). Check the exact SDK method names and the maximum expiry in the Hedera docs before writing code.
- **Fees:** log the ScheduleCreate fee, plus the fee of the scheduled submit when it executes, as `COST category:"network_schedule"` with the schedule ID / txId.
- Anyone can then check: every quote in a window has a SETTLE on the topic, and the window's SETTLE_DUE was published at the committed time.

## 11. Scout (src/scout/index.ts): the buyer agent

- Own account; budget cap (e.g. 2 HBAR); max 5 paid quotes per run.
- For each candidate (pool, range, size) from a small preset list:
  - **Is it worth buying?** If `size_usd × sigma_daily² / 8 × horizon/24` (rough risk) < 3¢ → skip buying, log `DECISION paid:false`.
  - Otherwise pay via the x402 client → read the verdict.
  - GO → action "enter" (simulated; log it). AVOID → "skip". REFUSE → "skip, no charge".
  - Log a `DECISION` to HCS with the reason.
- Print a readable live feed to the console (used in the demo video).
- **Also ship a stripped-down `buyer` script** that external volunteers run with their own account: one paid call, printing the verdict and HashScan link.

## 12. Paid input (src/input/buyInput.ts)

The seller must pay for at least one of its own inputs, as a **named purchase paid from the seller account** (named provider, named data item, provider account or URL).
- **Preferred:** call another team's x402 data endpoint (URL from env) and pay via the x402 client.
- **Fallback:** pay a named data or compute provider in HBAR from the seller account.

Either way, write `COST category:"data_input"` to HCS with the transaction ID, and put the provider name and what was bought in `note`. List the purchase by name in the README.

## 13. Economic rules (also in ECONOMICS.md)

- Price 3¢ (in HBAR at quote time). WRONG → refund 100% of what was paid. PUSH → no refund (disclosed). CORRECT → keep.
- Expected revenue per quote = 3¢ × (1 − wrong_rate) − cost per quote.
- One treasury rule: if `seller_balance < (open_quotes × paid_amount) + buffer` → REFUSE new quotes with reason `reserve`.
- P&L counts **external** payers only; `self_demo` is listed separately and never added in.

### 13.1 Books (PNL message and `scripts/pnl.ts`)

All built from the HCS topic via the Mirror Node. USD figures use the HBAR/USD rate recorded with each SALE or COST (a refund is valued at its SALE's rate).

| Field | Definition (external payers only) |
|---|---|
| `received` | Σ SALE amounts |
| `refunded` | Σ REFUND amounts |
| `open` | Σ SALE amounts for quotes with no SETTLE yet (pending, not counted in net) |
| `net` | **Settled only:** Σ SALE amounts of settled quotes − refunded − costs. This equals CORRECT + PUSH revenue − costs, because a WRONG sale's revenue is cancelled by its refund. |
| `costs` | Σ COST amounts, all categories, all quotes (including self_demo) |
| `cost_per_quote` | costs ÷ settled quotes (all settled quotes, external + self_demo, since costs are incurred for both) |

Also print counts (settled, correct, wrong, push, refused), the wrong rate, and a separate self_demo block (received, refunded, count).

### 13.2 Cost categories

| Category | What | Logged |
|---|---|---|
| `data_input` | the named data purchase from §12 | one COST per purchase, with txId |
| `network_hcs` | fees for the seller's HCS submits | aggregated (not one COST per message), from the fees the Mirror Node reports for the seller's submit transactions |
| `network_schedule` | ScheduleCreate + scheduled submit fees (§10.1) | one COST per window |
| `hosting` | server hosting | one COST per period; `tx` is null if paid off-chain, with the invoice noted in `note` |

## 14. Build order with exit checks

1. `scripts/create_topic.ts` + client setup → **topic ID printed, test message visible on HashScan.**
2. `transfer.ts` → **send 0.01 HBAR seller → scout, txId on HashScan.**
3. x402 server with a hardcoded verdict → **scout pays once; payment on HashScan; SALE + QUOTE on HCS.**
4. `verdict.ts` with real pools JSON (the developer supplies stats or runs `make_pool_stats.py`).
5. `settle.py` + refund, with a forced WRONG → **refund tx on HashScan, REFUND on HCS.**
5b. `scripts/schedule_window.ts` → **schedule ID on HashScan with no admin key; after expiry, SETTLE_DUE on HCS; COST network_schedule on HCS.**
6. Scout decision logic + DECISION messages; external `buyer` script.
7. `buyInput.ts` → **COST data_input on HCS with tx, provider named.**
8. `scripts/pnl.ts`, then README, ECONOMICS.md, SETTLEMENT_SPEC.md. Keep the backtest ("Why the verdicts are worth buying") and the live books ("The business") in separate README sections; never mix backtest numbers into revenue. Include HashScan links, the topic ID, account IDs, the external payers list and a prior-work disclosure ("the replay engine pre-existed; the agent, payments, settlement and ledger were built this week").

## 15. Non-negotiable rules

- Never reveal a verdict before payment is confirmed. Never charge on REFUSE.
- Never refund twice (check store + Mirror Node).
- Replay is deterministic: the same bundle gives the same result. No randomness, no wall-clock reads inside `replay.py`.
- Never commit private keys.
- Keep functions small; log every external call; fail loudly.

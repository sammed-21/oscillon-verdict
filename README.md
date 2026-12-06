# Oscillon Verdict: fee or leak?

> Before your agent adds liquidity, it pays 3¢ and gets **GO / AVOID**: will this Uniswap v4 position earn more in fees than it leaks to arbitrage (LVR)? If the verdict is wrong, the buyer is refunded in full automatically. Every quote, settlement, refund and cost is on Hedera HCS.

The verdict compares the fee rate vs the arbitrage-leak rate for this position over the horizon. It is not a price-direction call. 1h horizon is for the demo; the default is 24h.

_TODO: fill as you build._

## Live proof
- Seller agent account: `0.0.X` · [HashScan]()
- HCS ledger topic: `0.0.Y` · [HashScan]()
- External payers: (account IDs + who they are; self-demo calls listed separately)
- Data input purchased: (provider name, what was bought, COST txId · [HashScan]())

## How an agent calls it

- **Endpoint:** `GET <TODO: public URL>/verdict`
- **Price:** 3¢ per verdict, paid in HBAR via x402 (converted at the HBAR/USD rate recorded at quote time). Refused requests (HTTP 422) are never charged.

**Request**
```
GET /verdict?pool=<poolId>&tickLower=<int>&tickUpper=<int>&size_usd=10000&horizon_h=1
```

**402 response (payment required)**
```
TODO (step 3): paste the real 402 response captured from the server.
Its shape comes from the x402 package confirmed in the Blocky402 / Hedera docs.
```

**Paid response**
```json
{
  "quote_id": "TODO",
  "verdict": "GO | AVOID",
  "exp_fees_usd": "TODO",
  "exp_lvr_usd": "TODO",
  "net_usd": "TODO",
  "breakeven_volume_usd": "TODO",
  "max_profitable_size_usd": "TODO",
  "samples": 0,
  "reason": "TODO",
  "hashscan": "TODO"
}
```
_TODO (step 3): replace with a real captured response._

**x402 client (≈10 lines)**
```ts
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

const signer = createClientHederaSigner(accountId, PrivateKey.fromStringDer(key), { network: "hedera:testnet" });
const client = new x402Client()
  .register("hedera:*", new ExactHederaScheme(signer))
  .setSpendControls({ allowedAssets: [{ network: "hedera:testnet", asset: "0.0.0", maxAmountPerPayment: "100000000" }] });
const res = await wrapFetchWithPayment(fetch, client)(`${server}/verdict?pool=…&tickLower=…&tickUpper=…&size_usd=10000&horizon_h=1`);
```
Full script: `src/scout/buyer.ts`. `GET /pools` (free) lists the allowlisted pools with their current tick, so a client can build an in-range request.

## Why the verdicts are worth buying (30-day frozen replay)

Backtest only. **None of these numbers count as revenue.**

- Pools, period and frozen parameters: _TODO_
- Verdicts: GO / AVOID / REFUSE counts: _TODO_
- Wrong rate vs the naive baseline: _TODO_
- How to rerun: _TODO_

## The business (live HCS ledger)

Live figures only, read from the HCS topic by `scripts/pnl.ts`. External payers only; self-demo is listed separately.

| Received | Refunded | Open (pending) | Costs | Net (settled only) | Settled | Correct | Wrong | Push | Refused | Wrong rate | Cost per quote |
|---|---|---|---|---|---|---|---|---|---|---|---|

- **Net** = payments on settled quotes − refunds − costs (= CORRECT + PUSH revenue − costs).
- **Cost per quote** = total costs ÷ settled quotes.

**Costs by category**
| data_input | network_hcs | network_schedule | hosting |
|---|---|---|---|

**Self-demo (not revenue):** received _TODO_ · refunded _TODO_ · count _TODO_ (includes the forced-WRONG refund demo).

## Architecture
Buyer agent → x402 (Blocky402) → verdict (replay engine on Uniswap v4 data) → HCS QUOTE → settle after the horizon (replay vs Binance ETHUSDT 1s) → SETTLE → REFUND if wrong → P&L on HCS.

Each hourly settlement window is also locked in advance by a Hedera scheduled transaction with no admin key. At the deadline it publishes `SETTLE_DUE` to the topic. The cron settlement is the primary mechanism; the schedule just makes the deadline public and impossible to cancel.

## Economic model
See `ECONOMICS.md`.

## Settlement rule
See `SETTLEMENT_SPEC.md`.

## Setup

### Local
```
npm install
cp .env.example .env          # fill in values (see table below)
npm run topic                 # once: creates the HCS ledger topic → put the id in HCS_TOPIC_ID
npm test && npm run test:refuse
npm run server                # http://localhost:4021/health
```

### Settlement (run locally)
```bash
.venv/bin/python engine/settle.py --dry-run     # what would happen; previews quotes not due yet
.venv/bin/python engine/settle.py               # settle every quote whose horizon ended ≥ 10 min ago
```
Settlement reads the quotes from the HCS ledger, writes `bundles/<quote_id>.json`, publishes SETTLE, and refunds WRONG verdicts exactly once (checked locally, on the topic, and against the Mirror Node's transfers). Running it again does nothing.

**Refund demo (`FORCE_OUTCOME=WRONG`):** `FORCE_OUTCOME=WRONG .venv/bin/python engine/settle.py` scores one due **self_demo** (Scout-paid) quote WRONG to show the refund path on HashScan. It works once per topic, never on an external buyer's quote, and its SETTLE carries `"forced": true` with the real replay numbers, so nobody can mistake it for a real miss.

### Deploy the seller publicly (Railway, recommended)
Railway gives a persistent volume, which the server needs: `quotes.json` holds the open quotes that settlement refunds against.

1. Push this repo to GitHub.
2. railway.com → **New Project → Deploy from GitHub repo**. Railway detects Node and runs `npm ci` then `npm start`. No Dockerfile is needed.
3. **Variables**: set the variables marked "host" in the table below.
4. **Volume**: service → *Add Volume*, mount path `/data`, then set `DATA_DIR=/data`.
5. **Networking**: *Generate Domain*, giving `https://<name>.up.railway.app`.
6. Check `https://<name>.up.railway.app/health` from a phone. It should return `{"ok":true,...}`. Then check `/pools`.

**Render** works the same way: Web Service, build `npm ci`, start `npm start`. Its free instance has no persistent disk, so `quotes.json` is lost on every restart. Use a paid instance with a Disk mounted at `/data`.

**ngrok** (fallback only): `npm run server`, then `ngrok http 4021`. The URL lives as long as your laptop does.

**Pool stats on the host.** The server refuses quotes when `engine/pools/<poolId>.json` is older than 2 hours. Refresh with `.venv/bin/python engine/make_pool_stats.py` (about 3 minutes); the server reads the file on every request, so no restart is needed.

### Environment variables
| Variable | Host | Notes |
|---|---|---|
| `SELLER_ACCOUNT_ID` | ✅ | seller agent's testnet account (`0.0.x`) |
| `SELLER_PRIVATE_KEY` | ✅ secret | DER (`302e…`/`3030…`) or `0x` ECDSA hex; signs HCS messages and refunds |
| `SCOUT_ACCOUNT_ID` | ✅ | so Scout's payments are labelled `self_demo` (never revenue) |
| `HCS_TOPIC_ID` | ✅ | ledger topic from `npm run topic` |
| `X402_FACILITATOR_URL` | ✅ | `https://api.testnet.blocky402.com` |
| `POOL_IDS` | ✅ | comma-separated Uniswap v4 PoolIds (bytes32) |
| `PRICE_USD_CENTS` | ✅ | `3` |
| `HBAR_USD` | ✅ | fixed HBAR/USD rate (temporary, until a live source is chosen) |
| `DATA_DIR` | ✅ | `/data` (the mounted volume) |
| `HEDERA_NETWORK`, `MIRROR_URL`, `POOLS_DIR` | optional | defaults: `testnet`, public testnet mirror, `engine/pools` |
| `PORT` | no | set by the host |
| `SCOUT_PRIVATE_KEY` | **never** | only on the machine that runs Scout |

### Buy a verdict from your own account (external volunteers)
```
# 1. create a testnet account at https://portal.hedera.com (it comes with test HBAR)
git clone <this repo> && cd <repo> && npm install
BUYER_ACCOUNT_ID=0.0.xxxx BUYER_PRIVATE_KEY=<your key> VERDICT_URL=https://<server> npx tsx src/scout/buyer.ts
```
It makes one paid call (about 3¢ in testnet HBAR, capped at 1 HBAR) and prints the verdict and the HashScan link of your payment. Your key never leaves your machine.

## Prior-work disclosure
The swap-replay engine existed before this event. The agent, x402 payments, settlement, refunds, Scout and the HCS ledger were built during Agentic Markets.

## What's next
The 3¢ endpoint proves the rail. The business is per-pool measurement for issuers and vault curators: a screener across pools, a monthly per-pool report, and public calibration with every wrong day listed.

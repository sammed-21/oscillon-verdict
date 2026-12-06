// Seller agent: x402-paywalled GET /verdict.
// Run: npm run server
//
// Middleware order for GET /verdict (registration order = execution order):
//   1. gate      validate + compute the verdict, no payment involved. REFUSE → 422 (or 429)
//                and the request never reaches the paywall, so a refused request never sees a 402.
//   2. paywall   @x402/express paymentMiddleware: no/invalid payment → 402; valid → verify,
//                run the handler with output BUFFERED, settle via the facilitator, then flush.
//                If settlement fails the buffered verdict is discarded (read from the package source).
//   3. handler   returns the verdict the gate computed for THIS request (res.locals), no recompute.
// After settlement, onAfterSettle stores the OPEN quote first, then publishes SALE + QUOTE.
//
// x402 wiring follows the Blocky402 quickstart + hedera-skills x402-payments skill:
// x402ResourceServer(HTTPFacilitatorClient) + ExactHederaScheme on "hedera:testnet",
// asset "0.0.0" = native HBAR, amount in tinybars.
import express, { type NextFunction, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { HTTPFacilitatorClient, type HTTPTransportContext } from "@x402/core/server";
import type { AssetAmount, Network } from "@x402/core/types";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import { requireEnv, RESERVE_BUFFER_TINYBAR } from "../config.js";
import { refuse, submitBackground, type Verdict } from "../hedera/hcs.js";
import { accountBalance, displayTxId, hashscanTx } from "../hedera/mirror.js";
import { getHbarUsd, usdCentsToTinybars, type HbarUsdRate } from "../hedera/transfer.js";
import { publishQuote, retryPendingHcs } from "./ledger.js";
import { loadPoolStats, poolsDir } from "./pools.js";
import { createQuote, listQuotes, QUOTES_PATH, type QuoteNumbers, type QuoteRecord, type QuoteRequest } from "./store.js";
import { checkAgainstStats, checkReserve, parseVerdictQuery, RateLimiter } from "./validate.js";
import { computeVerdict, type PoolStats } from "./verdict.js";

const env = requireEnv([
  "SELLER_ACCOUNT_ID",
  "SCOUT_ACCOUNT_ID",
  "HCS_TOPIC_ID",
  "X402_FACILITATOR_URL",
  "PRICE_USD_CENTS",
  "HBAR_USD",
  "POOL_IDS",
  "MIRROR_URL",
  "PORT",
]);
const NETWORK: Network = "hedera:testnet";
const HBAR_ASSET = "0.0.0";
const PRICE_USD_CENTS = Number(env.PRICE_USD_CENTS);
const SELF_DEMO = new Set([env.SELLER_ACCOUNT_ID, env.SCOUT_ACCOUNT_ID]);
const POOL_IDS = env.POOL_IDS.split(",").map((p) => p.trim().toLowerCase()).filter(Boolean);
const RATE_LIMIT = { perWindow: 30, windowMs: 60_000 };

// ---- Price: cents → tinybars at a cached rate --------------------------------------
// The 402 challenge and the paid retry must produce identical requirements, so the rate
// is held for RATE_TTL_MS rather than re-read per request.
const RATE_TTL_MS = 5 * 60_000;
let cachedPrice: { rate: HbarUsdRate; tinybars: bigint; until: number } | undefined;

async function currentPrice(): Promise<{ rate: HbarUsdRate; tinybars: bigint }> {
  if (!cachedPrice || Date.now() > cachedPrice.until) {
    const rate = await getHbarUsd();
    const tinybars = usdCentsToTinybars(PRICE_USD_CENTS, rate.hbarUsd);
    cachedPrice = { rate, tinybars, until: Date.now() + RATE_TTL_MS };
    console.log(`[price] ${PRICE_USD_CENTS}¢ = ${tinybars} tinybar @ ${rate.hbarUsd} USD/HBAR (${rate.source})`);
  }
  return cachedPrice;
}

/** Rate that produced a given tinybar amount (for the SALE record). */
function rateFor(tinybars: bigint): HbarUsdRate | undefined {
  return cachedPrice && cachedPrice.tinybars === tinybars ? cachedPrice.rate : undefined;
}

// ---- Reserve: seller balance (Mirror Node, cached) vs refunds owed on OPEN quotes ----
const BALANCE_TTL_MS = 30_000;
let cachedBalance: { tinybar: bigint; at: number } | undefined;

async function reserveRefusal(): Promise<string | null> {
  try {
    if (!cachedBalance || Date.now() - cachedBalance.at > BALANCE_TTL_MS) {
      cachedBalance = { tinybar: await accountBalance(env.SELLER_ACCOUNT_ID), at: Date.now() };
    }
  } catch (err) {
    console.error(`[reserve] balance lookup failed: ${(err as Error).message}`);
    return "reserve: seller balance unavailable"; // fail closed: never sell without covering refunds
  }
  const open = await listQuotes((q) => q.status === "OPEN");
  const liability = open.reduce((sum, q) => sum + BigInt(q.paid_tinybar), 0n);
  return checkReserve(cachedBalance.tinybar, liability, RESERVE_BUFFER_TINYBAR);
}

// ---- Verdict body (what the buyer receives after paying) ----------------------------
interface VerdictBody extends QuoteNumbers {
  quote_id: string;
  verdict: Verdict;
  request: QuoteRequest;
  max_profitable_size_usd: string;
  push_threshold_usd: string;
  samples: number;
  reason: string;
  stats_snapshot: PoolStats;
}

const usd = (n: number): string => (Number.isFinite(n) ? n.toFixed(6) : String(n));

// ---- x402 resource server ----------------------------------------------------------
const facilitator = new HTTPFacilitatorClient({ url: env.X402_FACILITATOR_URL });
const resourceServer = new x402ResourceServer(facilitator).register(NETWORK, new ExactHederaScheme());

// Runs only after the facilitator reports a successful settlement.
// Order: persist the OPEN quote FIRST, then publish SALE + QUOTE to HCS in the background.
resourceServer.onAfterSettle(async (ctx) => {
  const payer = ctx.result.payer;
  const rawTx = ctx.result.transaction;
  const amount = BigInt(ctx.requirements.amount);
  let paymentTx = rawTx;
  try {
    paymentTx = displayTxId(rawTx);
  } catch {
    console.error(`[x402] unexpected transaction id format "${rawTx}"; storing as-is`);
  }
  console.log(`[x402] SETTLED payer=${payer} amount=${amount} tinybar tx=${paymentTx} ${hashscanTx(paymentTx)}`);
  if (!payer) console.error(`[x402] facilitator returned no payer for tx ${paymentTx}; recording "unknown"`);

  const transport = ctx.transportContext as HTTPTransportContext | undefined;
  let body: VerdictBody;
  try {
    body = JSON.parse(transport?.responseBody?.toString("utf8") ?? "") as VerdictBody;
  } catch {
    console.error(`[x402] MANUAL ACTION: settled tx=${paymentTx} but the verdict body is unreadable; no quote stored`);
    return;
  }

  const startTs = Math.floor(Date.now() / 1000);
  const rec: QuoteRecord = {
    id: body.quote_id,
    status: "OPEN",
    payer: payer ?? "unknown",
    payer_type: payer && SELF_DEMO.has(payer) ? "self_demo" : "external",
    paid_tinybar: amount.toString(),
    payment_tx: paymentTx,
    payment_tx_url: hashscanTx(paymentTx),
    hbar_usd: rateFor(amount)?.hbarUsd ?? "unknown",
    usd_cents: PRICE_USD_CENTS,
    verdict: body.verdict,
    numbers: {
      exp_fees_usd: body.exp_fees_usd,
      exp_lvr_usd: body.exp_lvr_usd,
      net_usd: body.net_usd,
      breakeven_volume_usd: body.breakeven_volume_usd,
    },
    max_profitable_size_usd: body.max_profitable_size_usd,
    reason: body.reason,
    request: body.request,
    stats_snapshot: body.stats_snapshot as unknown as Record<string, unknown>,
    settle_sha: process.env.SETTLE_GIT_SHA || process.env.RAILWAY_GIT_COMMIT_SHA || process.env.RENDER_GIT_COMMIT || "unset",
    start_ts: startTs,
    settle_after: startTs + body.request.horizon_h * 3600,
    created_at: new Date(startTs * 1000).toISOString(),
    sale_seq: null,
    quote_seq: null,
    hcs_pending: true,
    hcs_error: null,
  };

  try {
    await createQuote(rec);
  } catch (err) {
    // Payment is already settled, so still deliver the verdict, but shout.
    console.error(`[x402] MANUAL ACTION: settled tx=${paymentTx} but store write failed: ${(err as Error).message}`);
    return;
  }
  // Background: never delays the buyer's response; failures leave hcs_pending=true.
  void publishQuote(rec).catch((err: unknown) => console.error(`[ledger] ${rec.id}: ${(err as Error).message}`));
});

resourceServer.onSettleFailure(async (ctx) => {
  console.error(`[x402] settlement FAILED: ${ctx.error.message}`);
});

// ---- HTTP --------------------------------------------------------------------------
const app = express();
app.set("trust proxy", 1); // behind Render/Railway's proxy: real client IP for the rate limit, https in the 402 resource URL
const limiter = new RateLimiter(RATE_LIMIT.perWindow, RATE_LIMIT.windowMs);

app.get("/health", (_req, res) => {
  res.json({ ok: true, seller: env.SELLER_ACCOUNT_ID, topic: env.HCS_TOPIC_ID, paused: false, network: NETWORK });
});

// Free: what a buyer needs to build an in-range request. No verdict information.
app.get("/pools", async (_req, res) => {
  const out = await Promise.all(
    POOL_IDS.map(async (pool) => {
      const l = await loadPoolStats(pool);
      return l.ok
        ? {
            pool,
            pair: l.stats.pair,
            fee_pips: l.stats.fee_pips,
            tick_spacing: l.stats.tick_spacing,
            current_tick: l.stats.current_tick,
            price: l.stats.price,
            stats_updated_at: l.stats.stats_updated_at,
          }
        : { pool, unavailable: l.reason };
    }),
  );
  res.json(out);
});

interface Priced {
  body: Omit<VerdictBody, "quote_id">;
}

// 1) Gate: everything that can REFUSE happens here, before the paywall.
app.get("/verdict", async (req: Request, res: Response, next: NextFunction) => {
  const ip = req.ip ?? "unknown";
  if (!limiter.hit(ip, Date.now())) {
    res.status(429).json({ verdict: "REFUSE", reason: `rate_limited: max ${RATE_LIMIT.perWindow} requests/min` });
    return; // not written to HCS: the limiter exists to stop ledger spam
  }

  const refuseWith = (pool: string, reason: string) => {
    console.log(`[gate] REFUSE ${reason} (ip=${ip})`);
    res.status(422).json({ verdict: "REFUSE", reason, charged: false });
    void submitBackground(refuse({ pool: pool.slice(0, 66), reason: reason.slice(0, 300) }));
  };

  const q = req.query as Record<string, unknown>;
  const parsed = parseVerdictQuery(q, POOL_IDS);
  if (!parsed.ok) return refuseWith(typeof q.pool === "string" ? q.pool : "", parsed.reason);
  const r = parsed.value;

  const loaded = await loadPoolStats(r.pool);
  if (!loaded.ok) return refuseWith(r.pool, loaded.reason);

  const statsProblem = checkAgainstStats(loaded.stats, r, Date.now());
  if (statsProblem) return refuseWith(r.pool, statsProblem);

  const v = computeVerdict(loaded.stats, r);
  if (v.kind === "REFUSE") return refuseWith(r.pool, v.reason);

  const reserveProblem = await reserveRefusal();
  if (reserveProblem) return refuseWith(r.pool, reserveProblem);

  const priced: Priced = {
    body: {
      verdict: v.verdict,
      request: { pool: r.pool, tickLower: r.tickLower, tickUpper: r.tickUpper, size_usd: r.size_usd_str, horizon_h: r.horizon_h },
      exp_fees_usd: usd(v.exp_fees_usd),
      exp_lvr_usd: usd(v.exp_lvr_usd),
      net_usd: usd(v.net_usd),
      breakeven_volume_usd: usd(v.breakeven_volume_usd),
      max_profitable_size_usd: usd(v.max_profitable_size_usd),
      push_threshold_usd: usd(v.push_threshold_usd),
      samples: v.samples,
      reason: v.reason,
      stats_snapshot: loaded.stats,
    },
  };
  res.locals.priced = priced;
  next();
});

// 2) Paywall: only requests that passed the gate get here.
app.use(
  paymentMiddleware(
    {
      "GET /verdict": {
        accepts: {
          scheme: "exact",
          network: NETWORK,
          payTo: env.SELLER_ACCOUNT_ID,
          price: async (): Promise<AssetAmount> => ({
            asset: HBAR_ASSET,
            amount: (await currentPrice()).tinybars.toString(),
          }),
          maxTimeoutSeconds: 120,
        },
        description: "Oscillon Verdict: GO/AVOID on a Uniswap v4 LP position (fees vs LVR)",
        mimeType: "application/json",
      },
    },
    resourceServer,
  ),
);

// 3) Handler: reached only with a verified payment; output is held until settlement succeeds.
// Any 4xx/5xx here cancels settlement, so the buyer is not charged.
app.get("/verdict", (_req, res) => {
  const priced = res.locals.priced as Priced | undefined;
  if (!priced) {
    res.status(500).json({ error: "internal: verdict missing after gate" });
    return;
  }
  const body: VerdictBody = { quote_id: `q_${randomUUID()}`, ...priced.body };
  res.json(body);
});

app.listen(Number(env.PORT), () => {
  console.log(`[server] seller ${env.SELLER_ACCOUNT_ID} listening on http://localhost:${env.PORT}`);
  console.log(`[server] facilitator ${env.X402_FACILITATOR_URL} network ${NETWORK} asset ${HBAR_ASSET} (HBAR)`);
  console.log(`[server] pools ${POOL_IDS.length} allowlisted, stats from ${poolsDir()}`);
  console.log(`[server] quotes at ${QUOTES_PATH}`);
  retryPendingHcs().catch((err: unknown) => console.error(`[ledger] startup retry failed: ${(err as Error).message}`));
});

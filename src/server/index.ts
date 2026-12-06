// Seller agent: x402-paywalled GET /verdict (Step 3: HARDCODED verdict).
// Run: npm run server
//
// x402 wiring follows the Blocky402 quickstart + hedera-skills x402-payments skill:
//   @x402/express paymentMiddleware + x402ResourceServer(HTTPFacilitatorClient)
//   + ExactHederaScheme (server) on "hedera:testnet". Asset "0.0.0" = native HBAR, amount in tinybars.
//
// Ordering guarantee (read from @x402/express source): the middleware verifies the payment,
// runs our handler with its output BUFFERED, settles via the facilitator, and only then
// flushes the body. If settlement fails, the buffer is discarded and the client gets a 402.
// So the verdict never leaves before payment settles. SALE/QUOTE are written from the
// onAfterSettle hook, never from the handler.
import express from "express";
import { randomUUID } from "node:crypto";
import { HTTPFacilitatorClient, type HTTPTransportContext } from "@x402/core/server";
import type { AssetAmount, Network } from "@x402/core/types";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import { DEFAULT_HORIZON_HOURS, requireEnv } from "../config.js";
import { quote, sale, submitBackground, type Verdict } from "../hedera/hcs.js";
import { hashscanTx } from "../hedera/mirror.js";
import { getHbarUsd, usdCentsToTinybars, type HbarUsdRate } from "../hedera/transfer.js";

const env = requireEnv([
  "SELLER_ACCOUNT_ID",
  "SCOUT_ACCOUNT_ID",
  "HCS_TOPIC_ID",
  "X402_FACILITATOR_URL",
  "PRICE_USD_CENTS",
  "HBAR_USD",
  "PORT",
]);
const NETWORK: Network = "hedera:testnet";
const HBAR_ASSET = "0.0.0";
const PRICE_USD_CENTS = Number(env.PRICE_USD_CENTS);
const SELF_DEMO = new Set([env.SELLER_ACCOUNT_ID, env.SCOUT_ACCOUNT_ID]);

// ---- Price: cents → tinybars at a cached rate --------------------------------------
// The 402 challenge and the paid retry must produce identical requirements, so the rate
// is held for RATE_TTL_MS rather than re-read per request.
const RATE_TTL_MS = 5 * 60_000;
let cached: { rate: HbarUsdRate; tinybars: bigint; until: number } | undefined;

async function currentPrice(): Promise<{ rate: HbarUsdRate; tinybars: bigint }> {
  if (!cached || Date.now() > cached.until) {
    const rate = await getHbarUsd();
    const tinybars = usdCentsToTinybars(PRICE_USD_CENTS, rate.hbarUsd);
    cached = { rate, tinybars, until: Date.now() + RATE_TTL_MS };
    console.log(`[price] ${PRICE_USD_CENTS}¢ = ${tinybars} tinybar @ ${rate.hbarUsd} USD/HBAR (${rate.source})`);
  }
  return cached;
}

/** Rate that produced a given tinybar amount (for the SALE record). */
function rateFor(tinybars: bigint): HbarUsdRate | undefined {
  return cached && cached.tinybars === tinybars ? cached.rate : undefined;
}

// ---- x402 resource server ----------------------------------------------------------
const facilitator = new HTTPFacilitatorClient({ url: env.X402_FACILITATOR_URL });
const resourceServer = new x402ResourceServer(facilitator).register(NETWORK, new ExactHederaScheme());

interface VerdictBody {
  quote_id: string;
  verdict: Verdict;
  pool: string;
  tickLower: number;
  tickUpper: number;
  size_usd: string;
  horizon_h: number;
  exp_fees_usd: string;
  exp_lvr_usd: string;
  net_usd: string;
  breakeven_volume_usd: string;
}

// Runs only after the facilitator reports a successful settlement.
resourceServer.onAfterSettle(async (ctx) => {
  const payer = ctx.result.payer ?? "unknown";
  const tx = ctx.result.transaction;
  const amount = BigInt(ctx.requirements.amount);
  console.log(`[x402] SETTLED payer=${payer} amount=${amount} tinybar tx=${tx} ${hashscanTx(tx)}`);

  const transport = ctx.transportContext as HTTPTransportContext | undefined;
  let body: VerdictBody;
  try {
    body = JSON.parse(transport?.responseBody?.toString("utf8") ?? "") as VerdictBody;
  } catch {
    console.error(`[x402] settled tx=${tx} but could not read the verdict body; SALE/QUOTE not written`);
    return;
  }
  const rate = rateFor(amount);

  // Fire-and-forget so the HCS writes don't delay the buyer's response.
  void (async () => {
    await submitBackground(
      sale({
        quote_id: body.quote_id,
        payer,
        payer_type: SELF_DEMO.has(payer) ? "self_demo" : "external",
        amount_tinybar: amount,
        usd_cents: PRICE_USD_CENTS,
        hbar_usd: rate?.hbarUsd ?? "unknown",
        payment_tx: tx,
      }),
    );
    await submitBackground(
      quote({
        id: body.quote_id,
        pool: body.pool,
        chain: "base",
        tickLower: body.tickLower,
        tickUpper: body.tickUpper,
        size_usd: body.size_usd,
        start_ts: Math.floor(Date.now() / 1000),
        horizon_h: body.horizon_h,
        ref_src: "pyth:ETH/USD",
        settle_sha: process.env.SETTLE_GIT_SHA || "unset",
        verdict: body.verdict,
        exp_fees_usd: body.exp_fees_usd,
        exp_lvr_usd: body.exp_lvr_usd,
        net_usd: body.net_usd,
        breakeven_volume_usd: body.breakeven_volume_usd,
      }),
    );
  })();
});

resourceServer.onSettleFailure(async (ctx) => {
  console.error(`[x402] settlement FAILED: ${ctx.error.message}`);
});

// ---- HTTP --------------------------------------------------------------------------
const app = express();

app.get("/health", (_req, res) => {
  res.json({ ok: true, seller: env.SELLER_ACCOUNT_ID, topic: env.HCS_TOPIC_ID, paused: false, network: NETWORK });
});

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

// Reached only with a verified payment; output is held until settlement succeeds.
app.get("/verdict", (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const body: VerdictBody & { hardcoded: true } = {
    quote_id: `q_${randomUUID()}`,
    verdict: "GO",
    pool: q.pool ?? "0x" + "0".repeat(64),
    tickLower: Number(q.tickLower ?? -887220),
    tickUpper: Number(q.tickUpper ?? 887220),
    size_usd: q.size_usd ?? "10000",
    horizon_h: Number(q.horizon_h ?? DEFAULT_HORIZON_HOURS),
    exp_fees_usd: "1.00",
    exp_lvr_usd: "0.50",
    net_usd: "0.50",
    breakeven_volume_usd: "0",
    hardcoded: true, // TODO(step 4): replace with computeVerdict()
  };
  res.json(body);
});

app.listen(Number(env.PORT), () => {
  console.log(`[server] seller ${env.SELLER_ACCOUNT_ID} listening on http://localhost:${env.PORT}`);
  console.log(`[server] facilitator ${env.X402_FACILITATOR_URL} network ${NETWORK} asset ${HBAR_ASSET} (HBAR)`);
});

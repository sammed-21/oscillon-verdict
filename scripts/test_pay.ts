// Step-3 check: show the unpaid 402, then Scout pays once via the x402 client.
// Run (server running in another terminal): npx tsx scripts/test_pay.ts [full verdict url]
// Default URL: first POOL_IDS pool, ±50 tick spacings around its live current tick (GET /pools), $10k, 1h.
//
// Client pattern from the Blocky402 quickstart: x402Client + ExactHederaScheme(signer),
// HBAR explicitly allowed via setSpendControls, wrapFetchWithPayment, settlement read
// from the PAYMENT-RESPONSE header with x402HTTPClient.
import { wrapFetchWithPayment, x402Client, x402HTTPClient } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { requireEnv } from "../src/config.js";
import { parseKey } from "../src/hedera/client.js";
import { hashscanTx } from "../src/hedera/mirror.js";
import { getHbarUsd, usdCentsToTinybars } from "../src/hedera/transfer.js";

/** First allowlisted pool, range = LIVE current tick (from GET /pools) ± 50 tick spacings, $10k, 1h. */
async function defaultUrl(port: string, pool: string): Promise<string> {
  const pools = (await (await fetch(`http://localhost:${port}/pools`)).json()) as
    { pool: string; current_tick?: number; tick_spacing?: number; unavailable?: string }[];
  const p = pools.find((x) => x.pool === pool);
  if (!p || p.current_tick === undefined || p.tick_spacing === undefined) {
    throw new Error(`${pool}: ${p?.unavailable ?? "not listed by /pools"} (pass a full URL as the first argument instead)`);
  }
  const { current_tick, tick_spacing } = p;
  const mid = Math.floor(current_tick / tick_spacing) * tick_spacing;
  const q = new URLSearchParams({
    pool,
    tickLower: String(mid - 50 * tick_spacing),
    tickUpper: String(mid + 50 * tick_spacing),
    size_usd: "10000",
    horizon_h: "1",
  });
  return `http://localhost:${port}/verdict?${q}`;
}

async function main() {
  const e = requireEnv(["SCOUT_ACCOUNT_ID", "SCOUT_PRIVATE_KEY", "PRICE_USD_CENTS", "PORT", "POOL_IDS"]);
  const url = process.argv[2] ?? (await defaultUrl(e.PORT, e.POOL_IDS.split(",")[0]!.trim().toLowerCase()));
  console.log(`GET ${url}`);

  // 1) Unpaid request → expect 402 with payment requirements.
  const unpaid = await fetch(url);
  console.log(`unpaid GET → HTTP ${unpaid.status}`);
  if (unpaid.status !== 402) throw new Error(`expected 402, got ${unpaid.status}: ${await unpaid.text()}`);
  // (a 422 here means the gate refused: no payment is requested for refused quotes)

  // 2) Paid request from Scout. Cap = 2× the expected price, so a misconfigured server can't overcharge.
  const expected = usdCentsToTinybars(Number(e.PRICE_USD_CENTS), (await getHbarUsd()).hbarUsd);
  const cap = (expected * 2n).toString();
  const key = parseKey("SCOUT_PRIVATE_KEY", e.SCOUT_PRIVATE_KEY, PrivateKey);
  const signer = createClientHederaSigner(e.SCOUT_ACCOUNT_ID, key, { network: "hedera:testnet" });
  const client = new x402Client()
    .register("hedera:*", new ExactHederaScheme(signer))
    .setSpendControls({ allowedAssets: [{ network: "hedera:testnet", asset: "0.0.0", maxAmountPerPayment: cap }] });
  const payFetch = wrapFetchWithPayment(fetch, client);

  console.log(`scout ${e.SCOUT_ACCOUNT_ID} paying (expected ${expected} tinybar, cap ${cap})…`);
  const paid = await payFetch(url);
  const text = await paid.text();
  console.log(`paid GET → HTTP ${paid.status}`);
  if (!paid.ok) throw new Error(`paid request failed: ${text}`);

  const settle = new x402HTTPClient(client).getPaymentSettleResponse((n) => paid.headers.get(n));
  console.log(`\nverdict: ${text}`);
  console.log(`payment: success=${settle.success} payer=${settle.payer} tx=${settle.transaction}`);
  console.log(`  ${hashscanTx(settle.transaction)}`);
}

main().catch((err) => {
  console.error(`[test_pay] FAILED: ${(err as Error).message}`);
  process.exitCode = 1;
});

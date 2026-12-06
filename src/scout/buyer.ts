// Buy ONE Oscillon verdict from YOUR Hedera testnet account (x402, ~3¢ paid in testnet HBAR).
//   1. Create a testnet account at https://portal.hedera.com (ECDSA; it comes with test HBAR).
//   2. git clone <this repo> && cd <repo> && npm install
//   3. BUYER_ACCOUNT_ID=0.0.xxxx BUYER_PRIVATE_KEY=<DER or 0x hex key> VERDICT_URL=https://<server> npx tsx src/scout/buyer.ts
// Optional: POOL=<poolId> (default: first pool from /pools). Your key stays on your machine:
// it only signs the payment transfer locally.
import { wrapFetchWithPayment, x402Client, x402HTTPClient } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { parseKey } from "../hedera/client.js";
import { hashscanTx } from "../hedera/mirror.js";

const { BUYER_ACCOUNT_ID: id, BUYER_PRIVATE_KEY: rawKey, VERDICT_URL, POOL } = process.env;
const MAX_TINYBAR = "100000000"; // refuse to pay more than 1 HBAR for one verdict

async function main() {
  if (!id || !rawKey || !VERDICT_URL) throw new Error("set BUYER_ACCOUNT_ID, BUYER_PRIVATE_KEY and VERDICT_URL");
  const base = VERDICT_URL.replace(/\/+$/, "");

  // Build an in-range request: ±50 tick spacings around the pool's current tick, $10k, 1h horizon.
  const pools = (await (await fetch(`${base}/pools`)).json()) as Array<{ pool: string; pair?: string; current_tick?: number; tick_spacing?: number }>;
  const p = pools.find((x) => x.pool === POOL?.toLowerCase()) ?? pools.find((x) => x.current_tick !== undefined);
  if (!p || p.current_tick === undefined || !p.tick_spacing) throw new Error(`no usable pool at ${base}/pools`);
  const mid = Math.floor(p.current_tick / p.tick_spacing) * p.tick_spacing;
  const q = new URLSearchParams({ pool: p.pool, tickLower: String(mid - 50 * p.tick_spacing), tickUpper: String(mid + 50 * p.tick_spacing), size_usd: "10000", horizon_h: "1" });
  const url = `${base}/verdict?${q}`;

  const signer = createClientHederaSigner(id, parseKey("BUYER_PRIVATE_KEY", rawKey, PrivateKey), { network: "hedera:testnet" });
  const client = new x402Client()
    .register("hedera:*", new ExactHederaScheme(signer))
    .setSpendControls({ allowedAssets: [{ network: "hedera:testnet", asset: "0.0.0", maxAmountPerPayment: MAX_TINYBAR }] });

  console.log(`buyer ${id} → ${p.pair ?? p.pool} ${q.get("tickLower")}..${q.get("tickUpper")} $10k 1h`);
  const res = await wrapFetchWithPayment(fetch, client)(url);
  const body = (await res.json()) as Record<string, unknown>;
  if (res.status === 422) return console.log(`REFUSED (you were not charged): ${body.reason}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(body)}`);

  const settle = new x402HTTPClient(client).getPaymentSettleResponse((n) => res.headers.get(n));
  console.log(`\n${body.verdict}  ${body.reason}`);
  console.log(`exp fees $${body.exp_fees_usd}  exp LVR $${body.exp_lvr_usd}  net $${body.net_usd}  quote ${body.quote_id}`);
  console.log(`paid: ${hashscanTx(settle.transaction)}`);
  console.log("If the verdict turns out WRONG after the horizon, you are refunded in full automatically.");
}

main().catch((err) => {
  console.error(`buyer FAILED: ${(err as Error).message}`);
  process.exitCode = 1;
});

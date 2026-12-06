// The seller pays for its own named data input (SPEC.md §12, fallback path: HBAR transfer).
//
//   npm run input -- --to 0.0.PROVIDER --provider "<who>" --what "<what was bought>" [--cents 5] [--dry-run]
//
// 1. converts --cents (default 5) to tinybars at getHbarUsd(), rounding up
// 2. SELLER → provider transfer with memo "data_input: <what>" (≤ 100 bytes, Hedera memo limit)
// 3. COST {category:"data_input", to, amount_tinybar, usd_cents, tx, note} to HCS
// Prints both HashScan links. Each run is one purchase (no idempotency: run it once).
// The provider is never invented: --to, --provider and --what are required.
import { requireEnv } from "../config.js";
import { closeClients } from "../hedera/client.js";
import { cost, submit } from "../hedera/hcs.js";
import { displayTxId, hashscanTopic, hashscanTx } from "../hedera/mirror.js";
import { getHbarUsd, sendHbar, usdCentsToTinybars } from "../hedera/transfer.js";

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const { SELLER_ACCOUNT_ID, HCS_TOPIC_ID } = requireEnv(["SELLER_ACCOUNT_ID", "HCS_TOPIC_ID"]);
  const to = flag("to")?.trim();
  const provider = flag("provider")?.trim();
  const what = flag("what")?.trim();
  const cents = Number(flag("cents") ?? "5");
  const dryRun = process.argv.includes("--dry-run");

  if (!to || !/^0\.0\.\d+$/.test(to)) throw new Error('--to must be the provider\'s account, e.g. --to 0.0.12345');
  if (!provider || !what) throw new Error('--provider "<who>" and --what "<what was bought>" are required');
  if (to === SELLER_ACCOUNT_ID) throw new Error("--to is the seller itself; a purchase must pay someone else");
  if (!Number.isInteger(cents) || cents <= 0) throw new Error("--cents must be a positive integer");

  const memo = `data_input: ${what}`;
  const memoBytes = new TextEncoder().encode(memo).length;
  if (memoBytes > 100) throw new Error(`memo is ${memoBytes} bytes; shorten --what (Hedera memo limit is 100 bytes)`);
  const note = `${provider} (${to}): ${what}`.slice(0, 300);

  const rate = await getHbarUsd();
  const tinybars = usdCentsToTinybars(cents, rate.hbarUsd);
  console.log(`[input] buy "${what}" from ${provider} (${to}): ${cents}¢ = ${tinybars} tinybar @ ${rate.hbarUsd} USD/HBAR (${rate.source})`);
  console.log(`[input] memo "${memo}"`);
  if (dryRun) {
    console.log("[input] --dry-run: nothing sent");
    return;
  }

  const tx = displayTxId(await sendHbar(to, tinybars, memo));
  console.log(`[input] PAID ${hashscanTx(tx)}`);

  const msg = cost({ category: "data_input", to, amount_tinybar: tinybars, usd_cents: cents, tx, note });
  try {
    const res = await submit(msg);
    console.log(`[input] COST on HCS seq=${res.sequence}  ${hashscanTopic(HCS_TOPIC_ID)}`);
  } catch (err) {
    // The payment went out; do NOT rerun this script. Resubmit the COST message by hand.
    console.error(`[input] PAYMENT SENT but COST submit failed: ${(err as Error).message}`);
    console.error(`[input] resubmit this message: ${JSON.stringify(msg)}`);
    process.exitCode = 1;
  }
}

main()
  .catch((err: unknown) => {
    console.error(`[input] ${(err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => closeClients());

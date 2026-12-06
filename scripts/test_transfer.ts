// Step-2 check: send 0.01 HBAR seller → Scout, then read the ledger topic back.
// Run: npx tsx scripts/test_transfer.ts
import { requireEnv } from "../src/config.js";
import { closeClients } from "../src/hedera/client.js";
import { accountBalance, hashscanAccount, hashscanTx, topicMessages } from "../src/hedera/mirror.js";
import { sendHbar } from "../src/hedera/transfer.js";

const AMOUNT = 1_000_000n; // 0.01 HBAR

async function main() {
  const e = requireEnv(["SELLER_ACCOUNT_ID", "SCOUT_ACCOUNT_ID", "HCS_TOPIC_ID"]);

  console.log(`seller balance: ${await accountBalance(e.SELLER_ACCOUNT_ID)} tinybar`);
  const txId = await sendHbar(e.SCOUT_ACCOUNT_ID, AMOUNT, "oscillon step2 test transfer");
  console.log(`\nSent ${AMOUNT} tinybar → scout ${e.SCOUT_ACCOUNT_ID}`);
  console.log(`  tx:    ${hashscanTx(txId)}`);
  console.log(`  scout: ${hashscanAccount(e.SCOUT_ACCOUNT_ID)}`);

  const msgs = await topicMessages(e.HCS_TOPIC_ID);
  const tests = msgs.filter((m) => (m.data as { type?: unknown } | null)?.type === "TEST");
  console.log(`\nTopic ${e.HCS_TOPIC_ID}: ${msgs.length} message(s), ${tests.length} TEST`);
  for (const m of tests) console.log(`  #${m.sequence} @${m.consensusTimestamp} payer=${m.payer} ${m.raw}`);
  if (tests.length === 0) throw new Error("no TEST message found: run scripts/test_hcs.ts first");
}

main()
  .catch((err) => {
    console.error(`[test_transfer] FAILED: ${(err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(closeClients);

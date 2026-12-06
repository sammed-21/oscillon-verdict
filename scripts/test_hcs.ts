// Step-1 smoke test: submit {v:1,type:"TEST"} to HCS_TOPIC_ID.
// Run: npx tsx scripts/test_hcs.ts
import { requireEnv } from "../src/config.js";
import { closeClients } from "../src/hedera/client.js";
import { submit, test } from "../src/hedera/hcs.js";
import { hashscanTopic, hashscanTx } from "../src/hedera/mirror.js";

async function main() {
  const { HCS_TOPIC_ID } = requireEnv(["HCS_TOPIC_ID"]);
  const { sequence, txId } = await submit(test("step 1 smoke test"));
  console.log(`\nTEST message sequence #${sequence}`);
  console.log(`  topic: ${hashscanTopic(HCS_TOPIC_ID)}`);
  console.log(`  tx:    ${hashscanTx(txId)}`);
}

main()
  .catch((err) => {
    console.error(`[test_hcs] FAILED: ${(err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(closeClients);

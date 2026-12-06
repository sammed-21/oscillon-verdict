// Create the HCS ledger topic, owned by the seller.
// Run: npm run topic   then paste the printed id into .env as HCS_TOPIC_ID.
//
// adminKey = seller (lets us update the memo or delete the topic later).
// submitKey = seller: only the seller account can write to the ledger, so nobody
// can post fake SALE/REFUND entries.
import { TopicCreateTransaction } from "@hashgraph/sdk";
import { closeClients, sellerAccount } from "../src/hedera/client.js";
import { hashscanTopic, hashscanTx } from "../src/hedera/mirror.js";

const MEMO = "oscillon-verdict ledger v1";

async function main() {
  const seller = sellerAccount();
  console.log(`[topic] creating topic memo="${MEMO}" admin+submit key = seller ${seller.accountId}`);
  const response = await new TopicCreateTransaction()
    .setTopicMemo(MEMO)
    .setAdminKey(seller.publicKey)
    .setSubmitKey(seller.publicKey)
    .execute(seller.client);
  const receipt = await response.getReceipt(seller.client);
  const topicId = receipt.topicId?.toString();
  if (!topicId) throw new Error(`no topicId in receipt (status ${receipt.status})`);
  const txId = response.transactionId.toString();

  console.log(`\nTopic created: ${topicId}`);
  console.log(`  topic: ${hashscanTopic(topicId)}`);
  console.log(`  tx:    ${hashscanTx(txId)}`);
  console.log(`\nNext: add this line to .env, then run  npx tsx scripts/test_hcs.ts\n  HCS_TOPIC_ID=${topicId}`);
}

main()
  .catch((err) => {
    console.error(`[topic] FAILED: ${(err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(closeClients);

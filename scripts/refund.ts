// CLI used by engine/settle.py to refund a WRONG verdict. Idempotent by itself.
//
//   npx tsx scripts/refund.ts [--check] <quote_id> <to_account> <tinybar>
//
// Before sending, against the ledger topic and the Mirror Node:
//   1. the quote's SALE must exist, paid by <to_account>, for exactly <tinybar>;
//   2. no REFUND message for the quote may exist;
//   3. no SUCCESS transfer seller → <to_account> with the refund memo may exist
//      (catches a refund that went out before its REFUND message was written).
// If 2 or 3 finds one, nothing is sent and the existing tx is returned with already=true.
// --check: run 1–3 only and never send ({"already": false, "tx": null} if nothing found).
// stdout carries exactly one JSON line: {"already": bool, "tx": "<0.0.x@sss.nnn>" | null}.
// Logging goes to stderr. Exit codes: 0 ok; 2 failed BEFORE any transfer was attempted
// (safe to retry); 1 failed while or after sending (check HashScan before retrying).
import { requireEnv } from "../src/config.js";
import { closeClients } from "../src/hedera/client.js";
import { displayTxId, findRefundTransfer, refundMemo, topicMessages } from "../src/hedera/mirror.js";
import { sendHbar } from "../src/hedera/transfer.js";

console.log = console.error; // keep stdout for the result line only

class BeforeSend extends Error {}

const out = (already: boolean, tx: string | null) => process.stdout.write(JSON.stringify({ already, tx }) + "\n");

async function main() {
  const args = process.argv.slice(2);
  const checkOnly = args[0] === "--check";
  const [quoteId, to, tinybarStr] = checkOnly ? args.slice(1) : args;
  if (!quoteId || !to || !tinybarStr || !/^q_[0-9a-f-]{36}$/.test(quoteId) || !/^\d+\.\d+\.\d+$/.test(to) || !/^[1-9]\d*$/.test(tinybarStr)) {
    throw new BeforeSend("usage: tsx scripts/refund.ts [--check] <quote_id> <to_account> <tinybar>");
  }
  const tx = await findExisting(quoteId, to, tinybarStr).catch((err: unknown) => {
    throw err instanceof BeforeSend ? err : new BeforeSend((err as Error).message);
  });
  if (tx) return out(true, tx);
  if (checkOnly) return out(false, null);

  const sent = await sendHbar(to, BigInt(tinybarStr), refundMemo(quoteId));
  out(false, displayTxId(sent));
}

/** Checks 1–3. Returns the existing refund tx, or null when none exists. */
async function findExisting(quoteId: string, to: string, tinybarStr: string): Promise<string | null> {
  const { HCS_TOPIC_ID, SELLER_ACCOUNT_ID } = requireEnv(["HCS_TOPIC_ID", "SELLER_ACCOUNT_ID"]);
  const msgs = await topicMessages(HCS_TOPIC_ID);
  const data = msgs.map((m) => m.data as Record<string, unknown> | null);

  const sale = data.find((d) => d?.type === "SALE" && d.quote_id === quoteId);
  if (!sale) throw new BeforeSend(`[refund] no SALE on the topic for ${quoteId}; refusing`);
  if (sale.payer !== to || sale.amount_tinybar !== tinybarStr) {
    throw new BeforeSend(`[refund] SALE says payer ${String(sale.payer)} paid ${String(sale.amount_tinybar)} tinybar; ` +
      `asked to refund ${tinybarStr} to ${to}; refusing`);
  }

  const prior = data.find((d) => d?.type === "REFUND" && d.quote_id === quoteId);
  if (prior) {
    console.error(`[refund] ${quoteId} already has a REFUND message (tx ${String(prior.tx)}); not sending`);
    return displayTxId(String(prior.tx));
  }
  const sent = await findRefundTransfer(SELLER_ACCOUNT_ID, to, quoteId);
  if (sent) {
    console.error(`[refund] ${quoteId} refund transfer already on the Mirror Node (${sent}); not sending`);
    return sent;
  }
  return null;
}

main()
  .catch((err: unknown) => {
    console.error((err as Error).message);
    process.exitCode = err instanceof BeforeSend ? 2 : 1;
  })
  .finally(() => closeClients());

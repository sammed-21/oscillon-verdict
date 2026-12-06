// Writes a stored quote's SALE + QUOTE to HCS and records the sequence numbers in the store.
// Used right after settlement, and at startup for quotes left hcs_pending.
import { requireEnv } from "../config.js";
import { quote, sale, submitBackground, type QuoteMsg, type SaleMsg } from "../hedera/hcs.js";
import { topicMessages } from "../hedera/mirror.js";
import { listQuotes, updateQuote, type QuoteRecord } from "./store.js";

const saleMsg = (r: QuoteRecord): SaleMsg =>
  sale({
    quote_id: r.id,
    payer: r.payer,
    payer_type: r.payer_type,
    amount_tinybar: BigInt(r.paid_tinybar),
    usd_cents: r.usd_cents,
    hbar_usd: r.hbar_usd,
    payment_tx: r.payment_tx,
  });

const quoteMsg = (r: QuoteRecord): QuoteMsg =>
  quote({
    id: r.id,
    pool: r.request.pool,
    chain: "base",
    tickLower: r.request.tickLower,
    tickUpper: r.request.tickUpper,
    size_usd: r.request.size_usd,
    start_ts: r.start_ts,
    horizon_h: r.request.horizon_h,
    ref_src: "binance:ETHUSDT:1s",
    settle_sha: r.settle_sha,
    verdict: r.verdict,
    ...r.numbers,
  });

/**
 * Submit whichever of SALE / QUOTE is still missing for this quote. Never throws:
 * on failure the quote stays hcs_pending with the error recorded.
 */
export async function publishQuote(rec: QuoteRecord): Promise<QuoteRecord> {
  let r = rec;
  const errors: string[] = [];

  if (r.sale_seq == null) {
    const res = await submitBackground(saleMsg(r));
    if (res) r = await updateQuote(r.id, { sale_seq: Number(res.sequence) });
    else errors.push("SALE submit failed");
  }
  if (r.quote_seq == null) {
    const res = await submitBackground(quoteMsg(r));
    if (res) r = await updateQuote(r.id, { quote_seq: Number(res.sequence) });
    else errors.push("QUOTE submit failed");
  }

  const pending = r.sale_seq == null || r.quote_seq == null;
  r = await updateQuote(r.id, { hcs_pending: pending, hcs_error: errors.length ? errors.join("; ") : null });
  if (pending) console.error(`[ledger] ${r.id} still hcs_pending: ${r.hcs_error}`);
  else console.log(`[ledger] ${r.id} on HCS: SALE #${r.sale_seq}, QUOTE #${r.quote_seq}`);
  return r;
}

/**
 * Startup retry for hcs_pending quotes. A crash can land between a successful submit
 * and the store update, so first check the topic for a SALE/QUOTE already carrying this
 * quote id and adopt its sequence number instead of posting a duplicate.
 */
export async function retryPendingHcs(): Promise<void> {
  const pending = await listQuotes((q) => q.hcs_pending);
  if (pending.length === 0) return;
  console.log(`[ledger] ${pending.length} quote(s) hcs_pending, retrying`);

  const { HCS_TOPIC_ID } = requireEnv(["HCS_TOPIC_ID"]);
  const onTopic = await topicMessages(HCS_TOPIC_ID);
  const seqOf = (type: "SALE" | "QUOTE", id: string): number | null => {
    const hit = onTopic.find((m) => {
      const d = m.data as { type?: unknown; quote_id?: unknown; id?: unknown } | null;
      return d?.type === type && (type === "SALE" ? d.quote_id : d.id) === id;
    });
    return hit ? hit.sequence : null;
  };

  for (const q of pending) {
    const r = await updateQuote(q.id, {
      sale_seq: q.sale_seq ?? seqOf("SALE", q.id),
      quote_seq: q.quote_seq ?? seqOf("QUOTE", q.id),
    });
    await publishQuote(r);
  }
}

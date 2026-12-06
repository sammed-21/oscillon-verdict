// HCS ledger: typed message builders + submit() to HCS_TOPIC_ID with the seller client.
//
// Size limit: Hedera docs ("Submit a message") give 1024 bytes as the max HCS message
// size, and the SDK's CHUNK_SIZE is 1024. Bigger messages would be split into chunks,
// so we refuse anything over 1024 bytes. Each ledger entry is then one message with
// one sequence number.
import { ReceiptStatusError, TopicMessageSubmitTransaction, type TransactionResponse } from "@hashgraph/sdk";
import { requireEnv } from "../config.js";
import { sellerClient } from "./client.js";

export const HCS_MAX_BYTES = 1024;

// ---- Schemas (root CLAUDE.md §9) -------------------------------------------------
// Tinybar amounts are bigint in code and decimal strings on the wire (JSON has no bigint).
// USD amounts are decimal strings to avoid float loss.
type Usd = string;
export type Verdict = "GO" | "AVOID";
export type PayerType = "external" | "self_demo";

export interface SaleMsg { v: 1; type: "SALE"; quote_id: string; payer: string; payer_type: PayerType; amount_tinybar: string; usd_cents: number; hbar_usd: string; payment_tx: string }
export interface QuoteMsg { v: 1; type: "QUOTE"; id: string; pool: string; chain: "base"; tickLower: number; tickUpper: number; size_usd: Usd; start_ts: number; horizon_h: number; ref_src: "binance:ETHUSDT:1s"; settle_sha: string; verdict: Verdict; exp_fees_usd: Usd; exp_lvr_usd: Usd; net_usd: Usd; breakeven_volume_usd: Usd }
export interface RefuseMsg { v: 1; type: "REFUSE"; pool: string; reason: string }
export interface CostMsg { v: 1; type: "COST"; category: "data_input" | "network_hcs" | "network_schedule" | "hosting"; to: string; amount_tinybar: string; usd_cents: number; tx: string; note: string }
/** reason: why a PUSH (e.g. "ref_missing", "push_band"). forced: outcome set by FORCE_OUTCOME (refund demo); the numbers stay the real replay. */
export interface SettleMsg { v: 1; type: "SETTLE"; quote_id: string; start_block: number; end_block: number; fees_usd: Usd; lvr_usd: Usd; net_usd: Usd; outcome: "CORRECT" | "WRONG" | "PUSH"; bundle_sha256: string; bundle_path: string; settle_sha: string; reason?: string; forced?: true }
export interface RefundMsg { v: 1; type: "REFUND"; quote_id: string; to: string; amount_tinybar: string; tx: string }
export interface DecisionMsg { v: 1; type: "DECISION"; agent: "scout"; pool: string; range: [number, number]; size_usd: Usd; paid: boolean; verdict: Verdict | "REFUSE" | null; action: "enter" | "skip"; reason: string }
export interface PnlMsg { v: 1; type: "PNL"; period: string; external_revenue_usd: Usd; refunds_usd: Usd; costs_usd: Usd; net_usd: Usd; quotes: number; correct: number; wrong: number; push: number }
/** Step-1 smoke test only. */
export interface TestMsg { v: 1; type: "TEST"; note: string; ts: number }

export type HcsMessage = SaleMsg | QuoteMsg | RefuseMsg | CostMsg | SettleMsg | RefundMsg | DecisionMsg | PnlMsg | TestMsg;

type Body<T> = Omit<T, "v" | "type">;
type WithTinybar<T> = Omit<Body<T>, "amount_tinybar"> & { amount_tinybar: bigint };

export const sale = (b: WithTinybar<SaleMsg>): SaleMsg => ({ v: 1, type: "SALE", ...b, amount_tinybar: b.amount_tinybar.toString() });
export const quote = (b: Body<QuoteMsg>): QuoteMsg => ({ v: 1, type: "QUOTE", ...b });
export const refuse = (b: Body<RefuseMsg>): RefuseMsg => ({ v: 1, type: "REFUSE", ...b });
export const cost = (b: WithTinybar<CostMsg>): CostMsg => ({ v: 1, type: "COST", ...b, amount_tinybar: b.amount_tinybar.toString() });
export const settle = (b: Body<SettleMsg>): SettleMsg => ({ v: 1, type: "SETTLE", ...b });
export const refund = (b: WithTinybar<RefundMsg>): RefundMsg => ({ v: 1, type: "REFUND", ...b, amount_tinybar: b.amount_tinybar.toString() });
export const decision = (b: Body<DecisionMsg>): DecisionMsg => ({ v: 1, type: "DECISION", ...b });
export const pnl = (b: Body<PnlMsg>): PnlMsg => ({ v: 1, type: "PNL", ...b });
export const test = (note: string): TestMsg => ({ v: 1, type: "TEST", note, ts: Math.floor(Date.now() / 1000) });

// ---- Submit ----------------------------------------------------------------------
export interface SubmitResult { sequence: bigint; txId: string }

const RETRIES = 3;
const backoffMs = (attempt: number) => 500 * 2 ** attempt; // 500, 1000, 2000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Submit one ledger message. Retries up to 3 times with backoff and throws if all
 * attempts fail (scripts want loud failures). For the HTTP path use submitBackground().
 *
 * No duplicates: once a node has accepted the transaction, only the receipt query is
 * retried. The message is never submitted a second time.
 */
export async function submit(msg: HcsMessage): Promise<SubmitResult> {
  const { HCS_TOPIC_ID } = requireEnv(["HCS_TOPIC_ID"]);
  const bytes = new TextEncoder().encode(JSON.stringify(msg));
  if (bytes.length > HCS_MAX_BYTES) {
    throw new Error(`[hcs] ${msg.type} is ${bytes.length} bytes > ${HCS_MAX_BYTES} limit; trim it`);
  }
  const client = sellerClient();

  let response: TransactionResponse | undefined;
  for (let attempt = 0; !response; attempt++) {
    try {
      console.log(`[hcs] submit ${msg.type} (${bytes.length} B) → topic ${HCS_TOPIC_ID} (attempt ${attempt + 1})`);
      response = await new TopicMessageSubmitTransaction().setTopicId(HCS_TOPIC_ID).setMessage(bytes).execute(client);
    } catch (err) {
      if (attempt >= RETRIES) throw err;
      console.warn(`[hcs] submit ${msg.type} failed: ${(err as Error).message}; retrying`);
      await sleep(backoffMs(attempt));
    }
  }

  const txId = response.transactionId.toString();
  for (let attempt = 0; ; attempt++) {
    try {
      const receipt = await response.getReceipt(client);
      const seq = receipt.topicSequenceNumber;
      if (seq == null) throw new Error(`[hcs] receipt for ${txId} has no sequence number`);
      const sequence = BigInt(seq.toString());
      console.log(`[hcs] ${msg.type} ok seq=${sequence} tx=${txId}`);
      return { sequence, txId };
    } catch (err) {
      // A failed status in the receipt is final. Retrying cannot change it.
      if (err instanceof ReceiptStatusError || attempt >= RETRIES) throw err;
      console.warn(`[hcs] receipt ${txId} failed: ${(err as Error).message}; retrying`);
      await sleep(backoffMs(attempt));
    }
  }
}

/** Never rejects: logs a failure and resolves null. Use from the HTTP response path. */
export function submitBackground(msg: HcsMessage): Promise<SubmitResult | null> {
  return submit(msg).catch((err: unknown) => {
    console.error(`[hcs] GAVE UP on ${msg.type}: ${(err as Error).message}`);
    return null;
  });
}

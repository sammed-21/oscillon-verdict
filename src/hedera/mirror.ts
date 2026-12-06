// Mirror Node REST reads + HashScan links (testnet).
// Endpoints (Hedera REST API docs, response fields checked against the live testnet mirror):
//   GET /api/v1/topics/{id}/messages?sequencenumber=gt:N&limit=&order=asc
//       → {messages:[{sequence_number, consensus_timestamp, payer_account_id, message(base64)}], links:{next}}
//       note: sequencenumber=gt:0 is rejected (400), so the filter is only sent for N ≥ 1
//   GET /api/v1/accounts/{id}?transactions=false → {balance:{balance (tinybar), timestamp}}
import { requireEnv } from "../config.js";
import type { HcsMessage } from "./hcs.js";

const HASHSCAN = "https://hashscan.io/testnet";

/** SDK txId "0.0.123@1700000000.000000042" → HashScan/mirror form "0.0.123-1700000000-000000042". */
export function mirrorTxId(txId: string): string {
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(txId);
  return m ? `${m[1]}-${m[2]}-${m[3]!.padStart(9, "0")}` : txId;
}

/** Either form → "0.0.123@1700000000.000000042", the transaction ID as HashScan displays it. */
export function displayTxId(txId: string): string {
  const m = /^(\d+\.\d+\.\d+)[@-](\d+)[.-](\d+)$/.exec(txId.trim());
  if (!m) throw new Error(`[mirror] unrecognised transaction id "${txId}"`);
  return `${m[1]}@${m[2]}.${m[3]!.padStart(9, "0")}`;
}

export const hashscanTx =(txId: string): string => `${HASHSCAN}/transaction/${mirrorTxId(txId)}`;
export const hashscanTopic = (topicId: string): string => `${HASHSCAN}/topic/${topicId}`;
export const hashscanAccount = (accountId: string): string => `${HASHSCAN}/account/${accountId}`;

// ---- REST ------------------------------------------------------------------------
function mirrorBase(): string {
  return requireEnv(["MIRROR_URL"]).MIRROR_URL.replace(/\/+$/, "");
}

async function mirrorGet<T>(pathAndQuery: string): Promise<T> {
  const url = `${mirrorBase()}${pathAndQuery}`;
  console.log(`[mirror] GET ${url}`);
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`[mirror] ${res.status} ${res.statusText} for ${url}: ${await res.text()}`);
  return (await res.json()) as T;
}

interface RawTopicMessage {
  sequence_number: number;
  consensus_timestamp: string;
  payer_account_id: string;
  message: string; // base64
}

export interface TopicMessage {
  sequence: number;
  consensusTimestamp: string;
  payer: string;
  /** Parsed JSON, or null when the payload is not JSON. */
  data: HcsMessage | Record<string, unknown> | null;
  raw: string; // utf-8 decoded payload
}

function decode(m: RawTopicMessage): TopicMessage {
  const raw = Buffer.from(m.message, "base64").toString("utf8");
  let data: TopicMessage["data"] = null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object") data = parsed as TopicMessage["data"];
  } catch {
    // not JSON: keep raw
  }
  return { sequence: m.sequence_number, consensusTimestamp: m.consensus_timestamp, payer: m.payer_account_id, data, raw };
}

/** All messages on the topic (ascending), optionally only those with sequence > sinceSeq. Follows pagination. */
export async function topicMessages(topicId: string, sinceSeq?: number | bigint): Promise<TopicMessage[]> {
  const q = new URLSearchParams({ limit: "100", order: "asc" });
  if (sinceSeq !== undefined && BigInt(sinceSeq) >= 1n) q.set("sequencenumber", `gt:${sinceSeq}`);
  let next: string | null = `/api/v1/topics/${topicId}/messages?${q}`;
  const out: TopicMessage[] = [];
  while (next) {
    const page: { messages?: RawTopicMessage[]; links?: { next: string | null } } = await mirrorGet(next);
    for (const m of page.messages ?? []) out.push(decode(m));
    next = page.links?.next ?? null;
  }
  return out;
}

/** True if the ledger topic already has a REFUND for this quote (one half of the no-double-refund check). */
export async function findRefund(quoteId: string): Promise<boolean> {
  const { HCS_TOPIC_ID } = requireEnv(["HCS_TOPIC_ID"]);
  const msgs = await topicMessages(HCS_TOPIC_ID);
  return msgs.some((m) => {
    const d = m.data as { type?: unknown; quote_id?: unknown } | null;
    return d?.type === "REFUND" && d.quote_id === quoteId;
  });
}

/** Memo on every refund transfer. findRefundTransfer() matches on it, so keep it stable. */
export const refundMemo = (quoteId: string): string => `oscillon-verdict refund ${quoteId}`;

interface RawTransaction {
  transaction_id: string;
  result: string;
  memo_base64: string;
  transfers?: { account: string; amount: number }[];
}

/**
 * The refund transfer for this quote, if one already reached consensus: a SUCCESS
 * CRYPTOTRANSFER from `from` that credits `to` and carries refundMemo(quoteId).
 * Returns its txId as HashScan displays it, else null. (The other half of the
 * no-double-refund check: it catches a refund sent before its REFUND message.)
 */
export async function findRefundTransfer(from: string, to: string, quoteId: string): Promise<string | null> {
  const memo = refundMemo(quoteId);
  const q = new URLSearchParams({ "account.id": from, transactiontype: "CRYPTOTRANSFER", limit: "100", order: "desc" });
  let next: string | null = `/api/v1/transactions?${q}`;
  while (next) {
    const page: { transactions?: RawTransaction[]; links?: { next: string | null } } = await mirrorGet(next);
    for (const t of page.transactions ?? []) {
      if (t.result !== "SUCCESS") continue;
      if (Buffer.from(t.memo_base64 ?? "", "base64").toString("utf8") !== memo) continue;
      if ((t.transfers ?? []).some((x) => x.account === to && x.amount > 0)) return displayTxId(t.transaction_id);
    }
    next = page.links?.next ?? null;
  }
  return null;
}

/** Account balance in tinybars (as of the mirror's latest snapshot, a few seconds behind consensus). */
export async function accountBalance(accountId: string): Promise<bigint> {
  const acct: { balance?: { balance?: number } } = await mirrorGet(`/api/v1/accounts/${accountId}?transactions=false`);
  const b = acct.balance?.balance;
  if (typeof b !== "number") throw new Error(`[mirror] no balance for ${accountId}`);
  // JSON number: exact below 2^53 tinybar (~90M HBAR), far above our testnet balances.
  return BigInt(b);
}

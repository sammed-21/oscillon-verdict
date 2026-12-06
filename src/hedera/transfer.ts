// HBAR transfers from the seller (refunds, paid input) and the single USD↔tinybar helper.
import { Hbar, TransferTransaction } from "@hashgraph/sdk";
import { requireEnv, TINYBAR_PER_HBAR } from "../config.js";
import { sellerAccount } from "./client.js";

const MEMO_MAX_BYTES = 100; // Hedera transaction memo limit

/**
 * Send tinybars from the seller to `to`. Returns the SDK txId ("0.0.x@sss.nnn").
 * Never retried automatically: a retry could pay twice. Throws loudly on failure.
 */
export async function sendHbar(to: string, tinybars: bigint, memo: string): Promise<string> {
  if (tinybars <= 0n) throw new Error(`[transfer] amount must be > 0 tinybar, got ${tinybars}`);
  if (new TextEncoder().encode(memo).length > MEMO_MAX_BYTES) {
    throw new Error(`[transfer] memo over ${MEMO_MAX_BYTES} bytes: "${memo}"`);
  }
  const { client, accountId } = sellerAccount();
  console.log(`[transfer] ${accountId} → ${to}  ${tinybars} tinybar  memo="${memo}"`);
  const response = await new TransferTransaction()
    .addHbarTransfer(accountId, Hbar.fromTinybars((-tinybars).toString()))
    .addHbarTransfer(to, Hbar.fromTinybars(tinybars.toString()))
    .setTransactionMemo(memo)
    .execute(client);
  const txId = response.transactionId.toString();
  const receipt = await response.getReceipt(client); // throws ReceiptStatusError unless SUCCESS
  console.log(`[transfer] ${receipt.status.toString()} tx=${txId}`);
  return txId;
}

// ---- Pricing ---------------------------------------------------------------------
export interface HbarUsdRate {
  hbarUsd: string; // USD per 1 HBAR, decimal string
  source: string;
  at: string; // ISO time the rate was read
}

/**
 * TODO(price-source): returns a FIXED rate from .env (HBAR_USD) until the developer
 * picks a live source. Record the returned object with every conversion.
 */
export async function getHbarUsd(): Promise<HbarUsdRate> {
  const { HBAR_USD } = requireEnv(["HBAR_USD"]);
  return { hbarUsd: HBAR_USD, source: "env:HBAR_USD (fixed, TODO)", at: new Date().toISOString() };
}

/** Parse a positive decimal string into an exact fraction num/den (bigints). */
function parseDecimal(s: string): { num: bigint; den: bigint } {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s.trim());
  if (!m) throw new Error(`[transfer] bad decimal "${s}"`);
  const frac = m[2] ?? "";
  return { num: BigInt(m[1]! + frac), den: 10n ** BigInt(frac.length) };
}

/**
 * USD cents → tinybars at `hbarUsd` (USD per HBAR), with exact integer math.
 * tinybars = cents/100 / hbarUsd × 1e8, rounded UP so the seller never undercharges.
 */
export function usdCentsToTinybars(cents: number | bigint, hbarUsd: string): bigint {
  const c = BigInt(cents);
  if (c < 0n) throw new Error(`[transfer] negative cents ${cents}`);
  const { num, den } = parseDecimal(hbarUsd);
  if (num === 0n) throw new Error(`[transfer] hbarUsd must be > 0`);
  const numerator = c * TINYBAR_PER_HBAR * den;
  const denominator = 100n * num;
  return (numerator + denominator - 1n) / denominator;
}

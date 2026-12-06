// Quote store: $DATA_DIR/quotes.json (default data/), the source of truth for settlement (engine/settle.py reads it too).
//
// - Every write is atomic: write a temp file in the same directory, fsync, then rename over
//   quotes.json. A crash mid-write leaves the old file intact.
// - Every operation re-reads the file, so edits by settle.py are picked up, and operations
//   in this process are serialized by a promise queue (no lost updates within the server).
// - Tinybar amounts are decimal strings (JSON has no bigint).
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { requireEnv, ROOT } from "../config.js";
import type { PayerType, Verdict } from "../hedera/hcs.js";

export const QUOTES_PATH = resolve(ROOT, requireEnv(["DATA_DIR"]).DATA_DIR, "quotes.json");

export type QuoteStatus = "OPEN" | "SETTLED" | "REFUNDED";

export interface QuoteRequest {
  pool: string;
  tickLower: number;
  tickUpper: number;
  size_usd: string;
  horizon_h: number;
}

export interface QuoteNumbers {
  exp_fees_usd: string;
  exp_lvr_usd: string;
  net_usd: string;
  breakeven_volume_usd: string;
}

export interface QuoteRecord {
  id: string;
  status: QuoteStatus;
  payer: string; // Hedera account id of the buyer
  payer_type: PayerType;
  paid_tinybar: string;
  payment_tx: string; // "0.0.x@sss.nnnnnnnnn", as HashScan displays the transaction ID
  payment_tx_url: string;
  hbar_usd: string;
  usd_cents: number;
  verdict: Verdict;
  numbers: QuoteNumbers;
  max_profitable_size_usd: string;
  reason: string; // human summary returned to the buyer
  request: QuoteRequest;
  stats_snapshot: Record<string, unknown> | null;
  settle_sha: string;
  start_ts: number; // unix seconds (settlement time of the payment)
  settle_after: number; // start_ts + horizon_h * 3600
  created_at: string; // ISO
  // HCS ledger bookkeeping
  sale_seq: number | null;
  quote_seq: number | null;
  hcs_pending: boolean; // true until both SALE and QUOTE are on HCS
  hcs_error: string | null;
}

interface StoreFile {
  v: 1;
  quotes: QuoteRecord[];
}

// ---- File IO ---------------------------------------------------------------------
async function readStore(): Promise<StoreFile> {
  try {
    const parsed = JSON.parse(await readFile(QUOTES_PATH, "utf8")) as StoreFile;
    if (!Array.isArray(parsed.quotes)) throw new Error("missing quotes[]");
    return parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { v: 1, quotes: [] };
    throw new Error(`[store] cannot read ${QUOTES_PATH}: ${(err as Error).message}`);
  }
}

async function writeStore(data: StoreFile): Promise<void> {
  await mkdir(dirname(QUOTES_PATH), { recursive: true });
  const tmp = `${QUOTES_PATH}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fh = await open(tmp, "w");
  try {
    await fh.writeFile(JSON.stringify(data, null, 2) + "\n", "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, QUOTES_PATH);
}

// Serialize all store operations in this process.
let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

// ---- API -------------------------------------------------------------------------
export function createQuote(rec: QuoteRecord): Promise<QuoteRecord> {
  return exclusive(async () => {
    const data = await readStore();
    if (data.quotes.some((q) => q.id === rec.id)) throw new Error(`[store] duplicate quote id ${rec.id}`);
    data.quotes.push(rec);
    await writeStore(data);
    console.log(`[store] created ${rec.id} status=${rec.status} settle_after=${new Date(rec.settle_after * 1000).toISOString()}`);
    return rec;
  });
}

export function updateQuote(id: string, patch: Partial<Omit<QuoteRecord, "id">>): Promise<QuoteRecord> {
  return exclusive(async () => {
    const data = await readStore();
    const i = data.quotes.findIndex((q) => q.id === id);
    if (i < 0) throw new Error(`[store] unknown quote ${id}`);
    const next = { ...data.quotes[i]!, ...patch };
    data.quotes[i] = next;
    await writeStore(data);
    return next;
  });
}

export function getQuote(id: string): Promise<QuoteRecord | undefined> {
  return exclusive(async () => (await readStore()).quotes.find((q) => q.id === id));
}

export function listQuotes(filter?: (q: QuoteRecord) => boolean): Promise<QuoteRecord[]> {
  return exclusive(async () => {
    const all = (await readStore()).quotes;
    return filter ? all.filter(filter) : all;
  });
}

// Loads engine/pools/<poolId>.json (written by engine/make_pool_stats.py) and checks its shape.
// Never fills in missing values: a missing or malformed file means REFUSE.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { requireEnv, ROOT } from "../config.js";
import type { PoolStats } from "./verdict.js";

export const poolsDir = (): string => resolve(ROOT, requireEnv(["POOLS_DIR"]).POOLS_DIR);

const NUM_FIELDS = ["fee_pips", "tick_spacing", "current_tick", "token0_decimals", "token1_decimals", "samples", "window_days"] as const;
const STR_FIELDS = ["pool_id", "chain", "pair", "ref_src", "stats_updated_at"] as const;
const DEC_FIELDS = ["price", "active_liquidity", "sigma_daily", "volume_usd_daily_in_typical_range", "lvr_ratio"] as const;
const DEC_RE = /^\d+(\.\d+)?$/;

export type LoadResult = { ok: true; stats: PoolStats } | { ok: false; reason: string };

export async function loadPoolStats(poolId: string): Promise<LoadResult> {
  const path = resolve(poolsDir(), `${poolId}.json`);
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, reason: "no_stats: no stats file for this pool" };
    console.error(`[pools] ${path}: ${(err as Error).message}`);
    return { ok: false, reason: "stats_invalid: stats file unreadable" };
  }

  const bad: string[] = [];
  for (const k of NUM_FIELDS) if (!Number.isInteger(raw[k])) bad.push(k);
  for (const k of STR_FIELDS) if (typeof raw[k] !== "string") bad.push(k);
  for (const k of DEC_FIELDS) if (typeof raw[k] !== "string" || !DEC_RE.test(raw[k] as string)) bad.push(k);
  if (!bad.length) {
    if (String(raw.pool_id).toLowerCase() !== poolId) bad.push("pool_id (mismatch)");
    if (!/\/USDC?$/.test(String(raw.pair))) bad.push("pair (token1 must be the USD stablecoin)");
    if (!(Number(raw.lvr_ratio) > 0)) bad.push("lvr_ratio (must be > 0)");
    if (!(Number(raw.sigma_daily) > 0)) bad.push("sigma_daily (must be > 0)");
    if (!((raw.tick_spacing as number) > 0)) bad.push("tick_spacing (must be > 0)");
  }
  if (bad.length) {
    console.error(`[pools] ${path}: invalid fields: ${bad.join(", ")}`);
    return { ok: false, reason: `stats_invalid: ${bad.join(", ")}` };
  }
  return { ok: true, stats: raw as unknown as PoolStats };
}

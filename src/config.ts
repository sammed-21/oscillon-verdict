// Env loading + typed constants. Run `npx tsx src/config.ts` to check the .env.
//
// Early setup scripts run before every variable exists (e.g. create_topic.ts runs
// before HCS_TOPIC_ID is known), so there are two entry points:
//   requireEnv([...keys])  -> only the keys a script needs; throws listing ALL missing ones
//   loadConfig()           -> everything the server/scout need; throws listing ALL missing ones
import dotenv from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: resolve(ROOT, ".env"), quiet: true });

// ---- Business constants (not env) -------------------------------------------
export const SIZE_CAP_USD = 50_000;
export const HORIZONS = [1, 24] as const;
export type HorizonHours = (typeof HORIZONS)[number];
export const DEFAULT_HORIZON_HOURS: HorizonHours = 24;
export const STATS_MAX_AGE_MIN = 120;
/** Extra HBAR the seller keeps above open-quote refund liability (1 HBAR). */
export const RESERVE_BUFFER_TINYBAR = 100_000_000n;
export const TINYBAR_PER_HBAR = 100_000_000n;

// ---- Env ----------------------------------------------------------------------
const ACCOUNT_RE = /^0\.0\.\d+$/;
const POOL_ID_RE = /^0x[0-9a-fA-F]{64}$/; // Uniswap v4 PoolId = bytes32

type Check = (v: string) => string | null; // returns an error message or null

const isAccount: Check = (v) => (ACCOUNT_RE.test(v) ? null : "must look like 0.0.12345");
const isUrl: Check = (v) => {
  try {
    new URL(v);
    return null;
  } catch {
    return "must be a URL";
  }
};

const SPEC = {
  HEDERA_NETWORK: { def: "testnet", check: (v: string) => (v === "testnet" ? null : "only 'testnet' is allowed") },
  SELLER_ACCOUNT_ID: { check: isAccount },
  SELLER_PRIVATE_KEY: {},
  SCOUT_ACCOUNT_ID: { check: isAccount },
  SCOUT_PRIVATE_KEY: {},
  HCS_TOPIC_ID: { check: isAccount },
  MIRROR_URL: { def: "https://testnet.mirrornode.hedera.com", check: isUrl },
  X402_FACILITATOR_URL: { check: isUrl },
  PRICE_USD_CENTS: {
    def: "3",
    check: (v: string) => (/^[1-9]\d*$/.test(v) ? null : "must be a positive integer"),
  },
  POOLS_DIR: { def: "engine/pools" }, // relative to repo root (or absolute)
  DATA_DIR: { def: "data" }, // quotes.json lives here; point at a persistent volume when hosted
  PORT: { def: "4021", check: (v: string) => (/^\d{2,5}$/.test(v) ? null : "must be a port number") },
  // TODO(price-source): fixed HBAR/USD until the developer picks a live source.
  HBAR_USD: {
    check: (v: string) => (/^\d+(\.\d+)?$/.test(v) && Number(v) > 0 ? null : "must be a positive decimal, e.g. 0.17"),
  },
  POOL_IDS: {
    check: (v: string) => {
      const bad = splitList(v).filter((p) => !POOL_ID_RE.test(p));
      if (splitList(v).length === 0) return "must list at least one poolId";
      return bad.length ? `invalid poolId(s): ${bad.join(", ")}` : null;
    },
  },
} satisfies Record<string, { def?: string; check?: Check }>;

export type EnvKey = keyof typeof SPEC;
const ALL_KEYS = Object.keys(SPEC) as EnvKey[];

function splitList(v: string): string[] {
  return v.split(",").map((s) => s.trim()).filter(Boolean);
}

/** Read and validate the given keys. Throws one error listing every problem. */
export function requireEnv<K extends EnvKey>(keys: readonly K[]): Record<K, string> {
  const out = {} as Record<K, string>;
  const problems: string[] = [];
  for (const key of keys) {
    const spec: { def?: string; check?: Check } = SPEC[key];
    const raw = process.env[key]?.trim() || spec.def;
    if (!raw) {
      problems.push(`  - ${key}: missing`);
      continue;
    }
    const err = spec.check?.(raw);
    if (err) problems.push(`  - ${key}: ${err}`);
    else out[key] = raw;
  }
  if (problems.length) {
    throw new Error(
      `Config error (${problems.length}) — fix ${resolve(ROOT, ".env")} (see .env.example):\n${problems.join("\n")}`,
    );
  }
  return out;
}

export interface Config {
  network: "testnet";
  seller: { accountId: string; privateKey: string };
  scout: { accountId: string; privateKey: string };
  topicId: string;
  mirrorUrl: string;
  facilitatorUrl: string;
  priceUsdCents: number;
  poolIds: string[]; // lowercased
}

/** Validate every variable the server and Scout need. */
export function loadConfig(): Config {
  const e = requireEnv(ALL_KEYS);
  return {
    network: "testnet",
    seller: { accountId: e.SELLER_ACCOUNT_ID, privateKey: e.SELLER_PRIVATE_KEY },
    scout: { accountId: e.SCOUT_ACCOUNT_ID, privateKey: e.SCOUT_PRIVATE_KEY },
    topicId: e.HCS_TOPIC_ID,
    mirrorUrl: e.MIRROR_URL.replace(/\/+$/, ""),
    facilitatorUrl: e.X402_FACILITATOR_URL,
    priceUsdCents: Number(e.PRICE_USD_CENTS),
    poolIds: splitList(e.POOL_IDS).map((p) => p.toLowerCase()),
  };
}

// `npx tsx src/config.ts` -> validate everything and print a redacted summary.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const c = loadConfig();
    const redact = (k: string) => `<set, ${k.length} chars>`;
    console.log("Config OK:");
    console.log(
      JSON.stringify(
        {
          ...c,
          seller: { ...c.seller, privateKey: redact(c.seller.privateKey) },
          scout: { ...c.scout, privateKey: redact(c.scout.privateKey) },
          SIZE_CAP_USD,
          HORIZONS,
          STATS_MAX_AGE_MIN,
          RESERVE_BUFFER_TINYBAR: RESERVE_BUFFER_TINYBAR.toString(),
        },
        null,
        2,
      ),
    );
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
}

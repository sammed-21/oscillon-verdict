// Integration test: refused requests get 422 and NEVER a 402; a good request gets the 402.
// Run: npm run test:refuse
//
// Starts the real server as a child process with an isolated env:
//  - POOLS_DIR = temp dir with SYNTHETIC stats (fixtures.ts), not engine/pools/
//  - SELLER_ACCOUNT_ID = 0.0.2 (a public testnet account with a large balance) so the reserve
//    check passes; nothing is ever paid, because no request here completes a payment
//  - SELLER_PRIVATE_KEY empty → best-effort REFUSE writes to HCS fail locally (no network, no fees)
// Needs internet for the Mirror Node balance lookup and the Blocky402 /supported call.
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../src/config.js";
import { FIXTURE_ALIGNED_TICK as T, FIXTURE_POOL, syntheticStats } from "../src/server/fixtures.js";
import { computeVerdict } from "../src/server/verdict.js";

const PORT = 4800 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const STALE_POOL = "0x" + "cd".repeat(32);
const CLOSE_POOL = "0x" + "ef".repeat(32);
const OTHER_POOL = "0x" + "12".repeat(32);

async function main() {
  const now = Date.now();
  const dir = await mkdtemp(join(tmpdir(), "oscillon-pools-"));

  // Fixture pools: fresh/GO, stale, and one whose volume sits exactly at breakeven (too close).
  const good = syntheticStats(now);
  const go = computeVerdict(good, { pool: FIXTURE_POOL, tickLower: T - 500, tickUpper: T + 500, size_usd: 10_000, horizon_h: 1 });
  if (go.kind !== "VERDICT" || go.verdict !== "GO") throw new Error("fixture should be GO");
  await writeFile(join(dir, `${FIXTURE_POOL}.json`), JSON.stringify(good));
  await writeFile(join(dir, `${STALE_POOL}.json`), JSON.stringify({ ...good, pool_id: STALE_POOL, stats_updated_at: new Date(now - 3 * 3600_000).toISOString() }));
  await writeFile(join(dir, `${CLOSE_POOL}.json`), JSON.stringify({ ...good, pool_id: CLOSE_POOL, volume_usd_daily_in_typical_range: go.breakeven_volume_usd.toFixed(6) }));

  const server = spawn(resolve(ROOT, "node_modules/.bin/tsx"), ["src/server/index.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      POOLS_DIR: dir,
      POOL_IDS: [FIXTURE_POOL, STALE_POOL, CLOSE_POOL].join(","),
      SELLER_ACCOUNT_ID: "0.0.2",
      SELLER_PRIVATE_KEY: "",
      SCOUT_ACCOUNT_ID: "0.0.3",
      HCS_TOPIC_ID: "0.0.4",
      X402_FACILITATOR_URL: "https://api.testnet.blocky402.com",
      HBAR_USD: "0.17",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));

  let failures = 0;
  try {
    for (let i = 0; i < 40; i++) {
      if (await fetch(`${BASE}/health`).then((r) => r.ok, () => false)) break;
      await new Promise((r) => setTimeout(r, 250));
    }

    const url = (o: Record<string, string | number>) => {
      const p = { pool: FIXTURE_POOL, tickLower: T - 500, tickUpper: T + 500, size_usd: 10000, horizon_h: 1, ...o };
      return `${BASE}/verdict?${new URLSearchParams(Object.entries(p).map(([k, v]): [string, string] => [k, String(v)]))}`;
    };
    const cases: Array<[string, string, number, RegExp | null, Record<string, string>?]> = [
      ["horizon not in {1,24}", url({ horizon_h: 5 }), 422, /^bad_param: horizon/],
      ["pool not allowlisted", url({ pool: OTHER_POOL }), 422, /^pool_not_allowed/],
      ["size over cap", url({ size_usd: 60000 }), 422, /^size_cap/],
      ["tickLower >= tickUpper", url({ tickLower: T, tickUpper: T }), 422, /^bad_param/],
      ["price outside range", url({ tickLower: T + 100, tickUpper: T + 600 }), 422, /^out_of_range/],
      ["stale stats", url({ pool: STALE_POOL }), 422, /^stale_stats/],
      ["too close to call", url({ pool: CLOSE_POOL }), 422, /^too_close/],
      ["refused + fake payment header", url({ horizon_h: 5 }), 422, /^bad_param/, { "PAYMENT-SIGNATURE": "Zm9v" }],
      ["valid GO request → paywall", url({}), 402, null],
    ];

    for (const [name, u, want, reason, headers] of cases) {
      const res = await fetch(u, { headers });
      const body = (await res.json().catch(() => ({}))) as { reason?: string };
      const has402Header = res.headers.has("payment-required");
      const ok =
        res.status === want &&
        (want === 402 ? has402Header : !has402Header) &&
        (reason === null || reason.test(body.reason ?? ""));
      if (!ok) failures++;
      console.log(`${ok ? "PASS" : "FAIL"}  ${name}: HTTP ${res.status}${has402Header ? " +PAYMENT-REQUIRED" : ""}  ${body.reason ?? ""}`);
    }
  } finally {
    server.kill();
    await rm(dir, { recursive: true, force: true });
  }

  if (failures) {
    console.log(`\n--- server log ---\n${log}`);
    throw new Error(`${failures} case(s) failed`);
  }
  console.log("\nall cases passed: every refusal was a 422 with no payment challenge");
}

main().catch((err) => {
  console.error(`[test_refuse] FAILED: ${(err as Error).message}`);
  process.exitCode = 1;
});

// CLI used by engine/settle.py to write SETTLE / REFUND messages to the ledger topic.
//
//   npx tsx scripts/hcs_submit.ts '<json message>'
//
// Only SETTLE and REFUND are accepted, with their fields checked, then submitted through
// hcs.ts submit() (size limit, retries, no duplicate after a node accepted it).
// stdout carries exactly one JSON line: {"sequence": <n>, "txId": "<0.0.x@sss.nnn>"}.
// All logging goes to stderr. Exit code 1 on any failure.
import { submit, type HcsMessage } from "../src/hedera/hcs.js";
import { closeClients } from "../src/hedera/client.js";

console.log = console.error; // keep stdout for the result line only

const USD = /^-?\d+(\.\d+)?$/;
const SHA = /^[0-9a-f]{64}$/;
const ACCOUNT = /^\d+\.\d+\.\d+$/;
const TXID = /^\d+\.\d+\.\d+@\d+\.\d{9}$/;

function check(msg: Record<string, unknown>): string[] {
  const bad: string[] = [];
  const str = (k: string, re?: RegExp) => {
    if (typeof msg[k] !== "string" || (re && !re.test(msg[k] as string))) bad.push(k);
  };
  const int = (k: string) => {
    if (!Number.isInteger(msg[k])) bad.push(k);
  };
  if (msg.v !== 1) bad.push("v");
  if (msg.type === "SETTLE") {
    str("quote_id", /^q_[0-9a-f-]{36}$/);
    int("start_block");
    int("end_block");
    for (const k of ["fees_usd", "lvr_usd", "net_usd"]) str(k, USD);
    if (!["CORRECT", "WRONG", "PUSH"].includes(msg.outcome as string)) bad.push("outcome");
    str("bundle_sha256", SHA);
    str("bundle_path");
    str("settle_sha");
    if (msg.reason !== undefined) str("reason");
    if (msg.forced !== undefined && msg.forced !== true) bad.push("forced");
  } else if (msg.type === "REFUND") {
    str("quote_id", /^q_[0-9a-f-]{36}$/);
    str("to", ACCOUNT);
    str("amount_tinybar", /^[1-9]\d*$/);
    str("tx", TXID);
  } else {
    bad.push("type (only SETTLE or REFUND)");
  }
  return bad;
}

async function main() {
  const arg = process.argv[2];
  if (!arg) throw new Error("usage: tsx scripts/hcs_submit.ts '<json message>'");
  const msg = JSON.parse(arg) as Record<string, unknown>;
  const bad = check(msg);
  if (bad.length) throw new Error(`[hcs_submit] invalid ${String(msg.type)}: ${bad.join(", ")}`);
  const res = await submit(msg as unknown as HcsMessage);
  process.stdout.write(JSON.stringify({ sequence: Number(res.sequence), txId: res.txId }) + "\n");
}

main()
  .catch((err: unknown) => {
    console.error((err as Error).message);
    process.exitCode = 1;
  })
  .finally(() => closeClients());

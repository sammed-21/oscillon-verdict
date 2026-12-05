# src/hedera/: Hedera plumbing (build step 1–2)

Use `@hashgraph/sdk` (testnet). Check the official docs at https://docs.hedera.com/ for exact APIs. Don't guess method names.

## Files
- `client.ts`: `sellerClient()` and `scoutClient()` from env keys (testnet). Export the account IDs.
- `hcs.ts`
  - `submit(msg: object): Promise<{sequence: bigint, txId: string}>`: JSON.stringify, enforce the HCS message size limit (check the docs), submit to `HCS_TOPIC_ID` with the seller client, and return the sequence number from the receipt.
  - Typed builders for every message in root CLAUDE.md §9 (SALE, QUOTE, REFUSE, COST, SETTLE, REFUND, DECISION, PNL). All include `v:1` and `type`.
  - Retry 3 times with backoff; log a failure but never throw into the HTTP response path.
- `transfer.ts`
  - `sendHbar(to: string, tinybars: bigint, memo: string): Promise<string /*txId*/>` from the seller.
  - `usdCentsToTinybars(cents, hbarUsd)` and `getHbarUsd()`: one source, recorded with every use. Ask the developer which price source to use; Pyth HBAR/USD is preferred.
- `mirror.ts`: Mirror Node REST (`MIRROR_URL`).
  - `topicMessages(topicId, sinceSeq?)` → decoded JSON array
  - `findRefund(quoteId)` → boolean (scan topic messages of type REFUND)
  - `accountBalance(accountId)` → tinybars
  - `hashscanTx(txId)` / `hashscanTopic(topicId)` → URL strings for logs and README

## Exit check (step 1–2)
1. `scripts/create_topic.ts` prints a topic ID; one test message appears on HashScan.
2. `sendHbar(scout, 1_000_000n, "test")` returns a txId visible on HashScan.
3. `topicMessages()` reads the test message back.

Stop here and show the developer the links.

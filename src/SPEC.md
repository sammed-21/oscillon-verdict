# src/: TypeScript side (seller server, Scout buyer, Hedera utilities)

Read the root `CLAUDE.md` first. This folder holds everything that runs on Node.

## Files here
- `config.ts`: loads `.env` (dotenv) and exports typed constants:
  - `PRICE_USD_CENTS` (3)
  - `POOL_IDS` allowlist
  - `SIZE_CAP_USD` (50000)
  - `HORIZONS` ([1, 24])
  - `STATS_MAX_AGE_MIN` (120)
  - `RESERVE_BUFFER_TINYBAR`
  - account IDs and keys, topic ID, mirror URL, facilitator URL

  Fail fast with a clear message if any required variable is missing.

## Subfolders
- `hedera/`: SDK clients, HCS writes, HBAR transfers, Mirror Node reads
- `server/`: x402-paywalled `GET /verdict`
- `scout/`: the buyer agent + an external `buyer` script
- `input/`: the seller paying for its own input (COST)

## Conventions
- Run with `tsx`. ES modules. Strict TypeScript.
- Money is always **tinybars as bigint**. Convert USD ↔ tinybars in one helper only (`hedera/transfer.ts`), at an HBAR/USD rate recorded with every conversion.
- Every network call logs the request and result (account, txId, sequence number).
- No LLM calls anywhere.

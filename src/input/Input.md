# src/input/: the seller pays for its own input (build step 7)

The prize **requires** the agent to pay for at least one of its own inputs, visible on HashScan.

## File
- `buyInput.ts`
  - **Preferred:** call another team's x402 data endpoint (`INPUT_X402_URL` in env) using the x402 client, paying from the **seller** account. Save the response to `engine/inputs/<timestamp>.json` if the data is used.
  - **Fallback:** an HBAR transfer to a data/compute provider (`INPUT_PAYEE_ACCOUNT`, `INPUT_NOTE` in env).
  - Either way, submit `COST {category, to, amount_tinybar, usd_cents, tx, note}` to HCS.
  - The developer decides which to use. Ask before running. Never invent a provider.

## Exit check
One outgoing payment from the seller account on HashScan, plus one COST message on HCS that references its txId.

# scripts/: one-off setup helpers (build step 1)

- `create_topic.ts`: create the HCS topic with the seller account (set a memo like "oscillon-verdict ledger v1"), print the topic ID and HashScan link, and remind the developer to put it in `.env`.
- `create_accounts.ts` (optional): create the Scout account from the seller, fund it with 3 HBAR, and print the ID, the key (to the console once) and a HashScan link.
- `send_test_hbar.ts`: send small testnet HBAR to a volunteer's account ID (so they can run `buyer.ts`). Log it as a non-revenue transfer and never count it in P&L.
- `pnl.ts`: read the whole topic from the Mirror Node and print the books:
  - external revenue (SALE where payer_type=external)
  - refunds
  - costs
  - net
  - counts of correct / wrong / push / refuse
  - wrong rate

  Optionally submit a `PNL` message. This output goes in the README.

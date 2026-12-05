# bundles/: settlement evidence (committed to git)

One file per settled quote: `<quote_id>.json`, written by `engine/settle.py`.

Contents: `{quote, swaps, ref_prices, start_state, params, settle_sha, result}`.

- Its `sha256` (over canonical JSON: sorted keys, no whitespace) goes into the HCS `SETTLE` message as `bundle_sha256`.
- Anyone can rerun: `python engine/replay.py --bundle bundles/<id>.json` must reproduce `result` exactly.
- Never edit a bundle after its SETTLE is published.

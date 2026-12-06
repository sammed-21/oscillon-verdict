# Feedback for Uniswap: building on v4 data (Base)

From building Oscillon Verdict, an agent that replays every v4 `Swap` in a pool to measure fees vs LVR for a hypothetical LP position. We read only on-chain data: PoolManager logs and StateView calls on Base mainnet.

## What worked well
- **StateView.** `getSlot0(poolId)` and `getLiquidity(poolId)` gave us everything we needed per pool, including historical `eth_call` at a block on an archive RPC. Reading pool state by PoolId through one contract is simpler than per-pool contracts.
- **One Swap event for every pool.** The `Swap` event on the PoolManager has `id` indexed. Filtering `getLogs` on topic1 = PoolId returns exactly one pool's swaps. It carries `sqrtPriceX96`, `liquidity`, `tick` and `fee` after each swap, which is enough to replay a position exactly.

## Where we lost time
- **Finding a pool's PoolId.** Searching for "ETH/USDC on Base" in common explorers and aggregators gave us v3 pool addresses first; the first IDs we picked were v3. v4 pools have no address. We derived PoolIds ourselves as `keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks))` and checked them against StateView.
  - **Suggestion:** a documented lookup from PoolKey or token pair to PoolId, or a list of major pools' PoolIds per chain in the docs.
- **Native ETH as currency0.** With native ETH, `currency0 = address(0)` (it always sorts first), so ETH/USDC has token0 = ETH with 18 decimals. Native-ETH pools are separate from WETH pools, with separate liquidity. Easy to get wrong when coming from v3.
  - **Suggestion:** one paragraph and an example PoolKey for a native-ETH pool in the "find a pool" docs.
- **Swap amounts are signed from the swapper's side.** In the v4 `Swap` event, the token entering the pool has a *negative* amount. That's the reverse of what many v3-era tools assume. We caught it with a sign check in our replay.
  - **Suggestion:** state the sign convention in the event's NatSpec and docs, with a worked example.
- **The event `fee` includes the protocol fee.** Both Base pools we used had a non-zero protocol fee: packed `slot0.protocolFee` of 512125 on the 0.05% pool and 2048500 on the 0.30% pool, so 125 and 500 pips each way. The event's `fee` (625 and 3499) is the total swap fee. To count only what LPs earn, we had to read `protocolFee` from slot0, unpack the 12-bit halves per direction, and subtract.
  - **Suggestion:** emit the LP fee, or the protocol fee, in the event, or document the decomposition next to the event.
- **getLogs limits on public RPCs.** Base produces a block every 0.2 s (about 432k blocks a day), so 7 days is about 3M blocks.
  - The public `mainnet.base.org` endpoint returned HTTP 429 on `eth_getLogs`.
  - `base-rpc.publicnode.com` accepted 50k-block ranges, and its logs included `blockTimestamp`, which saved one `getBlock` call per swap.
  - **Suggestion:** a note in the v4 data docs on fetching history at this block rate (chunk sizes, `blockTimestamp`, which public endpoints allow `getLogs`). A swaps-by-PoolId endpoint in the official subgraph or API would also help.

## Numbers from our replay, for context
- Over the last 24 hours on the ETH/USDC 0.05% pool, a ±5% $10k position measured LVR at 0.69× the textbook formula σ²·L·√P/4.
- Over 7 days the ratio was 0.75 (0.05% pool) and 0.78 (0.30% pool).
- Fees for that position were consistently below LVR on these days. An LP tool that only shows APR from fees would miss that.

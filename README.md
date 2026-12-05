# Two Dollars, One Replay Bot

[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/imusic-487/two-dollars-one-replay-bot/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/imusic-487/two-dollars-one-replay-bot/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![competition](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

A launch-sniper bot for the [Two Dollars, One Replay](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b) bounty: it trades 10 SOL of paper money on a replay of pump.fun bonding-curve events (protocol `agent-fun/replay/v2`).

## Strategy

Most pump.fun launches dump within seconds, so buying every launch loses money. This bot only buys a launch when, in its first few slots:

- the creator's own buy in the creation slot is small (at most 1 SOL — a creator who buys a lot holds a lot of inventory to dump), and
- exactly two distinct non-creator wallets bought, with at least two trades and net inflow of at least 0.1 SOL over the last 10 slots (three-or-more-buyer launches are usually bundled clusters waiting to dump).

A coin that passes gets 0.1 SOL, plus one 0.05 SOL add once the price has risen 5% above the last buy (pyramid into strength only). A coin that passes everything except the creator-buy cap (creator bought 1–2.5 SOL) gets a small 0.01 SOL probe instead, keeping the distinct-mint count up while risking little.

Exits: take profit +15% over cost, stop loss −10%, at most 300 slots held, and an immediate exit when the creator sells while we hold. Positions are sold whole, one order each. No order is ever split.

Everything is a pure function of the `hello` handshake and the `batch` stream: no clock, no randomness, no I/O, no network — so the two graded executions produce byte-identical action logs. Orders decided on one batch fill 2 slots later (the slot latency the hello message reports).

## Layout

- `main.ts` — entrypoint: runs the strategy through the SDK shim.
- `strategy.ts` — the strategy (own work, written from scratch).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.

## Local grading (dev window)

Backtested with the kit's own sim engine (`baselines/pilot/momentum/tools/sim.ts` port) on the frozen dev window:

- Net PnL: **−0.024 SOL** (10 SOL bankroll)
- Fills: 224, distinct mints: 98, round trips: 98 (18 wins), max drawdown: 1.6%
- At 2x fees: −0.139 SOL. Without failed transactions: −0.024 SOL.
- Per-block trip PnL (SOL): −0.049 / −0.011 / +0.079 / −0.042 — the result leans on a few runners (top 3 coins +0.180 SOL); without them it would be worse. The dev window is a hard negative-sum environment for buyers (loose launch-sniping loses ~0.49 SOL, dip-buying ~4 SOL, momentum ~9 SOL); this bot's edge is mostly loss avoidance: tiny drawdown, small size, fast exits.

Run it yourself with the kit CLI:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver docker --bundle <transcripts.tar.gz>
```

## License

MIT — see [LICENSE](LICENSE).

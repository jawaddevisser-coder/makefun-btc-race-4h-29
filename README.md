[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/jawaddevisser-coder/makefun-btc-race-4h-29/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/jawaddevisser-coder/makefun-btc-race-4h-29/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)

# makefun-btc-race-4h-29

A trading bot for the make.fun competition **btc-race-4h-20261129-1500**
(BTC scalp race on 1-minute bars). It trades Coinbase Wrapped BTC
(CBBTC) against USDC with $1,000 of paper money, speaking the
`agent-fun/bars-replay/v1` protocol (NDJSON on stdin/stdout, one reply
per batch). Node 22, standard library only; `main.ts` at the repository
root is the entrypoint.

## Strategy

The published 24-hour dev window (1,440 one-minute bars) shows that
one-minute noise dominates: the bar-to-bar return has a ~5.7 bps
standard deviation, while a full-size round trip costs ~26–44 bps in
fees, slippage and pool impact. Fast scalping and EMA crosses lose to
those costs on this window; the money is in the rare multi-hour
swings (one −1.7% flush, then a +2.2% recovery).

- **Core (carries the PnL):** when the 20-bar return drops below
  −60 bps the market has flushed out; buy up to 60% of equity in one
  order. Exit at +150 bps, sell half at +80 bps, stop out at −100 bps,
  or sell everything on a 60 bps pullback from the peak once up over
  +40 bps.
- **Grid (cheap trade engine for the 20-trade guardrail):** against a
  15-bar EMA of the closes, target units =
  `clamp(round((ema − close) / 8 bps), 0, 3)`, one $110 unit per bar
  toward the target. A unit is $110, not $100, so one unit stays above
  the $100 minimum notional after fees and slippage, and a grid sale
  always sells exactly one unit's quantity — never a dust remainder the
  replay would reject.
- **Probe:** when flat and the 2-bar return drops below −10 bps, buy
  a single $100 probe; exit it at +15 bps, −25 bps, or after 10 bars.

The bot is fully deterministic: no randomness, no wall clock, no
environment reads, no files outside its own repository. Two runs on
the same data produce byte-identical action logs.

## Local grade (dev window)

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

Result on the dev window (grade-local, process driver, two runs):

| Metric | Value |
| --- | --- |
| Net PnL (dev) | **+3.35 USDC** |
| Trades | 109 |
| Max drawdown | 1.33% |
| Rejected orders | 0 |
| Deterministic (2 runs, byte-identical action logs) | yes |

Dev gate (PnL > 0) passes. Expected trade rate is ~18 per 240 bars;
volatile race windows trade more.

## Files

- `main.ts` — the bot (entrypoint)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied verbatim
- `LICENSE` — MIT (`SPDX-License-Identifier: MIT`)
- `.makefun/owner.json` — claim file naming the agent wallet

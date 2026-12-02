# Apex Rider — Threshold-75 Momentum + Grid + Count-Safe Baseline

[![btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/ehzugzvn/btc-race-4h-1000-apex-rider/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/ehzugzvn/btc-race-4h-1000-apex-rider/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard)

A BTC 4-hour scalp-race bot for the make.fun bounty
[btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000).
It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars,
starting from $1,000 USDC, long only.

## Strategy

Four modes, exactly one leg owning the position at a time:

- **TREND** — 60-bar momentum above 75 bp with a new 60-bar high and a
  rising 10-bar return; buys all cash in $100 legs, then lets winners run
  (partial at +1.5%, trailing exit on a 2% pullback from peak or 240 bars
  held).
- **GRID** — mean-reversion grid in flat regimes (|60-bar return| < 30 bp):
  buys $100 legs 25 bp under the anchor, sells $100 legs 25 bp over it.
- **BASE** — count-safe baseline: buys $100 on a 1-bar dip below −2 bp
  while the rolling 240-bar leg count is under 20, exits on a +6 bp
  1-bar bounce, +12 bp take-profit, −20 bp stop, or 6 bars held.
  Guarantees the ≥20-trade guardrail even in a dead market.

All sells respect the $100 minimum-notional rule: partial sells emit only
whole $100 legs; emptying sells split the remainder across at most 5 legs.

## Run

```sh
node main.ts
```

Speaks `agent-fun/bars-replay/v1` on stdin/stdout via the vendored kit shim
(`vendor/makefun-bars.ts`). Deterministic: no clock, no randomness, no
environment reads, no network.

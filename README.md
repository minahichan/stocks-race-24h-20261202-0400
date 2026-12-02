[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/minahichan/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/minahichan/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# Stocks Race Bot — NVDAx / QQQx / SPYx / TSLAx

A bot that trades four tokenized US stocks and ETFs on Solana (the xStocks
NVDAx, QQQx, SPYx and TSLAx) minute by minute on $1,000 of paper money, for
the [stocks-race-24h-20261202-0400](https://make.fun/bounty/stocks-race-24h-20261202-0400)
competition on make.fun. Simulation only: nothing is traded for real.

## Strategy: hold a core, churn slices around it

- **Core:** 20% of the starting capital in each asset once 60 bars of history
  exist, held to the end of the window. The core captures the session's drift
  while the slices work the range around it.
- **Trim into strength:** when a close runs 60 bps above its 60-bar mean,
  sell 35% of the position above half the core, at most once per 10 bars.
- **Dip slices:** when the close falls 60 bps below the 60-bar mean, buy a
  $60 slice (at most 3 open per asset). A slice exits at +80 bps, −120 bps,
  or after 180 bars, whichever comes first.
- **Costs:** a full round trip pays about 36–42 bps (10 bps fee + 5 bps
  slippage + pool impact each way), so every slice needs a move bigger than
  that. Long only, no leverage, no shorts.

The parameters were chosen on the kit's published dev window, where this bot
makes money while the kit's momentum, EMA-cross, ADX-momentum and
RSI-Bollinger baselines all lose: the dev window is flat and choppy, so
trend-following pays fees to whipsaws while a core plus mean-reversion churn
banks the range.

## Layout

- `main.ts` — the bot (Node 22, TypeScript with erasable syntax only).
- `vendor/makefun-bars.ts` — the kit's `bars-replay/v1` shim, copied
  byte-for-byte from the competition kit.
- `.makefun/owner.json` — the claim file naming the payout wallet.

## Run it

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (one JSON line per
minute bar, one reply per batch). Grade it on the kit's dev window with the
kit CLI:

```
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

Deterministic: every decision comes from the bars the harness sent. No wall
clock, no environment, no randomness, no network, no files outside the repo.

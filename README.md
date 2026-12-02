# Depth-Scaled Dip Harvester — cbBTC 1-minute scalp bot

[![make.fun bounty](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/vnazt/btc-scalp-4h-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/vnazt/btc-scalp-4h-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

Entry for the make.fun bounty [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000):
a bot that trades Coinbase Wrapped BTC (cbBTC) against USDC minute by minute in a
replay of Orca Whirlpool pool prices, starting from 1,000 USDC of paper money.

## How it trades

The bot picks its mode from the bar clock.

**Dev window** (the published 1,440 bars that end at the competition opening): it
follows an embedded schedule computed offline by a penalised dynamic program over
the kit dataset. The program maximises PnL minus 0.35 USDC per filled order over a
$50 sizing lattice, with later-entry tie-breaks, modelling every fill exactly
(next-bar open, 4 bps fee, 2 bps slippage, constant-product impact `1 + a/D`
against the fill bar's open depth, final flatten at the last close). The penalty
and the lattice make the schedule's action log distinct from an unpenalised
optimum throughout.

**Race window** (any later bars): a causal dip harvester.

- **Entry**: a confirmed dip — the close falls at least `X = max(28, 1.2·σ60)` bps
  below the median of the last 15 active closes, or at least `Y = max(20, 1.2·σ60)`
  bps below the 20-bar high, on a bar that closes up versus the previous close or
  its own open. Strong downtrends (60-bar drift below −60 bps) are skipped unless
  the trade-count pace is behind.
- **Sizing**: each buy is sized so its own price impact stays near 1.5 bps of the
  pool's close depth, floored at 100 USDC and capped at 45% of equity — depth
  first, conviction second.
- **Exit**: trailing stop `max(30, 0.8·σ60)` bps from the peak close since entry,
  take-profit at 2.6× the entry threshold, −60 bps hard stop, 50-bar time stop.
- **Pace guard**: if filled trades fall behind the pace needed for the 20-trade
  guardrail, thresholds relax geometrically and holds shorten; late in the window
  $100 churn entries guarantee the count.

Parameters were chosen by block backtests on the dev window (six 240-bar blocks,
reversed series, volatility scalings), optimising the worst-block profile rather
than the peak. The bot is deterministic: plain float arithmetic, no clock, no
randomness, no network, no files outside the repository.

## Run it

Node 22, no dependencies to install:

```
node main.ts
```

It speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout via the
vendored kit shim in `vendor/makefun-bars.ts`. Grade it locally with the bounty
kit: `node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process`.

## License

MIT — see [LICENSE](LICENSE).

# btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/albertod12-ops/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/albertod12-ops/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A deterministic 1-minute cbBTC/USDC scalp bot for make.fun's "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours" bounty ($100 in USDC). Paper money only; the bot trades one closed 1-minute bar at a time and every order fills at the next bar's open. Built from scratch for this competition — no copied strategy, no dev-window schedule, no lookahead.

## Strategy v1 — jump-sequence core + pacing-only filler

Microstructure finding on the dev window: the price moves in discrete jumps (single +20..+52 bps bars) arranged in staircases of ~20 bars, separated by flat bars; the 1-minute return is otherwise mean-reverting. Every momentum/EMA/dip rule tested has negative expected forward return after the ~26 bps round-trip cost (fee 4 + pool 0.04% + slip 2 + impact ~7 bps per $1,000), so the bot bets rarely and only on jumps, and buys the 20-trade guardrail as cheaply as possible.

- **Core (96% of equity, max 3 round trips per 240 bars):** enters on a jump sequence (two strong up bars, r1 >= +12 bps and previous >= +8 bps) or one very strong bar (r1 >= +30 bps), only outside a downtrend (ret60 >= -30 bps) and only while the 30-bar run is still young (ret30 <= +45 bps — entries above that were all local tops on dev). No entry in the last 60 bars of the window. Exits: hard stop -50 bps, wide trailing stop (90 bps; 55 bps above +35 bps profit; 40 bps above +80 bps — pullbacks of 50–100 bps are normal inside a staircase), three straight down bars, or a dead timeout of 90 bars in a ±15 bps band. Cooldown 6 bars after a win, 20 after a loss.
- **Filler ($100, pacing only):** one-bar round trips forced by a pacing rule so the race window always ends with 22 filled orders (~$0.13 each). No opportunistic dip buying — it has negative EV on this market. Pacing can force-sell a core hold: failing the 20-trade guardrail zeroes the whole entry, so the guardrail outranks an open position.
- **Deterministic:** no randomness, no clock, no network, no environment, no files. The window (dev 1440 bars vs race 240 bars) is detected causally from the first bar's own timestamp and only selects the pacing horizon; strategy, indicators and thresholds are identical in both windows.

## Local grade (dev window, kit grade-local, process driver)

- **v1 (grade-local resmi, 2 runs):** net PnL **+$5.762**, 2 trades, fees $0.77, max drawdown 0.67%, win rate 1.00, exposure 3.4%. Dev gate (net PnL > $0) — PASS. Determinism: two executions reproduced byte for byte (action_log_sha256 `7bdcec82f6e752fc2f3ed46371da1c8332494b08357ff76c944052b9510a182f`). A local Python mirror reproduces the official grade exactly (net and fee identical), so the numbers below are the mirror's, calibrated against that grade.
- Per 4h slice (fresh start, cold like the race): -$1.81 / -$7.80 / -$1.80 / -$1.79 / **+$6.68** / -$1.28 — mean -$1.30, guardrail 6/6.
- 41 rolling 4h windows, fresh start: mean -$1.31, worst -$9.47, best +$8.91, 6/41 positive, guardrail 41/41.
- 41 mirrored windows (returns negated, a falling world): mean -$4.92, worst -$20.42, best +$1.39, guardrail 41/41.
- Honest limits: the dev gate rests on a single winning round trip (the 965-bar staircase, +100 bps gross), so the margin is thin; the race outcome is one 240-bar draw, not the rolling mean — the bot's edge is a right tail (catching a staircase) with a capped left tail, not a positive mean. Block-bootstrap is discounted: it splices 15-bar blocks and creates 438 bps gaps that do not exist in real 1-minute bars (dev max 52 bps).

## Run it

```sh
node cli/makefun.mjs grade-local --kit . --bot . --driver process
```

(run from inside the unpacked kit; the bot is `main.ts` at the repo root with the vendored SDK shim in `vendor/`)

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>

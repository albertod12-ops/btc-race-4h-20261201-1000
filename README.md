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

## Strategy v2 (current, commit 5518ccd) — split-order core + adaptive exits

v2 keeps v1's jump-sequence core but fixes its three race-day weaknesses: (1) v1's single whole-order round trip yields only 2 fills, so a quiet race would burn ~$1.30 on 10 pacing filler RTs; (2) v1 is blind in the last 60 bars (US macro window); (3) a rejected buy could wedge `pendingBuyMode`. Changes, each validated by its own grade-local ablation:

- **Split-order core (up to 9 slices per side, one reply):** a core buy/sell is sent as slices of ~$101–$120 (buy divisor $101M, sell $102M, last slice = exact remainder). Step-0 grade-local test proved partial sells + multi-order replies count toward the 20-trade guardrail (6 fills, 0 rejected) at ~$0 extra cost. One core RT now yields ~18 fills; 2 RTs satisfy the quota with no pacing filler touching the core.
- **No-entry window opened to barsLeft >= 12** (was 60).
- **Signal: flat-separated jump cluster (t-2) + ATR-adaptive thresholds** (True-Range ATR-20, `JUMP1=clamp(1.6*atr,12,30)`, `JUMP_BIG=clamp(3.8*atr,28,65)`, `RET30_CAP=clamp(5.5*atr,45,95)`). Cluster at t-3 was tested and REJECTED (3 false breakouts on dev, -$10.16).
- **Exits: corrected ratchet** (peak >= +70 bps -> floor +24 bps; peak >= +110 bps -> trail max(40, 4*atr) bps from peak), **fast reversal** (one jumpDown <= -25 bps or cumulative -35 bps from peak, from hold bar 5) instead of "3 down bars", **2-stage dead timeout** (hold >= 30 & pnl < +10 -> exit; hold >= 75 & pnl <= +30 -> exit; pnl > +30 never times out), hard stop -50 bps.
- **Loss budget (rolling 240 bars):** core hibernates after 3 losing core RTs or -$35 cumulative realised core PnL; pacing filler is never hibernated, so the guardrail cannot fail because of it.
- **Pyramiding 60%+36% A/B-tested and REJECTED** (grade-local dev +$2.19 vs v2c +$5.30, -$3.11); code reset to v2c.

## Local grade v2c (dev window, kit grade-local, process driver — 3 runs, byte-identical)

- **v2c (grade-local resmi, 3 runs):** net PnL **+$5.302**, 36 trades (2 core RTs), fees $1.54, max drawdown 0.86%, win rate 0.50, 0 rejected, exposure 8.1%. Dev gate (net PnL > $0) — PASS. Determinism: three executions reproduced byte for byte (action_log_sha256 `15957d32b01755e33382ff4400aeacd243a552d4ce696261909183ac0fc2fc5c`). The local Python mirror now ports the engine's exact constant-product BigInt math, so it reproduces the official grade to the cent (v2c mirror full +$5.30, v2b +$5.76 = its grade-local, v1 +$5.76).
- Ablation chain (grade-local): v2a plumbing-only +$5.76 (18 fills, action log identical to v1's shape); v2b + corrected ratchet/reversal/timeout/loss-budget +$5.76 (action log byte-identical to v2a — the bar-965 exit is unchanged); v2c + ATR + cluster t-2 +$5.30 (2 RTs, 36 fills: buys seq 772 & 964, sells seq 842 & 1015).
- Per 4h slice (exact mirror): mean -$1.87, worst -$7.23, best +$1.85, 1/6 positive, guardrail 6/6.
- 41 rolling 4h windows (exact mirror): mean -$0.30, worst -$7.23, best +$8.26, 10/41 positive, guardrail 41/41.
- 41 mirrored windows (exact mirror): mean -$3.89, worst -$17.85, best +$4.87, 1/41 positive, guardrail 41/41.
- Extremes (exact mirror): flat total -$1.62, crash -10% -$2.13, pump +10% -$1.20 — all PASS (22 trades, DD <= 0.21%).
- v2c vs v1 (exact): rolling mean -$0.30 vs -$1.31, positive 10/41 vs 6/41, worst -$7.23 vs -$9.47; mirrored mean -$3.89 vs -$4.92, worst -$17.85 vs -$20.42, best +$4.87 vs +$1.39; dev +$5.30 vs +$5.76 (dev is a binary gate only — both pass with a wide margin). Original targets (rolling max >= +$15, positive >= 12/41, mirrored worst >= -$15, cold-start max >= +$12) were NOT met by any variant with exact economics — the dev window contains only one big staircase (bar 965) — but v2c is the best of the three on the race-relevant rolling metric, and Gemini 4 Neon High's final verdict (Q3, `gemini-v2-q3-answer.txt` in the workspace) is **YA — submit v2c as slot 2, as-is**.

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

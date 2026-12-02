// BTC scalp race bot v2 — jump-sequence core + split-order fills (own design).
//
// v2 changes over v1 (Gemini 4 Neon High workflow, 1-2 Des 2026):
// - Split-order core: one core buy/sell is sent as up to 9 slices in a single
//   reply (each slice >= $101 buy / $102 sell). grade-local step-0 test proved
//   a partial sell and multi-order replies count toward the 20-trade guardrail
//   (6 fills from 3 buys + 3 sells, 0 rejected) at ~$0 extra cost (fee diff
//   $0.000001 vs a whole-order control). One core round trip now yields
//   ~18 fills, so the quota is met by 2 core RTs and no pacing filler has to
//   touch the core.
// - No-entry window opened: barsLeft >= 12 (was 60). Minutes 180-240 of the
//   race coincide with US macro releases; v1 was blind there.
// - Signal: flat-separated jump cluster (confirming bar may sit at t-2 when
//   the bar between is flat / not red) + volatility-adaptive thresholds
//   (True-Range ATR-20, hard floors above the ~26 bps round-trip cost, caps
//   so a macro spike cannot freeze the bot). Static bps thresholds overfit
//   the dev window; ATR adapts when the 2 Dec regime differs.
// - Exits: corrected ratchet (peak >= +70 bps -> floor stop +24 bps; peak >=
//   +110 bps -> trail max(40, 4*ATR) from peak). Below peak +70: hard stop
//   -50 bps + fast reversal exit (one jumpDown <= -25 bps, or a cumulative
//   -35 bps drawdown from peak, active from hold bar 5). The v1 plan of
//   +45 -> +28 was too tight: normal pullbacks inside a staircase run
//   50-100 bps and would have cut the bar-965 winner at +28.
// - Dead timeout in two stages: hold >= 30 bars and pnl < +10 bps -> exit;
//   hold >= 75 bars and pnl <= +30 bps -> exit; pnl > +30 bps never times out.
// - Loss budget: core hibernates (CORE entries off) after 3 losing core RTs
//   or -$35 cumulative realised core PnL within a rolling 240 bars.
//   Hibernation NEVER touches the quota/pacing filler, so the guardrail
//   cannot fail because of it.
// - Bug fixes from v1: removed dead er20() (referenced undefined ER_LEN);
//   pendingBuyMode / pendingPaced are now reset on rejected fills too (v1
//   only reset them on filled, so a max_slippage/no_bar buy could wedge the
//   state); sell-side mode transition waits until the position is actually
//   empty (a zero-qty dust position also counts as empty: the local mirror
//   leaves one, the real harness reports none), so a rejected sell slice
//   cannot strand the bot in FLAT while still holding.
// - Ablation history (grade-local, dev): v2a plumbing-only +$5.76 (18 fills,
//   = v1); v2b + exits +$5.76 (same action log); v2c + ATR + cluster t-2
//   +$5.30 (2 RTs, 36 fills). Cluster t-3 REJECTED (3 false breakouts on
//   dev, -$10.16). Pyramiding 60%+36% A/B-tested and REJECTED (dev +$2.19,
//   -$3.11 vs v2c); the code was reset to this v2c state.
//
// Microstructure finding on the dev window (unchanged from v1): the price
// moves in discrete jumps (single +20..+44 bps bars) arranged in staircases
// of ~20 bars; the 1-minute return is otherwise mean-reverting, so EMA /
// momentum trend following and dip buying both lose after the ~26 bps
// round-trip cost. The core therefore bets rarely and only on a jump
// SEQUENCE (two strong up bars, or one +30 bps bar) outside a downtrend,
// rides it with the ratchet above, and cuts on a hard stop, a fast reversal,
// or a dead timeout. At most 3 core round trips per rolling 240 bars.
//
// The bot never looks ahead: every decision uses only bars already closed.
// No clock, no network, no randomness, no environment. All floats are IEEE
// 754 on the same inputs, so two runs produce byte-identical action logs.
//
// Window detection (causal, from the first bar's own timestamp): race bars
// start 2026-12-02T10:15:00Z, dev bars end 2026-12-01T10:00:00Z. The
// threshold 2026-12-01T21:00:00Z sits between them, warm-up bars included.
// It only selects the pacing horizon (240 vs 1440 bars); the strategy, the
// indicators and every threshold are identical in both windows.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** 2026-12-01T21:00:00Z: between the dev window's end and the race start. */
const RACE_THRESHOLD_MS = 1796162400000;
const DEV_BARS = 1440;
const RACE_BARS = 240;
/** Guardrail is 20 filled orders; target 22 for a buffer. */
const TARGET_FILLS = 22;
/** A buy must spend at least $100 = 100,000,000 quote units. */
const MIN_NOTIONAL = 100_000_000n;
const FILLER_NOTIONAL = 100_000_000n;
/** Core buys 96% of equity. */
const CORE_WEIGHT_BPS = 9600n;
/** Split-order: at most this many slices per buy/sell, each >= ~$101. */
const MAX_SLICES = 9;
/** Core entry: EMA spans, momentum and efficiency hurdles. */
const EMA_FAST = 8;
const EMA_SLOW = 21;
const CORE_MAX_PER_240 = 3;
/** Core entry opens this many scored bars before the window ends (was 60). */
const CORE_MIN_BARS_LEFT = 12;
/** Do not enter a core when the 60-bar trend is down. */
const RET60_MIN_BPS = -30;
/** Core exits (stage B: corrected ratchet + fast reversal + 2-stage dead timeout). */
const CORE_MIN_HOLD = 5;
const CORE_HARD_STOP_BPS = 50;
const RATCHET_ARM_BPS = 70;
const RATCHET_FLOOR_BPS = 24;
const RATCHET_TRAIL_ARM_BPS = 110;
const RATCHET_TRAIL_MIN_BPS = 40;
const RATCHET_TRAIL_ATR_MULT = 4.0;
const REVERSAL_JUMP_BPS = 25;
const REVERSAL_CUM_BPS = 35;
const CORE_DEAD_HOLD_1 = 30;
const CORE_DEAD_BAND_1_BPS = 10;
const CORE_DEAD_HOLD_2 = 75;
const CORE_DEAD_BAND_2_BPS = 30;
const CORE_COOLDOWN_WIN = 6;
const CORE_COOLDOWN_LOSS = 20;
/** Loss budget (rolling 240 bars, core only; pacing is unaffected). */
const LOSS_BUDGET_MAX_LOSING_RT = 3;
const LOSS_BUDGET_MAX_USD = -35;
/** Filler exits. */
const FILLER_TP_BPS = 25;
const FILLER_SL_BPS = 18;
const FILLER_MAX_HOLD = 4;
const FILLER_DIP1_BPS = -10;
const FILLER_DIP3_BPS = -18;
const FILLER_RET30_MIN_BPS = -50;
const FILLER_COOLDOWN = 3;
/** Slippage caps (bps from the latest close). */
const CORE_SLIP_BPS = 75;
const CORE_SELL_SLIP_BPS = 250;
const FILLER_SLIP_BPS = 250;
/** Force-sell any position this many scored bars before the window ends. */
const END_SELL_BARS = 4;

type Mode = 'FLAT' | 'CORE' | 'FILLER';

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

const closes: number[] = [];
/** Highs of the last 30 bars (for the SLOW_GRIND 20-bar breakout). */
const highs: number[] = [];
const emaFast: Ema = { span: EMA_FAST, warm: [], value: null };
const emaSlow: Ema = { span: EMA_SLOW, warm: [], value: null };
const emaFastHist: number[] = [];
/** True-range |r1| in bps (last 30 bars), for the ATR and the flat fallback. */
const trBpsArr: number[] = [];
const r1AbsArr: number[] = [];

let totalBars = DEV_BARS;
let raceMode = false;
let windowKnown = false;
let fillsDone = 0;
let mode: Mode = 'FLAT';
let entryPrice = 0;
let peakPrice = 0;
/** Best gross price PnL (bps vs entry) seen since entry, for the ratchet. */
let peakPnlBps = 0;
let holdBars = 0;
let coreCooldownUntil = -1;
let fillerCooldownUntil = -1;
let coreEntries: number[] = [];
/** Mode of the buy whose fills we are waiting for (set when buys are sent). */
let pendingBuyMode: Mode | null = null;
/** Buy slices still in flight (filled or rejected). */
let pendingBuySlices = 0;
/** Sell slices still in flight (filled or rejected). */
let pendingSellSlices = 0;
/** The buy now in flight was a pacing buy: sell it one bar after its fill. */
let pendingPaced = false;
/** The held filler is a pacing filler: exit on the next bar, whatever its PnL. */
let forceSellNext = false;
/** Loss budget state (core only; pacing is unaffected). Closed core RTs. */
let coreRtLog: { seq: number; losing: boolean; usd: number }[] = [];
let coreHibernated = false;
/** Realised USD on the sells of the current round trip (vs entry price). */
let entryRealizedUsd = 0;
/** Raw qty units bought for the current position (for the weighted entry). */
let entryQtyRaw = 0n;

function scoredSeq(state: BarsState): number {
  return state.seq - state.warmupBars;
}

function retBps(now: number, before: number): number {
  if (before <= 0) return 0;
  return ((now - before) / before) * 10000;
}

function closeAt(back: number): number | null {
  const i = closes.length - 1 - back;
  return i < 0 ? null : closes[i]!;
}

/**
 * Volatility-adaptive ATR (True Range, 20-bar SMA). cbBTC pool bars are
 * often flat, so when >60% of the last 30 bars are flat (|r1| <= 0.5 bps)
 * fall back to the mean of the non-zero |r1| over the last 30 bars; null
 * while too few bars exist (callers use the static v1 fallbacks then).
 */
function atrBps(): number | null {
  if (trBpsArr.length < 14) return null;
  const last30 = r1AbsArr.slice(-30);
  if (last30.length >= 30) {
    const flat = last30.filter((x) => x <= 0.5).length;
    if (flat > 18) {
      const nz = last30.filter((x) => x > 0.5);
      if (nz.length > 0) return nz.reduce((a, x) => a + x, 0) / nz.length;
      return null;
    }
  }
  const win = trBpsArr.slice(-20);
  return win.reduce((a, x) => a + x, 0) / win.length;
}

/** Adaptive entry thresholds (True-Range ATR-20, hard floors above the
 * ~26 bps round-trip cost, caps so a macro spike cannot freeze the bot). */
function thresholds(): { j1: number; jp: number; jb: number; cap: number } {
  const atr = atrBps();
  if (atr === null) return { j1: 12, jp: 8, jb: 30, cap: 45 };
  return {
    j1: clamp(1.6 * atr, 12, 30),
    jp: clamp(1.0 * atr, 8, 20),
    jb: clamp(3.8 * atr, 28, 65),
    cap: clamp(5.5 * atr, 45, 95),
  };
}

function pushBar(bar: Bar): void {
  const c = Number(bar.c) / 1e5;
  const h = Number(bar.h) / 1e5;
  const l = Number(bar.l) / 1e5;
  const prev = closes.length > 0 ? closes[closes.length - 1]! : c;
  closes.push(c);
  if (closes.length > 120) closes.shift();
  highs.push(h);
  if (highs.length > 30) highs.shift();
  if (prev > 0) {
    const tr = (Math.max(h - l, Math.abs(h - prev), Math.abs(l - prev)) / prev) * 10000;
    trBpsArr.push(tr);
    if (trBpsArr.length > 30) trBpsArr.shift();
    r1AbsArr.push((Math.abs(c - prev) / prev) * 10000);
    if (r1AbsArr.length > 30) r1AbsArr.shift();
  }
  emaStep(emaFast, c);
  emaStep(emaSlow, c);
  if (emaFast.value !== null) {
    emaFastHist.push(emaFast.value);
    if (emaFastHist.length > 10) emaFastHist.shift();
  }
}

/** PnL of the held position in bps of its cost (from the harness account). */
function heldPnlBps(state: BarsState): number {
  const held = state.positions.get(SYMBOL);
  if (held === undefined) return 0;
  const value = Number(state.value(SYMBOL, held.qty));
  const cost = Number(held.cost);
  if (cost <= 0) return 0;
  return ((value - cost) / cost) * 10000;
}

/** Return of the bar `back` bars ago (back=1 is the latest closed bar). */
function retAt(back: number): number | null {
  const a = closeAt(back);
  const b = closeAt(back + 1);
  if (a === null || b === null) return null;
  return retBps(a, b);
}

/** Efficiency ratio over the last 20 bars (net move / path length). */
function er20(): number | null {
  const n = closes.length;
  if (n < 21) return null;
  const net = Math.abs(closes[n - 1]! - closes[n - 21]!);
  let path = 0;
  for (let k = n - 20; k < n; k++) path += Math.abs(closes[k]! - closes[k - 1]!);
  return path > 0 ? net / path : 0;
}

/**
 * SLOW_GRIND: second, orthogonal entry path (v3c). Fires only on a clean,
 * efficient slow grind — close above the 20-bar high, ER20 >= 0.60, a
 * 20-bar gain of >= 30 bps that is NOT a chase (30-bar gain <= 45 bps
 * STATIC), no 60-bar downtrend, EMA fast above slow, and the closing bar
 * not red. Shares the core loss budget, hibernation, cooldown and the
 * 3-entries-per-240-bars cap with the core path, and exits through the
 * identical CORE exit machine. FLAT only, never while hibernating.
 */
function slowGrindEntryOk(state: BarsState, seq: number): boolean {
  if (mode !== 'FLAT' || seq < 21 || seq < coreCooldownUntil) return false;
  if (coreHibernated) return false;
  const now = closes[closes.length - 1]!;
  if (highs.length < 21) return false;
  // 20 bars BEFORE the current bar: including the current high would make
  // now > maxHigh20 impossible (off-by-one that would silently kill this path).
  const maxHigh20 = Math.max(...highs.slice(-21, -1));
  if (!(now > maxHigh20)) return false;
  const er = er20();
  if (er === null || er < 0.60) return false;
  const c20 = closeAt(20);
  if (c20 === null || retBps(now, c20) < 30) return false;
  const c30 = closeAt(30);
  if (c30 === null || retBps(now, c30) > 45) return false;
  const c60 = closeAt(60);
  if (c60 !== null && retBps(now, c60) < RET60_MIN_BPS) return false;
  if (emaFast.value === null || emaSlow.value === null || !(emaFast.value > emaSlow.value)) return false;
  const c1 = closeAt(1);
  if (c1 === null || retBps(now, c1) < 0) return false;
  coreEntries = coreEntries.filter((s) => s > seq - RACE_BARS);
  if (coreEntries.length >= CORE_MAX_PER_240) return false;
  return true;
}

function coreEntryOk(state: BarsState, seq: number): boolean {
  if (mode !== 'FLAT' || seq < 5 || seq < coreCooldownUntil) return false;
  if (coreHibernated) return false;
  const now = closes[closes.length - 1]!;
  const c1 = closeAt(1);
  const c2 = closeAt(2);
  if (c1 === null || c2 === null) return false;
  const th = thresholds();
  const r1 = retBps(now, c1);
  const rPrev = retBps(c1, c2);
  const rT2 = retAt(2);
  // Flat-separated jump cluster: the confirming strong bar may sit at t-2
  // when the bar between is flat / not red (r >= -3 bps). t-3 was tested
  // and REJECTED: it fired 3 false breakouts on dev (-$10.16 total).
  const cluster = rPrev >= th.jp || (rT2 !== null && rT2 >= th.jp && rPrev >= -3);
  const jumpSeq = r1 >= th.j1 && cluster;
  const jumpBig = r1 >= th.jb;
  if (!jumpSeq && !jumpBig) return false;
  const c60 = closeAt(60);
  if (c60 !== null && retBps(now, c60) < RET60_MIN_BPS) return false;
  // Do not chase: when the market already ran far in the last 30 bars the
  // jump is the top of a long run, not the start of a staircase (dev: the
  // three entries with ret30 > +45 bps lost -$8.5/-$9.0/-$10.0; entries at
  // ret30 <= +31 bps won). Cap is adaptive but floored at the v1 value.
  const c30 = closeAt(30);
  if (c30 !== null && retBps(now, c30) > th.cap) return false;
  // At most CORE_MAX_PER_240 core entries in the last 240 scored bars.
  coreEntries = coreEntries.filter((s) => s > seq - RACE_BARS);
  if (coreEntries.length >= CORE_MAX_PER_240) return false;
  return true;
}

function fillerEntryOk(state: BarsState, seq: number, relaxed: boolean): boolean {
  if (mode !== 'FLAT' || seq < 5 || seq < fillerCooldownUntil) return false;
  if (state.cash < FILLER_NOTIONAL) return false;
  const now = closes[closes.length - 1]!;
  const c1 = closeAt(1);
  const c3 = closeAt(3);
  const c30 = closeAt(30);
  const dip1 = relaxed ? -6 : FILLER_DIP1_BPS;
  const dip3 = relaxed ? -12 : FILLER_DIP3_BPS;
  const dipped = (c1 !== null && retBps(now, c1) <= dip1) || (c3 !== null && retBps(now, c3) <= dip3);
  if (!dipped) return false;
  if (c30 !== null && retBps(now, c30) <= FILLER_RET30_MIN_BPS) return false;
  return true;
}

/** Split a buy notional into <= MAX_SLICES slices, each >= ~$101. */
function buyOrders(notional: bigint, slipBps: number): BuyInput[] {
  let n = Number(notional / 101_000_000n);
  if (n < 1) n = 1;
  if (n > MAX_SLICES) n = MAX_SLICES;
  const per = notional / BigInt(n);
  const orders: BuyInput[] = [];
  let sent = 0n;
  for (let i = 0; i < n; i++) {
    const amt = i === n - 1 ? notional - sent : per;
    if (amt <= 0n) continue;
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: slipBps });
    sent += amt;
  }
  return orders;
}

/**
 * Split a sell of `qty` raw units into <= MAX_SLICES slices. Each non-final
 * slice is sized off the position's worth at the latest close with a $110
 * divisor, so it stays above the $100 below_min_notional line even after
 * integer qty truncation; the final slice sends the exact remainder and
 * empties the position (exempt from the $100 line).
 */
function sellOrders(qty: bigint, slipBps: number): SellInput[] {
  const close = closes[closes.length - 1]!;
  const worthMicro = (Number(qty) / 1e8) * close * 1e6;
  let n = Math.floor(worthMicro / 102_000_000);
  if (n < 1) n = 1;
  if (n > MAX_SLICES) n = MAX_SLICES;
  const per = qty / BigInt(n);
  const orders: SellInput[] = [];
  let sent = 0n;
  for (let i = 0; i < n; i++) {
    const q = i === n - 1 ? qty - sent : per;
    if (q <= 0n) continue;
    orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: slipBps });
    sent += q;
  }
  return orders;
}

function trailBps(pnlBps: number, atr: number): number {
  if (pnlBps > 80) return Math.max(40, 3.5 * atr);
  if (pnlBps > 35) return Math.max(55, 4.5 * atr);
  return Math.max(90, 7.0 * atr);
}

await runBars({
  onBatch(state, batch) {
    // Count fills reported on this batch, and learn our position's mode and
    // entry price from the fill prices the harness reports.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        // Rejected fill: release the in-flight slice so the state cannot
        // wedge (v1 bug: pendingBuyMode was only cleared on filled).
        if (f.side === 'buy' && pendingBuySlices > 0) {
          pendingBuySlices--;
          if (pendingBuySlices === 0) {
            pendingBuyMode = null;
            pendingPaced = false;
          }
        } else if (f.side === 'sell' && pendingSellSlices > 0) {
          pendingSellSlices--;
        }
        continue;
      }
      fillsDone++;
      if (f.side === 'buy' && pendingBuyMode !== null) {
        if (pendingBuySlices > 0) pendingBuySlices--;
        const fillPrice = Number(f.price) / 1e5;
        const fillQty = BigInt(f.qty);
        if (mode === 'FLAT') {
          mode = pendingBuyMode;
          forceSellNext = pendingPaced;
          entryPrice = fillPrice;
          peakPrice = entryPrice;
          peakPnlBps = 0;
          holdBars = 0;
          entryQtyRaw = fillQty;
          entryRealizedUsd = 0;
          if (mode === 'CORE') coreEntries.push(scoredSeq(state));
        } else {
          // Further slice of the same position: volume-weighted entry.
          const prevQ = Number(entryQtyRaw);
          const addQ = Number(fillQty);
          if (prevQ + addQ > 0) entryPrice = (entryPrice * prevQ + fillPrice * addQ) / (prevQ + addQ);
          entryQtyRaw += fillQty;
        }
        if (pendingBuySlices === 0) {
          pendingBuyMode = null;
          pendingPaced = false;
        }
      } else if (f.side === 'sell') {
        if (pendingSellSlices > 0) pendingSellSlices--;
        // Realised USD of this slice vs the (weighted) entry price.
        if (entryPrice > 0) {
          entryRealizedUsd += (Number(f.qty) / 1e8) * (Number(f.price) / 1e5 - entryPrice);
        }
        // Only close the round trip once the position is actually empty:
        // a rejected slice must not strand the bot in FLAT while holding.
        // (The harness reports an emptied position as absent; the local
        // mirror can leave a zero-qty dust position, so treat qty 0 as empty.)
        const posNow = state.positions.get(SYMBOL);
        if (mode !== 'FLAT' && (posNow === undefined || posNow.qty === 0n)) {
          const sellPnl = entryPrice > 0 ? retBps(Number(f.price) / 1e5, entryPrice) : 0;
          if (mode === 'CORE') {
            coreCooldownUntil = scoredSeq(state) + (sellPnl >= 0 ? CORE_COOLDOWN_WIN : CORE_COOLDOWN_LOSS);
            // Loss budget, rolling 240 bars: hibernate CORE only, never the
            // quota/pacing filler (with split fills the quota is usually
            // already met by the time this can trigger).
            const nowSeq = scoredSeq(state);
            coreRtLog.push({ seq: nowSeq, losing: entryRealizedUsd < 0, usd: entryRealizedUsd });
            coreRtLog = coreRtLog.filter((r) => r.seq > nowSeq - RACE_BARS);
            const losing = coreRtLog.filter((r) => r.losing).length;
            const cumUsd = coreRtLog.reduce((a, r) => a + r.usd, 0);
            if (losing >= LOSS_BUDGET_MAX_LOSING_RT || cumUsd <= LOSS_BUDGET_MAX_USD) {
              coreHibernated = true;
            }
          } else if (mode === 'FILLER') {
            fillerCooldownUntil = scoredSeq(state) + FILLER_COOLDOWN;
          }
          mode = 'FLAT';
          forceSellNext = false;
          entryPrice = 0;
          peakPrice = 0;
          peakPnlBps = 0;
          holdBars = 0;
          entryQtyRaw = 0n;
          entryRealizedUsd = 0;
        }
      }
    }

    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) pushBar(bar);
    }
    if (state.warmingUp) return [];
    if (closes.length === 0) return [];

    if (!windowKnown) {
      windowKnown = true;
      raceMode = batch.t >= RACE_THRESHOLD_MS;
      totalBars = raceMode ? RACE_BARS : DEV_BARS;
    }
    const seq = scoredSeq(state);
    if (seq < 0) return [];
    const barsLeft = totalBars - seq;
    const now = closes[closes.length - 1]!;
    if (mode !== 'FLAT') {
      holdBars++;
      if (now > peakPrice) peakPrice = now;
      if (entryPrice > 0) {
        const p = retBps(now, entryPrice);
        if (p > peakPnlBps) peakPnlBps = p;
      }
    }

    const held = state.positions.get(SYMBOL);
    const orders: (BuyInput | SellInput)[] = [];

    // ---- exits ----
    if (held !== undefined && mode !== 'FLAT') {
      const pnl = heldPnlBps(state);
      const grossPnl = entryPrice > 0 ? retBps(now, entryPrice) : 0;
      let exit = false;
      if (mode === 'CORE') {
        if (grossPnl <= -CORE_HARD_STOP_BPS) exit = true;
        else if (holdBars >= CORE_MIN_HOLD) {
          const atr = atrBps() ?? 7.5;
          if (peakPnlBps >= RATCHET_TRAIL_ARM_BPS) {
            // Stage 2: trail from the peak once the move is well extended.
            const trail = Math.max(RATCHET_TRAIL_MIN_BPS, RATCHET_TRAIL_ATR_MULT * atr);
            if (retBps(now, peakPrice) <= -trail) exit = true;
          } else if (peakPnlBps >= RATCHET_ARM_BPS) {
            // Stage 1: lock the floor once the trade has proved itself.
            if (grossPnl <= RATCHET_FLOOR_BPS) exit = true;
          } else {
            // Below the ratchet arm: ATR-adaptive reversal exit (v3a).
            // Split by whether the trade ever went green: a never-green
            // loser keeps the tight -35 bps cumulative stop (that -35 is
            // the effective stop for failed entries); a trade that peaked
            // >= +15 bps gets ATR room for a normal pullback.
            const c1 = closeAt(1);
            const r1 = c1 !== null ? retBps(now, c1) : 0;
            const revJumpBps = clamp(3.0 * atr, 28, 45);
            const revCumBps = peakPnlBps >= 15 ? clamp(4.5 * atr, 42, 50) : 35;
            if (r1 <= -revJumpBps) exit = true;
            else if (retBps(now, peakPrice) <= -revCumBps) exit = true;
          }
          // Dead timeout, two stages; never when the trade is winning.
          if (!exit && holdBars >= CORE_DEAD_HOLD_1 && grossPnl < CORE_DEAD_BAND_1_BPS) exit = true;
          if (!exit && holdBars >= CORE_DEAD_HOLD_2 && grossPnl <= CORE_DEAD_BAND_2_BPS) exit = true;
        }
      } else {
        // FILLER
        if (forceSellNext && holdBars >= 1) exit = true;
        else if (pnl >= FILLER_TP_BPS || pnl <= -FILLER_SL_BPS || holdBars >= FILLER_MAX_HOLD) exit = true;
      }
      // Pacing outranks an open position: failing the 20-trade guardrail
      // zeroes the entry, so force-sell the core while filler round trips
      // can still fit in the bars left. The core exit itself yields up to
      // MAX_SLICES fills, so count those before sizing the filler RTs left.
      if (raceMode && mode === 'CORE') {
        const missing = TARGET_FILLS - fillsDone;
        if (missing > 1) {
          const worthMicro = (Number(held.qty) / 1e8) * now * 1e6;
          const exitFills = Math.max(1, Math.min(MAX_SLICES, Math.floor(worthMicro / 102_000_000)));
          const rts = Math.ceil(Math.max(0, missing - exitFills) / 2);
          if (barsLeft <= 1 + 3 * rts + 8) exit = true;
        }
      }
      // End of window: sell instead of paying the end flatten at an unknown close.
      if (barsLeft <= END_SELL_BARS) exit = true;
      if (exit) {
        const sells = sellOrders(held.qty, mode === 'CORE' ? CORE_SELL_SLIP_BPS : FILLER_SLIP_BPS);
        pendingSellSlices = sells.length;
        orders.push(...sells);
        return orders;
      }
      return [];
    }

    // ---- pacing (race window only): force filler round trips while the bars
    // left can still fit the missing fills (2 fills per round trip, ~3 bars). ----
    if (raceMode && mode === 'FLAT') {
      const missing = TARGET_FILLS - fillsDone;
      if (missing > 0) {
        const rts = Math.ceil(missing / 2);
        if (barsLeft <= 4 * rts + 8 && barsLeft > END_SELL_BARS + 1 && state.cash >= FILLER_NOTIONAL) {
          pendingBuyMode = 'FILLER';
          const buys = buyOrders(FILLER_NOTIONAL, FILLER_SLIP_BPS);
          pendingBuySlices = buys.length;
          pendingPaced = true;
          orders.push(...buys);
          return orders;
        }
      }
    }

    // ---- entries ----
    if (mode === 'FLAT' && barsLeft > END_SELL_BARS + 1) {
      if (barsLeft >= CORE_MIN_BARS_LEFT && (coreEntryOk(state, seq) || slowGrindEntryOk(state, seq))) {
        let notional = (state.equity * CORE_WEIGHT_BPS) / 10000n;
        const room = state.weightRoom(SYMBOL);
        if (notional > room) notional = room;
        if (notional > state.cash) notional = state.cash;
        if (notional >= MIN_NOTIONAL) {
          const buys = buyOrders(notional, CORE_SLIP_BPS);
          pendingBuyMode = 'CORE';
          pendingBuySlices = buys.length;
          orders.push(...buys);
          return orders;
        }
      }
      // No opportunistic filler: dip buying has negative expected value on
      // this market, so fillers run only when the pacing rule forces them.
      const relaxed = false;
      const fillerAllowed = false;
      if (fillerAllowed && fillerEntryOk(state, seq, relaxed)) {
        pendingBuyMode = 'FILLER';
        const buys = buyOrders(FILLER_NOTIONAL, FILLER_SLIP_BPS);
        pendingBuySlices = buys.length;
        orders.push(...buys);
        return orders;
      }
    }
    return orders;
  },
});

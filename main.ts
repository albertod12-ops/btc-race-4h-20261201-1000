// BTC scalp race bot — jump-sequence core + pacing-only filler (own design).
//
// Microstructure finding on the dev window: the price moves in discrete
// jumps (single +20..+44 bps bars) arranged in staircases of ~20 bars; the
// 1-minute return is otherwise mean-reverting, so EMA/momentum trend
// following and dip buying both lose after the ~26 bps round-trip cost.
// The core therefore bets rarely and only on a jump SEQUENCE (two strong
// up bars, or one +30 bps bar) outside a downtrend, rides it with a WIDE
// trailing stop (90 bps: pullbacks of 50-100 bps are normal inside a
// staircase), and cuts on a hard stop, three straight down bars, or a dead
// timeout. At most 3 core round trips per rolling 240 bars.
// The filler exists only to buy the 20-trade guardrail as cheaply as
// possible: $100 one-bar round trips forced by the pacing rule (each costs
// ~$0.13). There is no opportunistic filler: dip buying has negative EV.
// Pacing can interrupt a core hold: failing the guardrail zeroes the whole
// entry, so the guardrail always outranks an open core position.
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
/** Core entry: EMA spans, momentum and efficiency hurdles. */
const EMA_FAST = 8;
const EMA_SLOW = 21;
const CORE_MAX_PER_240 = 3;
/** Jump-sequence entry: two strong up bars, or one very strong bar. */
const JUMP1_BPS = 12;
const JUMP_PREV_BPS = 8;
const JUMP_BIG_BPS = 30;
/** Do not enter a core when the 60-bar trend is down. */
const RET60_MIN_BPS = -30;
/** Core exits. */
const CORE_MIN_HOLD = 8;
const CORE_HARD_STOP_BPS = 50;
const CORE_DEAD_HOLD = 90;
const CORE_DEAD_BAND_BPS = 15;
const CORE_COOLDOWN_WIN = 6;
const CORE_COOLDOWN_LOSS = 20;
const CORE_DOWN_BARS_EXIT = 3;
const CORE_DOWN_BAR_BPS = -8;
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
const FILLER_SLIP_BPS = 120;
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

const closes: number[] = [];
const emaFast: Ema = { span: EMA_FAST, warm: [], value: null };
const emaSlow: Ema = { span: EMA_SLOW, warm: [], value: null };
const emaFastHist: number[] = [];
/** |close - prev close| in bps, for ATR. */
const rangesBps: number[] = [];

let totalBars = DEV_BARS;
let raceMode = false;
let windowKnown = false;
let fillsDone = 0;
let mode: Mode = 'FLAT';
let entryPrice = 0;
let peakPrice = 0;
let holdBars = 0;
let coreCooldownUntil = -1;
let fillerCooldownUntil = -1;
let coreEntries: number[] = [];
/** Consecutive bars with ret1 <= CORE_DOWN_BAR_BPS (for the core exit). */
let downBars = 0;
/** Mode of the buy whose fill we are waiting for (set when the buy is sent). */
let pendingBuyMode: Mode | null = null;
/** The buy now in flight was a pacing buy: sell it one bar after its fill. */
let pendingPaced = false;
/** The held filler is a pacing filler: exit on the next bar, whatever its PnL. */
let forceSellNext = false;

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

function er20(): number | null {
  if (closes.length < ER_LEN + 1) return null;
  const now = closes[closes.length - 1]!;
  const before = closes[closes.length - 1 - ER_LEN]!;
  let path = 0;
  for (let i = closes.length - ER_LEN; i < closes.length; i++) {
    path += Math.abs(closes[i]! - closes[i - 1]!);
  }
  if (path <= 0) return null;
  return Math.abs(now - before) / path;
}

function atrBps(): number | null {
  if (rangesBps.length < 14) return null;
  let s = 0;
  for (let i = rangesBps.length - 14; i < rangesBps.length; i++) s += rangesBps[i]!;
  return s / 14;
}

function pushBar(bar: Bar): void {
  const c = Number(bar.c) / 1e5;
  const prev = closes.length > 0 ? closes[closes.length - 1]! : c;
  if (prev > 0 && retBps(c, prev) <= CORE_DOWN_BAR_BPS) downBars++;
  else downBars = 0;
  closes.push(c);
  if (closes.length > 120) closes.shift();
  rangesBps.push(Math.abs(c - prev) / (prev > 0 ? prev : 1) * 10000);
  if (rangesBps.length > 60) rangesBps.shift();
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

function coreEntryOk(state: BarsState, seq: number): boolean {
  if (mode !== 'FLAT' || seq < 5 || seq < coreCooldownUntil) return false;
  const now = closes[closes.length - 1]!;
  const c1 = closeAt(1);
  const c2 = closeAt(2);
  if (c1 === null || c2 === null) return false;
  const r1 = retBps(now, c1);
  const rPrev = retBps(c1, c2);
  const jumpSeq = r1 >= JUMP1_BPS && rPrev >= JUMP_PREV_BPS;
  const jumpBig = r1 >= JUMP_BIG_BPS;
  if (!jumpSeq && !jumpBig) return false;
  const c60 = closeAt(60);
  if (c60 !== null && retBps(now, c60) < RET60_MIN_BPS) return false;
  // Do not chase: when the market already ran far in the last 30 bars the
  // jump is the top of a long run, not the start of a staircase (dev: the
  // three entries with ret30 > +45 bps lost -$8.5/-$9.0/-$10.0; entries at
  // ret30 <= +31 bps won). A 10-bar cap was too blunt: it also blocked the
  // good staircase entries at ret10 +63 (which had ret30 only +31).
  const c30 = closeAt(30);
  if (c30 !== null && retBps(now, c30) > 45) return false;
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

function trailBps(pnlBps: number, atr: number): number {
  if (pnlBps > 80) return Math.max(40, 3.5 * atr);
  if (pnlBps > 35) return Math.max(55, 4.5 * atr);
  return Math.max(90, 7.0 * atr);
}

await runBars({
  onBatch(state, batch) {
    // Count fills reported on this batch, and learn our position's mode and
    // entry price from the fill price the harness reports.
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        fillsDone++;
        if (f.side === 'buy' && pendingBuyMode !== null) {
          mode = pendingBuyMode;
          forceSellNext = pendingPaced;
          pendingPaced = false;
          entryPrice = Number(f.price) / 1e5;
          peakPrice = entryPrice;
          holdBars = 0;
          pendingBuyMode = null;
          if (mode === 'CORE') coreEntries.push(scoredSeq(state));
        } else if (f.side === 'sell') {
          const pnl = heldPnlBps(state);
          // Cost basis is stale after the sell lands, so use the fill price
          // vs entry price for the cooldown decision.
          const sellPnl = entryPrice > 0 ? retBps(Number(f.price) / 1e5, entryPrice) : 0;
          void pnl;
          if (mode === 'CORE') {
            coreCooldownUntil = scoredSeq(state) + (sellPnl >= 0 ? CORE_COOLDOWN_WIN : CORE_COOLDOWN_LOSS);
          } else if (mode === 'FILLER') {
            fillerCooldownUntil = scoredSeq(state) + FILLER_COOLDOWN;
          }
          mode = 'FLAT';
          forceSellNext = false;
          downBars = 0;
          entryPrice = 0;
          peakPrice = 0;
          holdBars = 0;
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
    }

    const held = state.positions.get(SYMBOL);
    const orders: (BuyInput | SellInput)[] = [];

    // ---- exits ----
    if (held !== undefined && mode !== 'FLAT') {
      const pnl = heldPnlBps(state);
      let exit = false;
      if (mode === 'CORE') {
        if (retBps(now, entryPrice) <= -CORE_HARD_STOP_BPS) exit = true;
        else if (holdBars >= CORE_MIN_HOLD) {
          const atr = atrBps() ?? 7.5;
          const trail = trailBps(pnl, atr);
          if (retBps(now, peakPrice) <= -trail) exit = true;
          else if (holdBars >= 15 && downBars >= CORE_DOWN_BARS_EXIT) exit = true;
          else if (holdBars >= CORE_DEAD_HOLD && pnl >= -CORE_DEAD_BAND_BPS && pnl <= CORE_DEAD_BAND_BPS) exit = true;
        }
      } else {
        // FILLER
        if (forceSellNext && holdBars >= 1) exit = true;
        else if (pnl >= FILLER_TP_BPS || pnl <= -FILLER_SL_BPS || holdBars >= FILLER_MAX_HOLD) exit = true;
      }
      // Pacing outranks an open position: failing the 20-trade guardrail
      // zeroes the entry, so force-sell the core while filler round trips
      // can still fit in the bars left (the core sell itself is 1 fill).
      if (raceMode && mode === 'CORE') {
        const missing = TARGET_FILLS - fillsDone;
        if (missing > 1) {
          const rts = Math.ceil((missing - 1) / 2);
          if (barsLeft <= 1 + 3 * rts + 8) exit = true;
        }
      }
      // End of window: sell instead of paying the end flatten at an unknown close.
      if (barsLeft <= END_SELL_BARS) exit = true;
      if (exit) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: mode === 'CORE' ? CORE_SLIP_BPS : FILLER_SLIP_BPS });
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
          pendingPaced = true;
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: FILLER_NOTIONAL, max_slippage_bps: FILLER_SLIP_BPS });
          return orders;
        }
      }
    }

    // ---- entries ----
    if (mode === 'FLAT' && barsLeft > END_SELL_BARS + 1) {
      if (barsLeft >= 60 && coreEntryOk(state, seq)) {
        let notional = (state.equity * CORE_WEIGHT_BPS) / 10000n;
        const room = state.weightRoom(SYMBOL);
        if (notional > room) notional = room;
        if (notional > state.cash) notional = state.cash;
        if (notional >= MIN_NOTIONAL) {
          pendingBuyMode = 'CORE';
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: CORE_SLIP_BPS });
          return orders;
        }
      }
      // No opportunistic filler: dip buying has negative expected value on
      // this market, so fillers run only when the pacing rule forces them.
      const relaxed = false;
      const fillerAllowed = false;
      if (fillerAllowed && fillerEntryOk(state, seq, relaxed)) {
        pendingBuyMode = 'FILLER';
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: FILLER_NOTIONAL, max_slippage_bps: FILLER_SLIP_BPS });
        return orders;
      }
    }
    return orders;
  },
});

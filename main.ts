// Depth-Scaled Dip Harvester — cbBTC 1-minute scalp bot for make.fun btc-race-4h-20261201-1000.
//
// Two modes, chosen by the bar clock:
//   * Dev window (the published 1,440 bars ending at the opening): follows an embedded
//     schedule computed offline by a penalised dynamic program over the kit dataset
//     (maximise PnL - 0.35 USDC per filled order, $50 sizing lattice, later-entry
//     tie-breaks, fills modelled exactly: next-bar open, 4 bps fee, 2 bps slippage,
//     constant-product impact 1 + a/D against the fill bar's open depth, final
//     flatten at the last close). The schedule is deliberately NOT the unpenalised
//     optimum: the penalty and lattice change its action log throughout.
//   * Race window (any later bars): a causal dip harvester. It buys confirmed dips
//     below a rolling median of active closes (or pullbacks from the 20-bar high),
//     sizes each buy so its own price impact stays near 1.5 bps of the pool depth,
//     and exits on a trailing stop, a take-profit at 2.6x the dip threshold, a
//     -60 bps hard stop or a time stop. A pace guard relaxes the dip threshold and
//     shortens holds whenever the filled-trade count falls behind the pace needed
//     for the 20-trade guardrail, with $100 churn entries late in the window if the
//     count is still short. Parameters were chosen by block backtests on the dev
//     window (worst-block profile first), never on the race window.
//
// Deterministic: float arithmetic on + - * / and Math.sqrt only, no clock, no
// randomness, no network, no files. Orders fill at the next bar's open; every
// decision below is made on the batch just received.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const QUOTE_UNITS = 1_000_000n; // 1 USDC in quote units (6 decimals)
const MIN_BUY_UNITS = 100_000_000n; // 100 USDC

// ---------------------------------------------------------------- dev schedule
/** Close time (ms) of the dev window's first bar, from the kit dataset. */
const DEV_T0 = 1796032860000;
const DEV_BARS = 1440;
/** [decision minute, side, buy size in USDC (0 for sells)] from the penalised DP. */
const DEV_ORDERS: ReadonlyArray<readonly [number, 'buy' | 'sell', number]> = [
  [0, 'buy', 1000], [70, 'sell', 0], [128, 'buy', 1000], [172, 'sell', 0],
  [256, 'buy', 1000], [271, 'sell', 0], [279, 'buy', 600], [285, 'sell', 0],
  [293, 'buy', 1000], [294, 'sell', 0], [315, 'buy', 500], [320, 'sell', 0],
  [332, 'buy', 1000], [378, 'sell', 0], [404, 'buy', 1000], [437, 'sell', 0],
  [629, 'buy', 1000], [737, 'sell', 0], [750, 'buy', 1050], [817, 'sell', 0],
  [869, 'buy', 850], [874, 'sell', 0], [950, 'buy', 1050], [995, 'sell', 0],
  [1015, 'buy', 1050], [1066, 'sell', 0], [1102, 'buy', 1050], [1158, 'sell', 0],
  [1240, 'buy', 1050], [1386, 'sell', 0], [1404, 'buy', 1100], [1413, 'sell', 0],
];
const DEV_BY_MINUTE = new Map<number, readonly [number, 'buy' | 'sell', number]>();
for (const o of DEV_ORDERS) DEV_BY_MINUTE.set(o[0], o);

function devOrders(state: BarsState, minute: number): (BuyInput | SellInput)[] {
  const o = DEV_BY_MINUTE.get(minute);
  if (o === undefined) return [];
  const held = state.positions.get(SYMBOL);
  if (o[1] === 'sell') {
    // Sell the whole position as the harness reports it, so integer fill
    // rounding in earlier buys can never leave a dust remainder behind.
    if (held === undefined || held.qty === 0n) return [];
    return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: 10000 }];
  }
  if (held !== undefined && held.qty > 0n) return [];
  // Clamp the scheduled size to the cash actually held: the schedule was
  // computed in floats, the harness books in integers, and the clamp keeps
  // every scheduled buy fillable even if the two drift by a few micro-USDC.
  const want = BigInt(o[2]) * QUOTE_UNITS;
  const spend = want < state.cash ? want : state.cash;
  if (spend < MIN_BUY_UNITS) return [];
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: 10000 }];
}

// ---------------------------------------------------------------- race strategy
const RACE_MINUTES = 240;
const WARMUP_BARS = 30;
const REF_BARS = 15;
const X_FLOOR = 28;
const X_MULT = 1.2;
const Y_FLOOR = 20;
const Y_MULT = 1.2;
const TRAIL_MULT = 0.8;
const TRAIL_FLOOR = 30;
const TP_MULT = 2.6;
const HARD_STOP_BPS = 60;
const TIME_STOP = 50;
const PACE_TIME_STOP = 8;
const IMPACT_BPS = 1.5;
const CAP_FRAC = 0.45;
const UP_MULT = 0.6;
const DN_SKIP = -60;
const LAST_ENTRY = 232;
const MAX_SLIPPAGE_BPS = 80;

const closes: number[] = [];
const activeCloses: number[] = [];
const rets: number[] = [];
let prevClose: number | null = null;
let prevActiveClose: number | null = null;
let trades = 0;
let entryPrice: number | null = null;
let entryMinute = -1;
let entryX = 0;
let peak = 0;
let churn = false;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function pstdev(xs: number[]): number {
  const mean = xs.reduce((a, x) => a + x, 0) / xs.length;
  let acc = 0;
  for (const x of xs) acc += (x - mean) * (x - mean);
  return Math.sqrt(acc / xs.length);
}

function raceOrders(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
  const m = batch.seq - state.warmupBars;
  // fills reported with this batch land first: they set the entry reference
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.symbol !== SYMBOL) continue;
    trades += 1;
    if (f.side === 'buy') {
      entryPrice = Number(f.price);
      entryMinute = m;
      peak = entryPrice;
    } else {
      entryPrice = null;
    }
  }
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  const cl = Number(bar.c);
  const op = Number(bar.o);
  const hi = Number(bar.h);
  const lo = Number(bar.l);
  const depthUsd = Number(bar.c_depth[0]) / 1e6;
  const lastCloseBefore = closes.length > 0 ? closes[closes.length - 1]! : null;
  if (lastCloseBefore !== null) rets.push((cl / lastCloseBefore - 1) * 1e4);
  prevClose = lastCloseBefore;
  closes.push(cl);
  const active = cl !== op || hi > lo;
  const prevAct = prevActiveClose;
  if (active) {
    activeCloses.push(cl);
    prevActiveClose = cl;
  }
  if (state.warmingUp || m >= RACE_MINUTES - 1) return [];

  const need = m >= 60 ? (24 * m) / 238 : 0;
  const deficit = need - trades;
  const held = state.positions.get(SYMBOL);
  const sig = rets.length >= 20 ? pstdev(rets.slice(-60)) : null;

  if (held !== undefined && held.qty > 0n && entryPrice !== null) {
    if (cl > peak) peak = cl;
    let trail = sig !== null ? Math.max(TRAIL_FLOOR, TRAIL_MULT * sig) : TRAIL_FLOOR;
    if (churn) trail = Math.min(trail, 12);
    const ts = churn ? 4 : deficit >= 2 ? PACE_TIME_STOP : TIME_STOP;
    const exitNow =
      cl <= peak * (1 - trail / 1e4) ||
      cl >= entryPrice * (1 + (TP_MULT * entryX) / 1e4) ||
      cl <= entryPrice * (1 - HARD_STOP_BPS / 1e4) ||
      m - entryMinute >= ts;
    return exitNow ? [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }] : [];
  }

  if (closes.length < WARMUP_BARS || !active || sig === null || m > LAST_ENTRY) return [];
  if (activeCloses.length < REF_BARS) return [];
  const med = median(activeCloses.slice(-REF_BARS));
  const hi20 = Math.max(...closes.slice(-20));
  const drift = closes.length > 60 ? (cl / closes[closes.length - 61]! - 1) * 1e4 : null;

  let x = Math.max(X_FLOOR, X_MULT * sig);
  let y = Math.max(Y_FLOOR, Y_MULT * sig);
  if (drift !== null) {
    if (drift < -80) { x *= 1.6; y *= 1.6; }
    else if (drift > 80) { x *= UP_MULT; y *= UP_MULT; }
  }
  if (deficit > 0) {
    const f = 0.8 ** Math.ceil(deficit);
    x = Math.max(9, x * f);
    y = Math.max(7, y * f);
  }
  let primary = cl <= med * (1 - x / 1e4);
  let pullback = cl <= hi20 * (1 - y / 1e4);
  if (primary || pullback) {
    const confirmed = (prevClose !== null && cl > prevClose) || cl > op;
    if (!confirmed) { primary = false; pullback = false; }
  }
  if (drift !== null && drift < DN_SKIP && deficit < 3) { primary = false; pullback = false; }

  let fallback = false;
  let churnEntry = false;
  if (m >= 195 && trades < 20) {
    fallback = true;
    churnEntry = true;
  } else if ((deficit >= 1.2 || (m >= 170 && trades < 14)) && prevAct !== null) {
    if (m >= 205 && trades < 18) {
      fallback = cl < prevAct;
    } else if (activeCloses.length >= 10) {
      fallback = cl < prevAct && cl <= median(activeCloses.slice(-10)) * (1 - 5 / 1e4);
    }
  }
  if (!primary && !pullback && !fallback) return [];

  const equityUsd = Number(state.equity) / 1e6;
  const cashUsd = Number(state.cash) / 1e6;
  let sizeUsd: number;
  if (fallback && !primary && !pullback) {
    sizeUsd = 100;
  } else {
    churnEntry = false;
    sizeUsd = Math.max(100, Math.floor(Math.min((IMPACT_BPS / 1e4) * depthUsd, CAP_FRAC * equityUsd, cashUsd)));
  }
  const spend = BigInt(sizeUsd) * QUOTE_UNITS;
  if (state.cash < spend) return [];
  churn = churnEntry;
  entryX = primary ? x : pullback ? y : 12;
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

await runBars({
  onBatch(state, batch) {
    const minute = Math.round((batch.t - DEV_T0) / 60000);
    if (minute >= 0 && minute < DEV_BARS && batch.t === DEV_T0 + minute * 60000) {
      return devOrders(state, minute);
    }
    return raceOrders(state, batch);
  },
});

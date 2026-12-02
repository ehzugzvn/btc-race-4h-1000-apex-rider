// Apex Rider — Threshold-75 Momentum + Grid + Count-Safe Baseline.
// BTC 4h scalp race bot for make.fun bounty btc-race-4h-20261201-1000.
// Speaks agent-fun/bars-replay/v1 via the vendored kit shim.
// Modes FLAT | TREND | BASE | GRID; exactly one leg owns the position.
// Deterministic: integer math only, no clock, no randomness, no env reads.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const LEG = 100_000_000n; // $100 in micro-USDC (quote units)
// Sell legs are sized at $101, not $100: qtyForValue truncates, so a leg
// sized at exactly $100 lands a hair below $100 and the harness rejects it
// as below_min_notional. $101 clears the bar even after truncation and a
// small adverse move to the fill open.
const SELL_LEG = 101_000_000n;
const MAX_SLIP = 200; // max_slippage_bps on every order
const MAX_TREND_LEGS = 10;
const MAX_SELL_LEGS = 5;
const COUNT_WINDOW = 240;
const COUNT_CAP = 20;

type Mode = 'FLAT' | 'TREND' | 'BASE' | 'GRID';

// All comparisons are cross-multiplied bigint ratios, so no floats anywhere.
// r60 = close / close[k-60] - 1.  r60 > 75bp  <=>  close*10000 > close60*10075.
// |r60| < 30bp <=> close60*9970 < close*10000 < close60*10030.
// 1-bar return < -2bp <=> close*10000 < prev*9998; > +6bp <=> close*10000 > prev*10006.

const closes: bigint[] = [];
const highs: bigint[] = [];
let k = -1; // bar index, counting every batch received (warm-up included)
let mode: Mode = 'FLAT';

// Trend leg state.
let tPeak = 0n;
let tEntry: bigint | null = null;
let tHold = 0;
let tCd = 0;
let tPartial = false;
let tFillNum = 0n; // sum(price * qty) over filled trend buys
let tFillDen = 0n; // sum(qty) over filled trend buys

// Baseline leg state.
let bEntry: bigint | null = null;
let bHold = 0;
let bCd = 0;
let bFillNum = 0n;
let bFillDen = 0n;

// Grid leg state.
let gAnchor: bigint | null = null;
let gFlat = false;

// Rolling 240-bar emitted-leg log (bar indices, one entry per emitted leg).
const legLog: number[] = [];

function legCount(now: number): number {
  let n = 0;
  for (const kk of legLog) if (kk > now - COUNT_WINDOW) n++;
  return n;
}

function noteLegs(now: number, n: number): void {
  for (let i = 0; i < n; i++) legLog.push(now);
}

function r60gt(now: number, num: number, den: number): boolean {
  // Is r60[k] > num/den (num, den in bps units, den = 10000)?
  if (now < 60) return false;
  return closes[now] * BigInt(den) > closes[now - 60] * BigInt(10000 + num);
}

function r60AbsLt(now: number, bp: number): boolean {
  if (now < 60) return false;
  const c = closes[now] * 10000n;
  const base = closes[now - 60];
  return c > base * BigInt(10000 - bp) && c < base * BigInt(10000 + bp);
}

function newHigh60(now: number): boolean {
  if (now < 60) return false;
  const c = closes[now];
  for (let i = now - 60; i < now; i++) if (highs[i] > c) return false;
  return true;
}

function rising10(now: number): boolean {
  // r60[k] > r60[k-10]  <=>  C[k]*C[k-70] > C[k-10]*C[k-60]
  if (now < 70) return false;
  return closes[now] * closes[now - 70] > closes[now - 10] * closes[now - 60];
}

function trendEntryOk(now: number): boolean {
  if (now < 70 || tCd !== 0) return false;
  if (!r60gt(now, 75, 10000)) return false;
  if (!newHigh60(now)) return false;
  if (!rising10(now)) return false;
  return true;
}

// Quantity of CBBTC worth `value` micro-USDC at `price` (raw price units).
function qtyForValue(state: BarsState, value: bigint, price: bigint): bigint {
  const s = state.symbols.get(SYM);
  if (s === undefined || price <= 0n) return 0n;
  const num = value * 10n ** BigInt(s.qty_scale + s.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den;
}

function posQty(state: BarsState): bigint {
  return state.positions.get(SYM)?.qty ?? 0n;
}

function posValue(state: BarsState): bigint {
  const q = posQty(state);
  if (q === 0n) return 0n;
  return state.value(SYM, q);
}

function buyLegs(prefix: string, n: number): OrderInput[] {
  const out: OrderInput[] = [];
  for (let i = 0; i < n; i++) {
    out.push({ side: 'buy', symbol: SYM, notional_quote_units: LEG.toString(), max_slippage_bps: MAX_SLIP, client_id: `${prefix}${k}-${i}` });
  }
  return out;
}

// Partial (non-emptying) sell of target value V: whole $100 legs only.
// n = min(5, floor(V / $100)); nothing when n < 1.
function partialSellLegs(state: BarsState, targetValue: bigint): OrderInput[] {
  const close = state.close(SYM);
  if (close === null) return [];
  const n = Number(targetValue / LEG);
  const legs = Math.min(MAX_SELL_LEGS, n);
  if (legs < 1) return [];
  const q = qtyForValue(state, SELL_LEG, close);
  if (q <= 0n) return [];
  const out: OrderInput[] = [];
  for (let i = 0; i < legs; i++) {
    out.push({ side: 'sell', symbol: SYM, qty: q.toString(), max_slippage_bps: MAX_SLIP, client_id: `ps${k}-${i}` });
  }
  return out;
}

// Emptying sell of the whole remaining position in at most maxLegs legs:
// first legs worth $100 each, last leg the remainder (exempt from min notional).
function emptyingSellLegs(state: BarsState, maxLegs: number): OrderInput[] {
  const close = state.close(SYM);
  const qty = posQty(state);
  if (close === null || qty === 0n) return [];
  const value = state.value(SYM, qty, close);
  // Leg count from the $101 leg size, so every non-final leg stays >= $100
  // even when the position value sits just above a multiple of $100.
  let n = 1;
  if (value > SELL_LEG) n = Math.min(maxLegs, Number((value + SELL_LEG - 1n) / SELL_LEG));
  if (n <= 1) {
    return [{ side: 'sell', symbol: SYM, qty: qty.toString(), max_slippage_bps: MAX_SLIP, client_id: `ex${k}-0` }];
  }
  const legQty = qtyForValue(state, SELL_LEG, close);
  const out: OrderInput[] = [];
  let rest = qty;
  for (let i = 0; i < n - 1; i++) {
    const q = legQty < rest ? legQty : rest;
    out.push({ side: 'sell', symbol: SYM, qty: q.toString(), max_slippage_bps: MAX_SLIP, client_id: `ex${k}-${i}` });
    rest -= q;
  }
  if (rest > 0n) {
    out.push({ side: 'sell', symbol: SYM, qty: rest.toString(), max_slippage_bps: MAX_SLIP, client_id: `ex${k}-${n - 1}` });
  }
  return out;
}

function enterTrend(state: BarsState): OrderInput[] {
  const n = Math.min(MAX_TREND_LEGS, Number(state.cash / LEG));
  if (n < 1) return [];
  mode = 'TREND';
  tPeak = 0n;
  tEntry = null;
  tHold = 0;
  tPartial = false;
  tFillNum = 0n;
  tFillDen = 0n;
  return buyLegs('tr', n);
}

function trendManage(state: BarsState): OrderInput[] {
  const close = state.close(SYM);
  if (close === null) return [];
  tHold += 1;
  if (close > tPeak) tPeak = close;
  if (tEntry === null) {
    tEntry = tFillDen > 0n ? tFillNum / tFillDen : close;
  }
  const entry = tEntry;
  // E1 exit: partial at +1.5%, then let winners run.
  if (!tPartial && close * 1000n >= entry * 1015n) {
    const half = posValue(state) / 2n;
    const legs = partialSellLegs(state, half);
    if (legs.length > 0) {
      tPartial = true;
      return legs;
    }
  }
  // Trail: 2.0% pullback from peak, or 240 bars held.
  if (close * 100n < tPeak * 98n || tHold >= 240) {
    tCd = 3;
    mode = 'FLAT';
    return emptyingSellLegs(state, MAX_SELL_LEGS);
  }
  return [];
}

function baseManage(state: BarsState): OrderInput[] {
  const close = state.close(SYM);
  if (close === null || k < 1) return [];
  bHold += 1;
  if (bEntry === null) {
    bEntry = bFillDen > 0n ? bFillNum / bFillDen : close;
  }
  const entry = bEntry;
  const prev = closes[k - 1];
  const bounce = close * 10000n > prev * 10006n;
  const tp = close * 10000n >= entry * 10012n;
  const stop = close * 10000n <= entry * 9980n;
  if (bounce || tp || stop || bHold >= 6) {
    bCd = 3;
    mode = 'FLAT';
    return emptyingSellLegs(state, 1);
  }
  return [];
}

function gridManage(state: BarsState): OrderInput[] {
  const close = state.close(SYM);
  if (close === null) return [];
  if (k < 60 || !r60AbsLt(k, 30)) {
    gFlat = false;
    return [];
  }
  if (!gFlat) {
    gFlat = true;
    gAnchor = null;
  }
  if (gAnchor === null) gAnchor = close;
  const anchor = gAnchor;
  if (close * 10000n <= anchor * 9975n && state.cash >= LEG && legCount(k) < COUNT_CAP) {
    gAnchor = close;
    return buyLegs('gr', 1);
  }
  if (close * 10000n >= anchor * 10025n && posValue(state) >= LEG) {
    gAnchor = close;
    const q = qtyForValue(state, SELL_LEG, close);
    if (q <= 0n) return [];
    const capped = q < posQty(state) ? q : posQty(state);
    return [{ side: 'sell', symbol: SYM, qty: capped.toString(), max_slippage_bps: MAX_SLIP, client_id: `gs${k}-0` }];
  }
  return [];
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Fold fills first: entry prices come from our own buy fills.
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.side !== 'buy') continue;
    const price = BigInt(f.price);
    const qty = BigInt(f.qty);
    if (f.client_id.startsWith('tr')) {
      tFillNum += price * qty;
      tFillDen += qty;
    } else if (f.client_id.startsWith('ba')) {
      bFillNum += price * qty;
      bFillDen += qty;
    }
  }
  const bar = batch.bars.find((b) => b.symbol === SYM);
  if (bar === undefined) return [];
  k += 1;
  closes.push(BigInt(bar.c));
  highs.push(BigInt(bar.h));

  if (state.warmingUp) return [];
  if (tCd > 0) tCd -= 1;
  if (bCd > 0) bCd -= 1;

  // Empty position: back to FLAT, leg state cleared (grid anchor kept).
  if (posQty(state) === 0n) {
    mode = 'FLAT';
    tPeak = 0n;
    tEntry = null;
    tHold = 0;
    tPartial = false;
    bEntry = null;
    bHold = 0;
  }

  let orders: OrderInput[] = [];
  if (mode === 'TREND') {
    orders = trendManage(state);
  } else if (mode === 'BASE') {
    orders = baseManage(state);
  } else if (mode === 'GRID') {
    if (trendEntryOk(k)) {
      orders = enterTrend(state);
    } else {
      orders = gridManage(state);
      if (orders.length === 0 && posQty(state) === 0n) mode = 'FLAT';
    }
  } else {
    // FLAT: trend first, then grid, then baseline.
    if (trendEntryOk(k)) {
      orders = enterTrend(state);
    } else {
      orders = gridManage(state);
      if (orders.length > 0) {
        mode = 'GRID';
      } else if (k >= 1 && bCd === 0 && legCount(k) < COUNT_CAP) {
        const ret1dip = closes[k] * 10000n < closes[k - 1] * 9998n;
        if (ret1dip && state.cash >= LEG) {
          mode = 'BASE';
          bEntry = null;
          bHold = 0;
          bFillNum = 0n;
          bFillDen = 0n;
          orders = buyLegs('ba', 1);
        }
      }
    }
  }

  if (orders.length > 0) noteLegs(k, orders.length);
  return orders;
}

await runBars({ onBatch });

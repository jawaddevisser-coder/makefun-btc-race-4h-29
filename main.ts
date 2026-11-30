// makefun btc-race-4h-20261129-1500: dip-buy core + mean-reversion grid bot.
//
// What the published 24h dev window (1440 one-minute bars) teaches:
//   * One-minute noise dominates: the bar-to-bar return has a ~5.7 bps
//     standard deviation, while a full-size round trip costs ~26-44 bps
//     in fees, slippage and pool impact. Fast scalping and EMA crosses
//     lose to those costs on this window; the money is in the rare
//     multi-hour swings (one -1.7% flush, then a +2.2% recovery).
//   * CORE: when the 20-bar return drops below -60 bps the market has
//     flushed out; buy up to 60% of equity in one order. Exit the core
//     at +150 bps, sell half at +80 bps, stop out at -100 bps, or sell
//     everything on a 60 bps pullback from the peak once up over +40 bps.
//   * GRID: the race requires at least 20 trades, so the bot also works
//     a small mean-reversion grid against a 15-bar EMA of the closes:
//     target units = clamp(round((ema - close) / 8 bps), 0, 3), one
//     $110 unit per bar toward the target. The 8 bps step was chosen
//     over 10 bps because it lifts the expected trade count to ~21 per
//     240-bar window (the race's 20-trade guardrail) while keeping the
//     dev-window PnL positive; a 6 bps step trades more but erases the
//     profit entirely. A unit is $110, not $100,
//     so one unit stays above the $100 minimum notional after fees and
//     slippage, and a grid sale always sells exactly one unit's quantity
//     (never a dust remainder the harness would reject). The grid is a
//     deliberately small, cheap trade engine; the core carries the PnL.
//   * SCALP: when flat and the 2-bar return drops below -10 bps, buy a
//     single $100 probe; exit it at +15 bps, -25 bps, or after 10 bars.
//
// The bot speaks agent-fun/bars-replay/v1: the harness sends hello once,
// then one batch per bar (each batch carries the bar that just closed,
// the fills of the orders sent on the previous batch, and the account),
// then done. Every batch is answered with exactly one reply echoing its
// seq, carrying the orders decided on that batch; orders fill at the
// open of the next bar, one bar later. All randomness (none is used)
// would be seeded from hello.seed; the bot never reads the wall clock,
// the environment, or any file outside its own repository, so two runs
// on the same data produce byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- tuned constants (basis points unless noted) ---------------------------
const GRID_STEP_BPS = 8; // one $110 grid unit per 8 bps below the EMA
const GRID_MAX_UNITS = 3; // grid holds at most 3 x $110
const GRID_UNIT_USDC = 110; // one grid unit, in USDC
const GRID_UNIT_UNITS = 110_000_000n; // one grid unit, in quote units
const CORE_DIP_BPS = 60; // 20-bar return below this triggers the core buy
const CORE_WEIGHT_NUM = 6; // core buys up to 6/10 of equity
const CORE_WEIGHT_DEN = 10;
const CORE_IS_BIG_FRACTION_NUM = 35; // a position over 35% of equity is "core"
const CORE_IS_BIG_FRACTION_DEN = 100;
const TP1_BPS = 80; // sell half the core here
const TP2_BPS = 150; // sell all the core here
const SL_BPS = 100; // stop the core out here
const TRAIL_ARM_BPS = 40; // trailing exit arms once the core is up this far
const TRAIL_BPS = 60; // sell the core after this pullback from its peak
const SCALP_DIP_BPS = 10; // 2-bar dip that triggers a $100 probe buy
const SCALP_TP_BPS = 15;
const SCALP_SL_BPS = 25;
const SCALP_MAX_BARS = 10;
const MIN_HISTORY = 26; // bars of closes needed before the first decision
const MAX_SLIPPAGE_BPS = 300; // generous: 1-minute jumps rarely exceed it
const MIN_NOTIONAL_UNITS = 100_000_000n; // $100 in quote units (6 decimals)
const PROBE_UNITS = 100_000_000n; // a $100 probe buy, in quote units
const LONE_PROBE_MAX_USDC = 105; // a lone probe is worth about $100

const SYMBOL = 'CBBTC';

let closes: number[] = [];
let ema15 = 0;
let haveEma = false;

// Position accounting, maintained from the fills each batch reports.
// avgEntry / peak are in USDC per BTC; entryIdx is an index into closes.
let myQty = 0n;
let avgEntry = 0;
let entryIdx = -1;
let peakSinceEntry = 0;

function usdc(units: bigint): number {
  return Number(units) / 1_000_000;
}

function emaUpdate(close: number): void {
  if (!haveEma) {
    ema15 = close;
    haveEma = true;
  } else {
    ema15 += (2 / 16) * (close - ema15);
  }
}

function foldFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
    const qty = BigInt(fill.qty);
    const price = Number(BigInt(fill.price)) / 100_000; // price_scale 5
    if (fill.side === 'buy') {
      const total = myQty + qty;
      avgEntry = total > 0n ? (avgEntry * Number(myQty) + price * Number(qty)) / Number(total) : price;
      myQty = total;
      entryIdx = closes.length - 1;
      peakSinceEntry = price;
    } else {
      myQty -= qty;
      if (myQty <= 0n) {
        myQty = 0n;
        avgEntry = 0;
        entryIdx = -1;
        peakSinceEntry = 0;
      }
    }
  }
  // Defensive resync: the account the batch carries is authoritative.
  const held = state.positions.get(SYMBOL);
  const heldQty = held === undefined ? 0n : held.qty;
  if (heldQty !== myQty) {
    myQty = heldQty;
    if (myQty === 0n) {
      avgEntry = 0;
      entryIdx = -1;
      peakSinceEntry = 0;
    } else if (avgEntry === 0 && closes.length > 0) {
      avgEntry = closes[closes.length - 1];
      entryIdx = closes.length - 1;
      peakSinceEntry = avgEntry;
    }
  }
  if (myQty > 0n && closes.length > 0) {
    peakSinceEntry = Math.max(peakSinceEntry, closes[closes.length - 1]);
  }
}

function buy(state: BarsState, notionalUnits: bigint): OrderInput[] {
  if (notionalUnits < MIN_NOTIONAL_UNITS) return [];
  if (notionalUnits > state.cash) return [];
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notionalUnits, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

function sellQty(qty: bigint): OrderInput[] {
  if (qty <= 0n || qty > myQty) return [];
  return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

function sellAll(): OrderInput[] {
  return myQty > 0n
    ? [{ side: 'sell', symbol: SYMBOL, qty: myQty, max_slippage_bps: MAX_SLIPPAGE_BPS }]
    : [];
}

/** Sell exactly one grid unit's quantity (or everything, when one unit is all that is held). */
function sellOneUnit(state: BarsState, curUnits: number): OrderInput[] {
  if (curUnits <= 1) return sellAll();
  const q = myQty / BigInt(curUnits);
  if (q <= 0n) return sellAll();
  // A partial sell must still be worth at least $100 at the latest close;
  // a $110 unit clears that with room for fees and drift, but check anyway.
  if (state.value(SYMBOL, q) < MIN_NOTIONAL_UNITS) return sellAll();
  return sellQty(q);
}

function decide(state: BarsState): OrderInput[] {
  if (state.warmingUp) return [];
  if (closes.length < MIN_HISTORY) return [];
  const n = closes.length;
  const close = closes[n - 1];

  const posValueUnits = state.value(SYMBOL, myQty);
  const posValue = usdc(posValueUnits);
  const equity = usdc(state.equity);
  const cash = usdc(state.cash);
  const r20 = (close / closes[n - 21] - 1) * 10_000;
  const r2 = (close / closes[n - 3] - 1) * 10_000;
  const isCore = myQty > 0n && posValue > (CORE_IS_BIG_FRACTION_NUM / CORE_IS_BIG_FRACTION_DEN) * equity;

  // --- core position management ---
  if (isCore) {
    const ret = (close / avgEntry - 1) * 10_000;
    const trail = (peakSinceEntry / close - 1) * 10_000;
    if (ret >= TP2_BPS) return sellAll();
    if (ret >= TP1_BPS) return sellQty(myQty / 2n);
    if (ret <= -SL_BPS) return sellAll();
    if (ret > TRAIL_ARM_BPS && trail >= TRAIL_BPS) return sellAll();
    return [];
  }

  // --- core entry: a flushed 20-bar dip ---
  if (r20 < -CORE_DIP_BPS && cash >= GRID_UNIT_USDC) {
    const targetUnits = (state.equity * BigInt(CORE_WEIGHT_NUM)) / BigInt(CORE_WEIGHT_DEN);
    let amt = targetUnits - posValueUnits;
    if (amt > state.cash) amt = state.cash;
    if (amt >= MIN_NOTIONAL_UNITS) return buy(state, amt);
  }

  // --- grid: lean against the 15-bar EMA, one $110 unit per bar ---
  const dev = (ema15 / close - 1) * 10_000;
  const target = Math.max(0, Math.min(GRID_MAX_UNITS, Math.round(dev / GRID_STEP_BPS)));
  const curUnits = Math.round(posValue / GRID_UNIT_USDC);
  if (target > curUnits) {
    if (cash >= GRID_UNIT_USDC) return buy(state, GRID_UNIT_UNITS);
  } else if (target < curUnits && myQty > 0n) {
    return sellOneUnit(state, curUnits);
  }

  // --- $100 probe buy on a sharp 2-bar dip while flat ---
  if (myQty === 0n && r2 < -SCALP_DIP_BPS && cash >= GRID_UNIT_USDC) {
    return buy(state, PROBE_UNITS);
  }

  // --- lone probe exit: quick take-profit / stop / time exit ---
  if (myQty > 0n && posValue <= LONE_PROBE_MAX_USDC && avgEntry > 0) {
    const ret = (close / avgEntry - 1) * 10_000;
    const held = entryIdx >= 0 ? n - 1 - entryIdx : 0;
    if (ret >= SCALP_TP_BPS || ret <= -SCALP_SL_BPS || held >= SCALP_MAX_BARS) {
      return sellAll();
    }
  }

  return [];
}

await runBars({
  onBatch(state, batch) {
    // Each batch brings one closed bar for the symbol (plus fills and the
    // account). Record the bar first so every signal below reads it.
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      const close = Number(BigInt(bar.c)) / 100_000; // price_scale 5
      closes.push(close);
      emaUpdate(close);
    }
    foldFills(state, batch);
    return decide(state);
  },
});

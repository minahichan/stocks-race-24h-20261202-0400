// stocks-race-24h-20261202-0400: a tokenized-stock trading bot for NVDAx, QQQx, SPYx, TSLAx.
//
// Strategy: hold a core plus mechanical slice churn.
// - Core: 20% of the starting $1,000 in each of the four assets once 60 bars of
//   history exist, held to the end of the window. The core captures the drift of
//   the session while the slices work the range around it.
// - Trim into strength: when an asset's close runs 60 bps above its 60-bar mean,
//   sell 35% of the position above half the core, at most once per 10 bars.
// - Dip slices: when the close falls 60 bps below the 60-bar mean, buy a $60
//   slice (at most 3 open per asset). A slice exits at +80 bps, -120 bps, or
//   after 180 bars, whichever comes first.
// - Costs: a full round trip pays about 36-42 bps (10 bps fee + 5 bps slippage
//   + pool impact each way), so every slice needs a move bigger than that.
// - Long only, no leverage, no shorts. Deterministic: every decision comes from
//   the bars the harness sent; no clock, no environment, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- tunables (chosen on the kit's dev window; see README) ---
const CORE_USD = 200n * 1_000_000n; // $200 per asset, 20% of $1,000 start
const SLICE_USD = 60n * 1_000_000n; // $60 per dip slice
const SMA_LEN = 60; // bars in the mean
const DIP_BPS = 60; // buy a slice this far below the mean
const TAKE_BPS = 80; // slice exits this far above its fill
const STOP_BPS = 120; // slice exits this far below its fill
const MAX_HOLD = 180; // bars before a slice is closed regardless
const MAX_SLICES = 3; // open dip slices per asset
const TRIM_BPS = 60; // trim when the close is this far above the mean
const TRIM_FRAC_NUM = 35n; // sell this share of the trimmable excess
const TRIM_FRAC_DEN = 100n;
const TRIM_COOLDOWN = 10; // bars between trims of one asset
const MIN_KEEP_NUM = 1n; // trims never take the position below half the core
const MIN_KEEP_DEN = 2n;
const MAX_SLIP_BPS = 150; // generous cap: 1-minute moves are small
const MIN_NOTIONAL = 1_000_000n; // $1, the replay's minimum

const PRICE_SCALE = 10 ** 7; // prices are USDC per token at 10^-7

interface Slice {
  qty: bigint;
  px: number; // fill price in dollars
  bar: number;
}

const closes = new Map<string, number[]>();
const slices = new Map<string, Slice[]>();
const coreQty = new Map<string, bigint>();
const coreDone = new Set<string>();
const lastTrim = new Map<string, number>();
let nextId = 1;

function sma(symbol: string): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length < SMA_LEN) return null;
  let s = 0;
  for (let i = h.length - SMA_LEN; i < h.length; i++) s += h[i]!;
  return s / SMA_LEN;
}

function openSlices(symbol: string): Slice[] {
  let list = slices.get(symbol);
  if (list === undefined) {
    list = [];
    slices.set(symbol, list);
  }
  return list;
}

function recordFills(state: BarsState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const qty = BigInt(f.qty);
    if (f.side === 'buy') {
      if (f.client_id.startsWith('core-')) {
        coreQty.set(f.symbol, qty);
        coreDone.add(f.symbol);
      } else if (f.client_id.startsWith('sl-')) {
        // entry bar in tradable-batch units, matching the exit check
        openSlices(f.symbol).push({ qty, px: Number(BigInt(f.price)) / PRICE_SCALE, bar: state.seq - state.warmupBars });
      }
    } else {
      // sells eat the oldest slices first, then the core
      let rem = qty;
      const list = openSlices(f.symbol);
      while (rem > 0n && list.length > 0) {
        const first = list[0]!;
        if (first.qty <= rem) {
          rem -= first.qty;
          list.shift();
        } else {
          first.qty -= rem;
          rem = 0n;
        }
      }
      if (rem > 0n) {
        const cq = coreQty.get(f.symbol) ?? 0n;
        coreQty.set(f.symbol, cq > rem ? cq - rem : 0n);
      }
    }
  }
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // record every symbol's latest close for the mean, warm-up included
  for (const b of batch.bars) {
    const c = Number(BigInt(b.c)) / PRICE_SCALE;
    let h = closes.get(b.symbol);
    if (h === undefined) {
      h = [];
      closes.set(b.symbol, h);
    }
    h.push(c);
    if (h.length > 300) h.splice(0, h.length - 300);
  }
  recordFills(state, batch);
  if (state.warmingUp) return [];

  const bar = state.seq - state.warmupBars;
  const sells: OrderInput[] = [];
  const buys: OrderInput[] = [];

  for (const sym of state.symbols.keys()) {
    const close = state.close(sym);
    if (close === null) continue;
    const closeUsd = Number(close) / PRICE_SCALE;
    const mean = sma(sym);
    if (mean === null) continue;
    const held = state.positions.get(sym)?.qty ?? 0n;

    // core: buy once, 20% of the start, as soon as the mean exists
    if (!coreDone.has(sym)) {
      const room = state.weightRoom(sym);
      let amt = CORE_USD < room ? CORE_USD : room;
      if (amt > state.cash) amt = state.cash;
      if (amt >= MIN_NOTIONAL) {
        buys.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: MAX_SLIP_BPS, client_id: `core-${nextId++}` });
      }
      continue;
    }

    // slice exits: take profit, stop loss, or max hold
    for (const sl of [...openSlices(sym)]) {
      const retBps = ((closeUsd - sl.px) / sl.px) * 10000;
      if (retBps >= TAKE_BPS || retBps <= -STOP_BPS || bar - sl.bar >= MAX_HOLD) {
        const q = sl.qty < held ? sl.qty : held;
        if (q > 0n && state.value(sym, q) >= MIN_NOTIONAL) {
          sells.push({ side: 'sell', symbol: sym, qty: q, max_slippage_bps: MAX_SLIP_BPS, client_id: `slx-${nextId++}` });
        }
      }
    }

    // trim into strength: sell part of what sits above half the core
    const last = lastTrim.get(sym) ?? -1000000;
    if (closeUsd > mean * (1 + TRIM_BPS / 10000) && bar - last >= TRIM_COOLDOWN) {
      const keep = ((coreQty.get(sym) ?? 0n) * MIN_KEEP_NUM) / MIN_KEEP_DEN;
      const excess = held > keep ? held - keep : 0n;
      const q = (excess * TRIM_FRAC_NUM) / TRIM_FRAC_DEN;
      if (q > 0n && state.value(sym, q) >= MIN_NOTIONAL) {
        sells.push({ side: 'sell', symbol: sym, qty: q, max_slippage_bps: MAX_SLIP_BPS, client_id: `tr-${nextId++}` });
        lastTrim.set(sym, bar);
      }
    }

    // dip slice: buy when the close sits below the mean
    if (closeUsd < mean * (1 - DIP_BPS / 10000)) {
      if (openSlices(sym).length < MAX_SLICES) {
        const room = state.weightRoom(sym);
        let amt = SLICE_USD < room ? SLICE_USD : room;
        if (amt > state.cash) amt = state.cash;
        if (amt >= MIN_NOTIONAL) {
          buys.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: MAX_SLIP_BPS, client_id: `sl-${nextId++}` });
        }
      }
    }
  }

  // sells first, then buys; never more than the replay's per-bar cap
  const orders = [...sells, ...buys];
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({ onBatch });

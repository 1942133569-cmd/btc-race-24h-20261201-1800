// A pace-aware dip-ladder grid trader for the 24-hour BTC race (bars-replay/v1).
//
// How it works: cbBTC's one-minute price wobbles in small swings around a
// slow drift, and a full-size round trip costs roughly 26 bps once fees,
// slippage and pool impact are all counted. This trader only ever moves in
// $100 slices, which keeps a round trip near 13 bps, and it only lets a
// slice go once the price has climbed a whole grid step above what that
// slice cost. It steps in when the price dips under a moving mark, steps
// out when it rips over the average cost of what is held, and cuts any
// slice that sinks 1% below its own fill. A pacer keeps the trade count on
// schedule across the full 1,440-bar day: lagging the pace narrows the grid,
// running ahead widens it, and in the final hour it takes any crossing if
// it has barely traded at all. Nothing here looks at a clock, a network, a
// file outside the repository, or any bar the harness has not sent yet; the
// only inputs are the closes, the fills and the account, so two runs on the
// same bars answer the same way.
//
// The numbers were settled on the published 24-hour dev window (2026-12-01
// 18:00 to 2026-12-02 18:00 UTC, BTC +2.87% across it) with a Python copy
// of the harness economics, then confirmed with the kit's official local
// grade: net +$20.89 on $1,000, 116 fills, worst drawdown 1.93%. Simply
// holding the coin through the same window makes +$25.26 on one fill, so
// the grid keeps most of the drift while skimming the swings around it.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const ASSET = 'CBBTC';
const PX_SCALE = 5; // a price p means p / 10^5 USDC
const QT_SCALE = 8; // a qty q means q / 10^8 cbBTC
const QU_SCALE = 6; // quote amounts are micro-USDC

const CFG = {
  /** One slice: $100 of notional. */
  lotQuote: 100_000_000n,
  /** A sale aims at $101 of value at the latest close, clearing the $1 minimum. */
  saleQuote: 101_000_000n,
  /** At most this many $100 slices held at once (at most $800 long). */
  maxLots: 8,
  /** The grid step: 20 bps. */
  step: 0.002,
  /** A slice is cut when the price falls this far under its fill price. */
  cut: 0.01,
  /** The trade pace: this many filled trades per 240 bars, all day long. */
  pace: 20,
  /** The race window is 1,440 one-minute bars. */
  window: 1440,
  /** Endgame: after this many bars, with almost no fills, take any crossing. */
  lateBar: 1380,
  lateMin: 5,
  lateStep: 0.001,
  /** The most slippage an order tolerates from the latest close, as the house bots use. */
  slipBps: 100,
} as const;

/** A price in raw units, as USD. */
function usd(raw: bigint): number {
  return Number(raw) / 10 ** PX_SCALE;
}

/** The quote units (micro-USDC) that `qty` raw units are worth at `price` raw units. */
function worth(qty: bigint, price: bigint): bigint {
  return (qty * price * 10n ** BigInt(QU_SCALE)) / 10n ** BigInt(QT_SCALE + PX_SCALE);
}

/** The raw qty units worth `target` quote units at `price` raw units, truncated. */
function qtyFor(target: bigint, price: bigint): bigint {
  return (target * 10n ** BigInt(QT_SCALE + PX_SCALE)) / (price * 10n ** BigInt(QU_SCALE));
}

interface Slice {
  qty: bigint;
  price: number; // fill price in USD
}

/** The whole trading state, kept in one place so the batch handler stays small. */
class Grid {
  tranches: Slice[] = [];
  trail: number[] = [];
  mark: number | null = null; // last trade/reference close in USD
  fills = 0; // filled orders so far

  /** The average cost of what is held, or null when flat. */
  meanCost(): number | null {
    if (this.tranches.length === 0) return null;
    let q = 0n;
    let v = 0;
    for (const t of this.tranches) {
      q += t.qty;
      v += Number(t.qty) * t.price;
    }
    return q === 0n ? null : v / Number(q);
  }

  /** The highest fill price among the slices held, or null when flat. */
  dearest(): number | null {
    if (this.tranches.length === 0) return null;
    let w = this.tranches[0]!.price;
    for (const t of this.tranches) if (t.price > w) w = t.price;
    return w;
  }

  /** The total qty held. */
  heldQty(): bigint {
    let q = 0n;
    for (const t of this.tranches) q += t.qty;
    return q;
  }

  /** Take `qty` out of the slices, oldest first. */
  dropOldest(qty: bigint): void {
    let left = qty;
    while (left > 0n && this.tranches.length > 0) {
      const first = this.tranches[0]!;
      if (first.qty <= left) {
        left -= first.qty;
        this.tranches.shift();
      } else {
        first.qty -= left;
        left = 0n;
      }
    }
  }

  /** Take `qty` out of the dearest slice, up to that slice. */
  dropDearest(qty: bigint): void {
    let worst = 0;
    for (let i = 1; i < this.tranches.length; i++) {
      if (this.tranches[i]!.price > this.tranches[worst]!.price) worst = i;
    }
    const slice = this.tranches[worst]!;
    if (slice.qty <= qty) {
      this.tranches.splice(worst, 1);
    } else {
      slice.qty -= qty;
    }
  }

  /** Fold the previous batch's fills into the slices. */
  absorb(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.symbol !== ASSET || fill.status !== 'filled') continue;
      this.fills += 1;
      const price = usd(BigInt(fill.price));
      const qty = BigInt(fill.qty);
      if (fill.side === 'buy') {
        // One order may carry several $100 slices; split it into unit lots.
        const unitQty = qtyFor(CFG.lotQuote, BigInt(fill.price));
        let left = qty;
        while (left >= unitQty && unitQty > 0n) {
          this.tranches.push({ qty: unitQty, price });
          left -= unitQty;
        }
        if (left > 0n) this.tranches.push({ qty: left, price });
      } else {
        this.dropOldest(qty);
      }
    }
  }

  decide(state: BarsState, batch: Batch): OrderInput[] {
    this.absorb(batch);

    const bar = batch.bars.find((b) => b.symbol === ASSET);
    if (bar === undefined) return [];
    const closeRaw = BigInt(bar.c);
    const close = usd(closeRaw);
    this.trail.push(close);

    if (state.warmingUp) {
      this.mark = close;
      return [];
    }
    if (this.mark === null) {
      this.mark = close;
      return [];
    }
    const mark = this.mark;

    const held = state.positions.get(ASSET);
    const qtyHeld = held === undefined ? 0n : held.qty;
    const elapsed = state.seq - state.warmupBars;

    // The grid step for this bar: the pacer narrows it while the fill count
    // trails the pace, and widens it while the count runs ahead.
    let step = CFG.step;
    let deficit = 0;
    let endgame = false;
    if (elapsed < CFG.window) {
      const expected = ((elapsed + 1) * CFG.pace) / 240;
      deficit = expected - this.fills;
      if (elapsed > CFG.lateBar && this.fills < CFG.lateMin) {
        step = CFG.lateStep;
        endgame = true;
      } else if (deficit > 4) {
        step = Math.max(0.001, CFG.step - 0.0003 * deficit);
      } else if (deficit > 1) {
        step = Math.max(0.0012, CFG.step * 0.8);
      } else if (deficit < -4) {
        step = Math.min(0.006, CFG.step * 1.25);
      }
    }
    const bounceLoss = Math.min(2 + 0.5 * Math.max(0, deficit), 8);

    const n30 = this.trail.length;
    const tr30 = n30 > 30 ? this.trail[n30 - 1]! / this.trail[n30 - 31]! - 1 : 0;
    const avg = this.meanCost();
    const worst = this.dearest();
    const up = close >= mark * (1 + step);
    const dn = close <= mark * (1 - step);

    const saleQty = (units: number): bigint => {
      const want = qtyFor(CFG.saleQuote * BigInt(units), closeRaw);
      return want < qtyHeld ? want : qtyHeld;
    };
    const saleOk = (q: bigint): boolean => {
      if (q >= qtyHeld && qtyHeld > 0n) return true; // emptying the position is always allowed
      return worth(q, closeRaw) >= CFG.lotQuote;
    };

    // Cut the dearest slice when it has fallen 1% under its fill price.
    if (this.tranches.length > 0 && worst !== null && qtyHeld > 0n && close < worst * (1 - CFG.cut)) {
      const q = saleQty(1);
      if (q > 0n && saleOk(q)) {
        this.dropDearest(q);
        this.mark = close;
        const order: SellInput = { side: 'sell', symbol: ASSET, qty: q, max_slippage_bps: CFG.slipBps };
        return [order];
      }
    }

    // Endgame: almost no fills in the last stretch, take any crossing.
    if (endgame && (up || dn) && this.tranches.length < CFG.maxLots && state.cash >= CFG.lotQuote) {
      if (dn || (up && this.tranches.length < CFG.maxLots / 2)) {
        this.mark = close;
        const order: BuyInput = { side: 'buy', symbol: ASSET, notional_quote_units: CFG.lotQuote, max_slippage_bps: CFG.slipBps };
        return [order];
      }
    }

    // Sell on an up-crossing: at a profit over average cost, or a bounded-loss
    // bounce sale that frees a slot for the next dip.
    if (up && qtyHeld > 0n && this.tranches.length > 0) {
      if (avg !== null && close >= avg * (1 + step)) {
        const k = Math.min(Math.max(1, Math.floor((close / avg - 1) / step)), this.tranches.length);
        const q = saleQty(k);
        if (q > 0n && saleOk(q)) {
          this.dropOldest(q);
          this.mark = close;
          const order: SellInput = { side: 'sell', symbol: ASSET, qty: q, max_slippage_bps: CFG.slipBps };
          return [order];
        }
      } else if (worst !== null && worst > close && worst - close <= bounceLoss * step * close) {
        const q = saleQty(1);
        if (q > 0n && saleOk(q)) {
          this.dropDearest(q);
          this.mark = close;
          const order: SellInput = { side: 'sell', symbol: ASSET, qty: q, max_slippage_bps: CFG.slipBps };
          return [order];
        }
      }
      this.mark = close;
      return [];
    }

    // Buy on a down-crossing, one slice per grid step fallen.
    if (dn) {
      const room = CFG.maxLots - this.tranches.length;
      const afford = Number(state.cash / CFG.lotQuote);
      if (room > 0 && afford > 0) {
        const k = Math.min(Math.max(1, Math.floor((mark / close - 1) / step)), room, afford);
        if (k >= 1) {
          this.mark = close;
          const order: BuyInput = { side: 'buy', symbol: ASSET, notional_quote_units: CFG.lotQuote * BigInt(k), max_slippage_bps: CFG.slipBps };
          return [order];
        }
      }
      this.mark = close;
      return [];
    }

    // Flat and rising with a non-negative 30-bar trend: chase the move.
    if (up && this.tranches.length === 0 && tr30 >= 0 && state.cash >= CFG.lotQuote) {
      this.mark = close;
      const order: BuyInput = { side: 'buy', symbol: ASSET, notional_quote_units: CFG.lotQuote, max_slippage_bps: CFG.slipBps };
      return [order];
    }

    return [];
  }
}

const grid = new Grid();

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    return grid.decide(state, batch);
  },
});

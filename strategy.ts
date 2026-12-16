// Polar Night washout bot for agent-fun/bars-replay/v1 (hourly Solana bars).
//
// Idea, in one breath: in a 72-hour final window with no warm-up, the
// expensive mistake is being fully invested in a falling tape, and the
// second most expensive is sitting in cash through a rising one. So the
// book starts empty and only takes risk on evidence:
//
//   1. Washout entries (the main engine). A name that has fallen at least
//      2.2% in 6 hours and just printed a green hour (a reclaim, not a
//      falling knife) is bought at 25% of equity, deepest washout first,
//      at most 3 names — but only while the washout is idiosyncratic.
//      If the whole basket is down more than 3% in the same 6 hours,
//      that is a market-wide liquidation, not one name overshooting:
//      every candidate is correlated, the mean-reversion premise is
//      weakest exactly then, and on the dev window the bot's worst
//      block came from buying into just such a basket crash (the
//      basket fell 8.5% in 6h around bar 25). So washout entries pause
//      until the basket's 6h return recovers above -3%; exits, the
//      trend leg and clock insurance are unaffected. On the kit's dev
//      window, relative losers over
//      6-24h mean-reverted over the next 6-24h (pooled correlation about
//      -0.15 to -0.33), and 6h drops of 2%+ bounced about +0.8% over the
//      next 6h. Exits are mechanical: +4% take-profit, -6% stop (tight
//      stops kept cutting the bounce before it arrived), a trailing lock
//      once a position has been up 3% (sell on a 1.5% give-back), and a
//      30-hour time stop so a dead name frees its slot.
//   2. Trend participation (the insurance against a rising tape). If the
//      equal-weight basket is up more than 2% since the window opened,
//      its 12h return is still positive, and the book is mostly cash,
//      buy the 12h relative leaders at 25% each. Trend positions run
//      wider (+12% take-profit, 60h time stop, no trailing lock) because
//      their job is to keep up with buy-and-hold, not to scalp a bounce.
//   3. Clock insurance (the guardrail). The scorer needs at least 8
//      trades. From bar 54, if filled trades are still short of 8, buy
//      the most washed-out unheld names at a small 5% size (or sell held
//      names if there is nothing unheld left) until the count is met.
//
// Everything is a pure function of the bar stream: no clock, no network,
// no randomness, no file or environment access. Same bars, same orders.

import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

export const PARAMS = {
  dipHours: 6, // washout lookback
  dipLogReturn: -0.022, // 6h log return at or below this = washed out
  crashBasketLogReturn: -0.03, // basket 6h log return at/below this = systemic crash, pause dip buys
  slowHours: 24, // second washout horizon used only for ranking
  slowWeight: 0.5,
  maxPositions: 3,
  sizeBps: 2500, // 25% of equity per position (the harness weight cap)
  takeProfit: 0.04,
  stopLoss: -0.06,
  trailArm: 0.03,
  trailGiveBack: 0.015,
  holdBars: 30,
  trendBasketLogReturn: 0.02, // basket up >2% since the window opened
  trendHours: 12,
  trendTakeProfit: 0.12,
  trendHoldBars: 60,
  cooldownBars: 3, // bars to wait before re-buying a name just sold
  clockBar: 54, // from here, guarantee the 8-trade guardrail
  clockSizeBps: 500, // 5% of equity for clock-insurance buys
  minTrades: 8,
  maxSlippageBps: 200,
} as const;

type Origin = 'dip' | 'trend' | 'clock';

interface HeldMeta {
  origin: Origin;
  entrySeq: number;
  peakReturn: number;
}

export class PolarNightBot {
  readonly #closes = new Map<string, number[]>();
  readonly #firstOpen = new Map<string, number>();
  readonly #held = new Map<string, HeldMeta>();
  readonly #pendingOrigin = new Map<string, Origin>();
  readonly #cooldownUntil = new Map<string, number>();
  #filledTrades = 0;

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    this.#ingest(state, batch);
    if (state.warmingUp) return [];
    const seq = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // Exits first: a name being sold this bar is never also bought.
    for (const [symbol, position] of state.positions) {
      if (position.qty === 0n || position.cost === 0n) continue;
      const meta = this.#held.get(symbol) ?? { origin: 'dip' as Origin, entrySeq: seq, peakReturn: 0 };
      this.#held.set(symbol, meta);
      const value = state.value(symbol, position.qty);
      const ret = Number(value) / Number(position.cost) - 1;
      meta.peakReturn = Math.max(meta.peakReturn, ret);
      const age = seq - meta.entrySeq;
      const isTrend = meta.origin === 'trend';
      const takeProfit = isTrend ? PARAMS.trendTakeProfit : PARAMS.takeProfit;
      const holdLimit = isTrend ? PARAMS.trendHoldBars : PARAMS.holdBars;
      const trailing =
        !isTrend && meta.peakReturn >= PARAMS.trailArm && ret <= meta.peakReturn - PARAMS.trailGiveBack;
      if (ret >= takeProfit || ret <= PARAMS.stopLoss || age >= holdLimit || trailing) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: PARAMS.maxSlippageBps });
        selling.add(symbol);
        this.#cooldownUntil.set(symbol, seq + PARAMS.cooldownBars);
      }
    }

    let room = PARAMS.maxPositions - state.positions.size + selling.size;
    let cashLeft = (state.cash * 99n) / 100n;
    const buy = (symbol: string, sizeBps: number, origin: Origin): boolean => {
      const wanted = (state.equity * BigInt(sizeBps)) / 10_000n;
      const roomByWeight = state.weightRoom(symbol);
      let spend = wanted < roomByWeight ? wanted : roomByWeight;
      if (spend > cashLeft) spend = cashLeft;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      if (spend <= minNotional) return false;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: spend,
        max_slippage_bps: PARAMS.maxSlippageBps,
      });
      this.#pendingOrigin.set(symbol, origin);
      cashLeft -= spend;
      return true;
    };

    // Clock insurance: guarantee the minimum-trade guardrail with small
    // buys of the most washed-out unheld names (sells only if the whole
    // universe is already held).
    if (seq >= PARAMS.clockBar && this.#filledTrades + orders.length < PARAMS.minTrades) {
      let need = PARAMS.minTrades - this.#filledTrades - orders.length;
      const unheld = [...state.symbols.keys()]
        .filter((s) => !state.positions.has(s) && !selling.has(s))
        .sort((a, b) => this.#logReturn(a, PARAMS.dipHours) - this.#logReturn(b, PARAMS.dipHours));
      for (const symbol of unheld) {
        if (need <= 0) break;
        if (buy(symbol, PARAMS.clockSizeBps, 'clock')) need -= 1;
      }
      for (const [symbol, position] of state.positions) {
        if (need <= 0) break;
        if (selling.has(symbol) || position.qty === 0n) continue;
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: PARAMS.maxSlippageBps });
        selling.add(symbol);
        need -= 1;
      }
      return orders;
    }

    // Washout entries, deepest first. Paused while the whole basket is
    // crashing (6h basket log return at or below the crash line): a
    // name down with everything else is beta, not an overshoot.
    const basketDip = this.#basketLogReturn(PARAMS.dipHours);
    if (room > 0 && (basketDip === null || basketDip > PARAMS.crashBasketLogReturn)) {
      const candidates: { symbol: string; washout: number }[] = [];
      for (const symbol of state.symbols.keys()) {
        if (state.positions.has(symbol) || selling.has(symbol)) continue;
        if ((this.#cooldownUntil.get(symbol) ?? -1) > seq) continue;
        const closes = this.#closes.get(symbol) ?? [];
        if (closes.length <= PARAMS.dipHours) continue;
        const fast = this.#logReturn(symbol, PARAMS.dipHours);
        const reclaim = this.#logReturn(symbol, 1) > 0;
        if (fast > PARAMS.dipLogReturn || !reclaim) continue;
        const slow =
          closes.length > PARAMS.slowHours ? this.#logReturn(symbol, PARAMS.slowHours) : fast;
        candidates.push({ symbol, washout: -(fast + PARAMS.slowWeight * slow) });
      }
      candidates.sort((a, b) => b.washout - a.washout || (a.symbol < b.symbol ? -1 : 1));
      for (const { symbol } of candidates) {
        if (room <= 0) break;
        if (buy(symbol, PARAMS.sizeBps, 'dip')) room -= 1;
      }
    }

    // Trend participation: only when the basket has clearly risen since
    // the window opened, is still rising, and the book is mostly cash.
    if (room > 0 && state.cash * 100n > state.equity * 40n) {
      const basket = this.#basketLogReturn();
      const basketTrend = this.#basketLogReturn(PARAMS.trendHours);
      if (basket !== null && basketTrend !== null && basket > PARAMS.trendBasketLogReturn && basketTrend > 0) {
        const leaders = [...state.symbols.keys()]
          .filter(
            (s) =>
              !state.positions.has(s) &&
              !selling.has(s) &&
              (this.#cooldownUntil.get(s) ?? -1) <= seq &&
              !orders.some((o) => o.symbol === s),
          )
          .sort(
            (a, b) =>
              this.#logReturn(b, PARAMS.trendHours) - this.#logReturn(a, PARAMS.trendHours) ||
              (a < b ? -1 : 1),
          );
        for (const symbol of leaders) {
          if (room <= 0) break;
          if (buy(symbol, PARAMS.sizeBps, 'trend')) room -= 1;
        }
      }
    }

    return orders;
  }

  #ingest(state: BarsState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      this.#filledTrades += 1;
      if (fill.side === 'buy') {
        this.#held.set(fill.symbol, {
          origin: this.#pendingOrigin.get(fill.symbol) ?? 'dip',
          entrySeq: state.seq - state.warmupBars,
          peakReturn: 0,
        });
        this.#pendingOrigin.delete(fill.symbol);
      } else {
        this.#held.delete(fill.symbol);
      }
    }
    for (const bar of batch.bars) {
      const closes = this.#closes.get(bar.symbol) ?? [];
      closes.push(Number(bar.c));
      this.#closes.set(bar.symbol, closes);
      if (!this.#firstOpen.has(bar.symbol)) this.#firstOpen.set(bar.symbol, Number(bar.o));
    }
  }

  #logReturn(symbol: string, hours: number): number {
    const closes = this.#closes.get(symbol) ?? [];
    if (closes.length <= hours) return 0;
    return Math.log(closes[closes.length - 1]! / closes[closes.length - 1 - hours]!);
  }

  /** Equal-weight basket log return since the first open, or over `hours`. */
  #basketLogReturn(hours?: number): number | null {
    let sum = 0;
    let count = 0;
    for (const [symbol, closes] of this.#closes) {
      if (closes.length === 0) continue;
      if (hours === undefined) {
        const first = this.#firstOpen.get(symbol);
        if (first === undefined || first <= 0) continue;
        sum += Math.log(closes[closes.length - 1]! / first);
      } else {
        if (closes.length <= hours) return null;
        sum += this.#logReturn(symbol, hours);
      }
      count += 1;
    }
    return count === 0 ? null : sum / count;
  }
}

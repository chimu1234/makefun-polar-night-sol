// Synthetic-stream tests for the washout bot. Run: node --test
import assert from 'node:assert/strict';
import test from 'node:test';
import { BarsState, type Batch, type Hello } from '../vendor/makefun-bars.ts';
import { PolarNightBot } from '../strategy.ts';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const SCALE = 1_000_000_000; // price_scale 9 in these fixtures

function hello(): Hello {
  return {
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '1',
    symbols: SYMBOLS.map((symbol) => ({ symbol, mint: 'x', price_scale: 9, qty_scale: 6 })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: '10000000000' },
    bar_interval: '1h',
    first_close_ms: 0,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
    latency_bars: 1,
  };
}

/** Feed price paths (USDC per unit, one array per symbol) bar by bar. */
function run(paths: Record<string, number[]>, fillsAt: Record<number, Batch['fills']> = {}, accountAt: Record<number, Batch['account']> = {}) {
  const state = new BarsState(hello());
  const bot = new PolarNightBot();
  const replies: ReturnType<PolarNightBot['onBatch']>[] = [];
  const bars = Math.max(...Object.values(paths).map((p) => p.length));
  for (let seq = 0; seq < bars; seq += 1) {
    const batch: Batch = {
      type: 'batch',
      seq,
      t: seq * 3_600_000,
      bars: SYMBOLS.filter((s) => paths[s]?.[seq] !== undefined).map((s) => {
        const px = String(Math.round(paths[s]![seq]! * SCALE));
        return { symbol: s, t: seq * 3_600_000, o: px, h: px, l: px, c: px, v: null, o_depth: ['10000000000000'], c_depth: ['10000000000000'] };
      }),
      fills: fillsAt[seq] ?? [],
      account: accountAt[seq] ?? { cash_quote_units: '10000000000', positions: [], equity_quote_units: '10000000000' },
    };
    state.applyBatch(batch);
    replies.push(bot.onBatch(state, batch));
  }
  return replies;
}

const flat = (n: number, px = 100) => Array.from({ length: n }, () => px);

test('buys a washed-out name only on a green reclaim hour', () => {
  // SOL falls 3% over 6 hours, then prints a green hour: buy.
  const sol = [100, 99.4, 98.8, 98.2, 97.6, 97.0, 97.3];
  const paths = Object.fromEntries(SYMBOLS.map((s) => [s, s === 'SOL' ? sol : flat(7)]));
  const replies = run(paths);
  const last = replies[replies.length - 1]!;
  assert.equal(last.length, 1);
  assert.equal(last[0]!.side, 'buy');
  assert.equal(last[0]!.symbol, 'SOL');
  // 25% of the 10,000 USDC equity, in micro-USDC.
  assert.equal((last[0] as { notional_quote_units: bigint }).notional_quote_units, 2_500_000_000n);
});

test('pauses washout buys in a systemic crash (whole basket down >3% in 6h)', () => {
  // Every name falls ~4% over 6 hours, then prints a green hour. Each
  // name individually looks washed out with a reclaim, but the basket
  // 6h log return is about -3.8%, past the -3% crash line: no buys.
  const crash = [100, 99.2, 98.4, 97.6, 96.8, 96.0, 96.3];
  const paths = Object.fromEntries(SYMBOLS.map((s) => [s, crash]));
  const replies = run(paths);
  assert.deepEqual(replies[replies.length - 1], []);
});

test('does not catch a falling knife (no reclaim, no buy)', () => {
  const sol = [100, 99.4, 98.8, 98.2, 97.6, 97.0, 96.6];
  const paths = Object.fromEntries(SYMBOLS.map((s) => [s, s === 'SOL' ? sol : flat(7)]));
  const replies = run(paths);
  assert.deepEqual(replies[replies.length - 1], []);
});

test('sells at the +4% take-profit', () => {
  const sol = [...flat(7), 105];
  const paths = Object.fromEntries(SYMBOLS.map((s) => [s, s === 'SOL' ? sol : flat(8)]));
  // Hold 25 SOL bought for 2,500 USDC (cost incl. fees); now worth 2,625.
  const account: Batch['account'] = {
    cash_quote_units: '7500000000',
    positions: [{ symbol: 'SOL', qty: '25000000', cost_quote_units: '2500000000' }],
    equity_quote_units: '10125000000',
  };
  const replies = run(paths, {}, { 7: account });
  const last = replies[replies.length - 1]!;
  assert.equal(last.length, 1);
  assert.equal(last[0]!.side, 'sell');
  assert.equal(last[0]!.symbol, 'SOL');
});

test('clock insurance guarantees the 8-trade guardrail from bar 54', () => {
  const paths = Object.fromEntries(SYMBOLS.map((s) => [s, flat(56)]));
  const replies = run(paths);
  const at54 = replies[54]!;
  assert.equal(at54.length, 7); // one small buy per unheld name: 7 of the 8
  assert.ok(at54.every((o) => o.side === 'buy'));
  assert.equal((at54[0] as { notional_quote_units: bigint }).notional_quote_units, 500_000_000n);
});

test('trend participation buys leaders when the basket is up >2%', () => {
  // Whole basket rises steadily for 13 hours (+3.9%); WIF leads.
  const rising = (step: number) => Array.from({ length: 14 }, (_, i) => 100 * (1 + step) ** i);
  const paths = Object.fromEntries(SYMBOLS.map((s) => [s, rising(s === 'WIF' ? 0.005 : 0.003)]));
  const replies = run(paths);
  const buys = replies.flat().filter((o) => o.side === 'buy');
  assert.ok(buys.length >= 1);
  assert.equal(buys[0]!.symbol, 'WIF');
});

test('deterministic: the same stream gives byte-identical orders', () => {
  const sol = [100, 99.4, 98.8, 98.2, 97.6, 97.0, 97.3, 98.0, 97.5];
  const paths = Object.fromEntries(SYMBOLS.map((s) => [s, s === 'SOL' ? sol : flat(9)]));
  const a = JSON.stringify(run(paths), (_, v) => (typeof v === 'bigint' ? v.toString() : v));
  const b = JSON.stringify(run(paths), (_, v) => (typeof v === 'bigint' ? v.toString() : v));
  assert.equal(a, b);
});

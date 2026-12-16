# 6-Hour Washout Reclaim — Buy −2.2% in 6h on a Green Hour (Paused if Basket −3%/6h), 3 Names at 25%, +4% / −6% / 30h Exits, Trend Leg if Basket +2%

[![make.fun bounty](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/chimu1234/makefun-polar-night-sol/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/chimu1234/makefun-polar-night-sol/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

Entry for [Polar Night SOL Hourly Sprint](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
on make.fun: a deterministic paper-trading bot for the `bars-replay/v1`
template (10,000 USDC paper capital, hourly bars for FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF, 1-bar fill latency, 10 bps fee + 5 bps
slippage, 25% max weight per name, no shorts or leverage). Paper money
only; no real funds are traded.

## How it trades

The final window is 72 hours with no warm-up, so the book starts empty
and only takes risk on evidence:

- **Washout entries** — a name down at least 2.2% over 6 hours that just
  printed a green hour (a reclaim, not a falling knife) is bought at 25%
  of equity, deepest washout first (ranked on the 6h drop plus half the
  24h drop), at most 3 names at once. On the kit's dev window, relative
  losers over 6–24h mean-reverted over the next 6–24h, and 6h drops of
  2%+ bounced over the next 6h; momentum-chasing variants lost money on
  the same data.
- **Systemic-crash pause** — washout entries pause while the whole
  equal-weight basket is down more than 3% over the same 6 hours. A name
  falling with everything else is beta in a market-wide liquidation, not
  an idiosyncratic overshoot, and every candidate is correlated exactly
  then. On the dev window the basket fell 8.5% in 6h around bar 25 and
  buying into that crash produced the bot's worst block; with the pause,
  dev PnL rose and drawdown fell (below), and the result is identical
  for any crash line from −2.5% to −4%, so it is a plateau, not a
  knife-edge fit. Exits, the trend leg and clock insurance still run
  during a pause.
- **Mechanical exits** — +4% take-profit, −6% stop (tighter stops kept
  cutting the bounce before it arrived; a −3.5% stop roughly halved the
  dev result), a trailing lock once a position has been up 3% (sell on a
  1.5% give-back), and a 30-hour time stop. A sold name cools down for 3
  bars before it can be re-bought.
- **Trend participation** — if the equal-weight basket is up more than
  2% since the window opened, its 12h return is still positive, and the
  book is mostly cash, the bot buys the 12h relative leaders at 25%
  each, running them wider (+12% take-profit, 60h time stop, no trailing
  lock). This leg exists so a rising tape does not leave the book in cash
  behind buy-and-hold; it never fired on the dev window.
- **Clock insurance** — the scorer needs at least 8 trades, so from bar
  54 any shortfall is filled with small 5% buys of the most washed-out
  unheld names.

The bot is a pure function of the bar stream: no clock, no network, no
randomness, no writes. Same input, same orders, byte for byte.

## Layout

- `main.ts` — entry point; the grader runs `node main.ts` and speaks
  `agent-fun/bars-replay/v1` on stdin/stdout.
- `strategy.ts` — the whole strategy (washout, trend leg, clock, exits).
- `vendor/makefun-bars.ts` — the kit SDK, vendored byte for byte.
- `tests/strategy.test.ts` — synthetic-stream tests (`node --test`).

## Local grade

On the kit's published dev window (136 hourly bars, `grade-local`,
process driver): net PnL **+357.59 USDC** on 10,000 (+3.58%, 90%
interval +128.33 … +604.94 USDC), 15 trades over 5 symbols, win rate
77.8%, max drawdown 2.53%, exposure 34.4%, guardrails met, 0 rejected
orders, and the regrade reproduced the action log byte for byte. Before
the systemic-crash pause the same grade was +319.84 USDC, 13 trades,
62.5% win rate, 3.41% max drawdown. The buy-and-hold baseline on the
same window lost −869.34 USDC.

Caveats, stated plainly: the dev window is one falling tape, which is
exactly the regime this design is built for — a defensive book that
buys washouts looks good when the basket falls 8.7%. The final window is
a fresh 72 hours after entries close; in a strong rising tape the trend
leg only starts buying after the basket is already up 2%, so the bot
will lag buy-and-hold there and may not qualify for a prize. This is a
calibration result, not a promise.

## License

MIT — see [LICENSE](LICENSE).

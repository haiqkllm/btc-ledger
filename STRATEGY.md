# STRATEGY.md — Slow-trend BTC Ledger bot

## What the bot does

The bot trades ETH, SOL and RAY against BTC on 15-minute candles. It starts
with 1 BTC and its only goal is the competition score: final BTC × (1 − worst
drawdown). It is long an asset only while that asset's 18-hour trend against
BTC is up, and otherwise sits in BTC.

## The signal

For each asset, independently, the bot keeps the BTC-quoted closes and
computes the 72-step (18-hour) log return:

```
r = ln(close_now / close_72_steps_ago)
```

72 steps was chosen because it is long enough that a flat, noisy day does not
trigger it, and short enough to catch a real multi-day trend. In the practice
window the 24-hour returns of the three assets flipped sign only 7–17 times
in 192 windows (trends persist for a day or two), while 6-hour returns
flipped 23–44 times (noise). A fast signal whipsaws; an 18-hour signal does
not.

## The rules

- **Enter.** When flat in an asset and `r > +0.5%`, buy 33% of total
  holdings in that asset (33% × 3 assets = 99% at most). The buy is sized
  down to what the BTC balance can actually afford after reserving the buys
  still waiting to fill, and skipped if the affordable size is under the 20%
  minimum trade. No new position is opened after step 260 (of 288): a trade
  that late has no time to earn its 0.3% fee back.
- **Exit.** When holding and `r < −2%` for two steps in a row, or `r < −3%`
  on a single step, sell the whole position (100%). One dipping candle is
  noise — the exit needs confirmation — but a −3% eighteen-hour return is a
  slide worth stepping out of at once.
- **Otherwise hold.** Before the first 72 closes there is no trend to read,
  so the bot holds. There is no stop-loss and no trailing stop: the slow
  trend exit is the drawdown control, and adding a stop only added churn in
  backtesting.

## The ledger

The bot tracks its own books in exact BigInt arithmetic, mirroring the
engine: BTC balance, holdings per asset, pending orders, the 0.3% fee, and
total holdings E (BTC plus every position at its latest close). An order
decided on an asset's line fills at that asset's next candle open, so the bot
applies each pending fill when the asset's next line arrives (and drops the
order, changing nothing, if that line is more than one step later — the
engine rejected it for no candle). Prices are integers wherever an amount is
at stake; only the log return uses floating point, and it is deterministic,
so two runs on the same candles give identical decisions. No randomness, no
clock, no network.

## Why this shape

The score multiplies final BTC by (1 − drawdown), so risk control matters as
much as return. A 10% gain kept with a 2% drawdown (score 1.078) beats a 12%
gain with a 10% drawdown (1.008). Buy-and-hold wins when the window trends
up and loses badly when it trends down; a momentum bot that trades every
candle bleeds fees and drawdown in every regime. The slow-trend bot gives up
a little upside in an uptrend (it enters after the trend confirms) to avoid
riding a slide in a downtrend.

## Backtests (exact ledger mechanics: next-open fills, 0.3% fee, end-of-window liquidation)

Practice window, 2026-12-01 00:15Z – 2026-12-04 00:00Z, 288 steps:

| Strategy | Score | Final BTC | Worst drawdown | Filled trades |
| --- | --- | --- | --- | --- |
| This bot | **1.0427** | 1.0673 | 2.31% | 5 |
| Buy-and-hold, 33% each | 1.0544 | 1.0809 | 2.45% | 3 |
| Kit momentum baseline | 0.6209 | 0.7880 | 21.20% | 440 |
| Hold (no trades) | 1.0000 | 1.0000 | 0.00% | 0 (prize-ineligible) |

Stability on the practice window: first half score 0.9786, second half
1.0497 (the bot held through the flat first half and rode the second-half
rally). Robustness on synthetic windows cut from the same data: time-reversed
(a downtrend) 0.9651, sign-flipped returns (a downtrend) 0.8979, block-
bootstrapped choppy windows 0.83–0.89. Buy-and-hold scores 0.82–0.83 on the
downtrend windows and the momentum baseline 0.55–0.65 everywhere. No
parameter set was picked on a single sharp peak: neighbouring settings
(lookback 48–96, entry +0.5–1%, exit −1–−2%) land in the same band
(practice 1.01–1.04, downtrend windows 0.90–0.97), and this setting was
chosen for the best balance of uptrend score and downtrend protection, with
the fewest trades.

## Limits

The bot answers every line, exits when stdin closes, and runs in well under
a second on the practice window (limit 300 s). It reads only its stdin
candles and writes only its decision lines.

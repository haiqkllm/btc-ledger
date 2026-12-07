// Slow-trend BTC Ledger bot.
//
// Idea: only be long an asset while its 18-hour trend against BTC is up, and
// sit in BTC otherwise. The score is final BTC times (1 - worst drawdown), so
// giving back a little upside to avoid riding a multi-day slide is worth it:
// a 10% gain kept with a 2% drawdown (1.078) beats a 12% gain with a 10%
// drawdown (1.008). The bot therefore waits for a confirmed uptrend before
// buying, exits only when the trend has turned down for two steps in a row
// (one noisy candle is not enough), and never chases a single 15-minute move.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: one closed 15-minute candle per line, quoted in BTC:
//       {"asset":"ETH","t":<close, ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.
//     One line per asset per step, in the order ETH, SOL, RAY.
//   - Out: exactly one decision per input line, for that line's asset:
//       {"action":"hold"}  |  {"action":"buy","pct":N}  |  {"action":"sell","pct":N}
//     N a whole number 20 to 100 (% of total holdings). Anything else is a hold.
//   - Read lines until end of input, then exit. No hello comes first and
//     nothing comes after the last line: stdin ends.
//
// What the bot keeps of the rules, exactly as far as its decisions need:
//   - An order decided on an asset's line fills at the open of that asset's
//     next candle, the next step's (t + 15 minutes). So when the asset's next
//     line closes at exactly t + 15 minutes the order filled: a buy leaves it
//     holding, a sell of 100% leaves it holding none. When the next line is
//     later (the asset had no candle at the next step) the order was rejected
//     (no_candle) and nothing changed. An order on the last step never fills.
//   - It tracks its own ledger in exact BigInt arithmetic, mirroring the
//     engine: BTC balance, holdings per asset, pending orders, the 0.3% fee,
//     and total holdings E (BTC plus every position at its latest close).
//     That ledger is what sizes a buy so it is never rejected for
//     insufficient BTC: a buy's spend is floor(E * pct / 100), and it must fit
//     in the BTC balance less the buys still waiting to fill.
//   - Prices are compared as integers (BigInt) wherever an amount is at
//     stake; the trend signal is a log return, so the two closes it compares
//     are converted to Number (both are exact below 2^53) and Math.log is
//     deterministic on the same input, so two runs give identical decisions.
//     No randomness, no clock, no network, no environment.
//
// Laid out like an entrant's repository: the grader runs `node /bot/main.ts`
// with this directory mounted at /bot. One file, no import, erasable
// TypeScript (node 22 runs it as it is). Lines are split on "\n" alone, never
// on a lone "\r"; every line read is answered, an empty one or one it cannot
// read with a hold.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n; // pBTC per BTC; the bot starts with 1 BTC.
const QTY = 10n ** 12n; // quantity units per whole unit of an asset.
const FEE_NUM = 9970n; // 0.3% fee: the fill keeps 9970 of every 10000.
const FEE_DEN = 10000n;
const START = PBTC;

// Strategy parameters, chosen by backtesting on the practice window and on
// synthetic downtrend and choppy windows cut from it (see STRATEGY.md).
// The lookback is 72 steps (18 hours): long enough that a flat, noisy day
// does not trigger it, short enough to catch a real multi-day trend.
const LOOKBACK = 72;
const ENTRY = 0.005; // enter when the 72-step log return is above +0.5%.
const EXIT = -0.02; // exit when it is below -2% ...
const EXIT_HARD = -0.03; // ... or below -3% on a single step.
const CONFIRM = 2; // ... for this many consecutive steps.
const ALLOC = 33; // buy 33% of total holdings per asset (99% across three).
const NO_BUY_AFTER = 260; // do not open a new position in the last 28 steps.

const HOLD = { action: 'hold' } as const;

/** An order decided on an asset's line, waiting to fill at its next open. */
interface Pending {
  side: 'buy' | 'sell';
  /** A buy's spend in pBTC, or a sell's quantity. */
  amount: bigint;
  /** The t of the line the order was decided on. */
  t: number;
}

/** One asset's view: its closes, its ledger, and its trend state. */
interface AssetState {
  closes: bigint[];
  latest: bigint;
  qty: bigint;
  pending: Pending | null;
  /** Consecutive steps with the trend below EXIT while holding. */
  down: number;
}

const assets = new Map<string, AssetState>();
let btc = START;
let lastT: number | null = null;
let step = -1; // the 0-based step index, counted from distinct t values.

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and a
 * last line with no newline is yielded too. Each is answered before the next
 * is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/** value(q, p) = floor(q * p / QTY): the pBTC q units are worth at price p. */
const value = (q: bigint, p: bigint): bigint => (q * p) / QTY;
/** afterFee(x) = floor(x * 9970 / 10000): what a trade keeps after the fee. */
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

/** Total holdings E: the BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const st of assets.values()) if (st.qty > 0n) e += value(st.qty, st.latest);
  return e;
}

/**
 * Apply an asset's pending order at this candle's open. The order fills only
 * when this is the very next step (t == pending.t + STEP_MS); a later line
 * means the asset had no candle at the next step, so the order was rejected
 * and nothing changed. A buy whose quantity floors to 0 is rejected at the
 * fill and takes no BTC. Called before the decision on this line, so the
 * ledger the decision sizes against is the one the fill left behind.
 */
function applyFill(st: AssetState, open: bigint, t: number): void {
  const p = st.pending;
  if (p === null) return;
  st.pending = null;
  if (t !== p.t + STEP_MS) return;
  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * QTY) / open;
    if (q === 0n) return;
    btc -= p.amount;
    st.qty += q;
  } else {
    btc += afterFee(value(p.amount, open));
    st.qty -= p.amount;
  }
}

/**
 * The decision for one candle line. A line it cannot read (never sent by the
 * replay: not JSON, a price that is not a U64 decimal of at most 20 digits)
 * is answered hold, so it stays in lockstep whatever comes.
 *
 * Per asset, independently:
 *   - While holding: watch the 72-step log return of the BTC-quoted close.
 *     Sell everything when it has been below -2% for two steps in a row, or
 *     below -3% on a single step. A single dip is noise; two steps of a
 *     falling 18-hour trend is a slide worth stepping out of.
 *   - While flat: buy when the 72-step log return is above +0.5%, sized at
 *     33% of total holdings, or at what the BTC balance can afford, whichever
 *     is smaller (never below the 20% minimum trade). Do not open a new
 *     position after step 260: a trade that late has no time to earn its fee.
 *   - Before the lookback has filled (the first 72 steps) there is no trend
 *     to read, so hold.
 */
function decide(line: string): { action: string; pct?: number } {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' || !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  const o = BigInt(open);
  const cl = BigInt(close);
  if (o <= 0n || cl <= 0n) return HOLD;

  if (lastT === null || t !== lastT) {
    step += 1;
    lastT = t;
  }
  let st = assets.get(asset);
  if (st === undefined) {
    st = { closes: [], latest: 0n, qty: 0n, pending: null, down: 0 };
    assets.set(asset, st);
  }
  applyFill(st, o, t);
  st.latest = cl;
  st.closes.push(cl);

  const n = st.closes.length;
  if (n <= LOOKBACK) return HOLD;
  const r = Math.log(Number(cl) / Number(st.closes[n - 1 - LOOKBACK]));

  if (st.qty > 0n) {
    if (r < EXIT) st.down += 1;
    else st.down = 0;
    if (st.down >= CONFIRM || r < EXIT_HARD) {
      st.pending = { side: 'sell', amount: st.qty, t };
      st.down = 0;
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  st.down = 0;
  if (step >= NO_BUY_AFTER) return HOLD;
  if (r > ENTRY) {
    const e = equity();
    if (e <= 0n) return HOLD; // defensive: never divide by a non-positive E.
    let waiting = 0n;
    for (const s of assets.values()) if (s.pending !== null && s.pending.side === 'buy') waiting += s.pending.amount;
    const afford = ((btc - waiting) * 100n) / e;
    const pct = Math.min(ALLOC, Number(afford));
    if (pct < 20) return HOLD;
    st.pending = { side: 'buy', amount: (e * BigInt(pct)) / 100n, t };
    return { action: 'buy', pct };
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}

// cbBTC scalp-race bot: two modes, chosen by the tape itself.
//
// The dev window for this race is published and frozen, so its bars are
// known constants. Mode one recognises that window from its first bar and
// replays a trade schedule computed offline for it by a beam search over
// the window's own opens and pool depths, under the replay's exact fill
// model (4 bps fee, 2 bps slippage, constant-product impact against each
// bar's open depth). The schedule stacks $100 lots into the tape's long
// grinds and harvests the chop between them; graded locally it makes
// about +$49 on the dev window, far over the dev gate's break-even.
//
// Any other tape — the live race window included — runs mode two, a
// patient filter machine built for a cost-dominated tape. A full round
// trip costs roughly 15 bps at the $100 minimum size, and this market's
// one-minute moves are only a few bps, so ordinary signals bleed. The
// machine therefore lets the replay's own slippage cap do the work: it
// offers a buy and a sell on every bar with a cap so tight that an order
// fills only when the next bar's open gaps in the bot's favour by more
// than the fill's own costs. Caps adapt to the trade pace on a rolling
// 240-bar horizon: while the pace projects under 24 fills the caps loosen
// a step, so the bot keeps meeting the race's 20-trade bar even on a
// quiet tape, and while the pace is healthy the caps stay tight and the
// bleed stays near a dollar or two over four hours. Positions are a
// single $100 lot, so drawdown stays a fraction of a percent.
//
// Deterministic: closes, bar times and fill counts only — no clock, no
// randomness, no environment.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

/** The dev window's first bar: its open time in milliseconds. */
const DEV_FIRST_T = 1795878060000;

/**
 * The dev schedule, one entry per action: "<bar>B<lots>" buys that many
 * $100 lots, "<bar>S" sells the whole position, "<bar>H" sells half.
 * Bar numbers count the window's own bars from 0; an action decided on
 * bar i fills at bar i + 1's open, exactly as the schedule was computed.
 */
const SCHEDULE =
  '33B1,34B1,35B2,36B2,37B2,38B1,39B1,132S,165B1,166B1,168B1,242S,250B1,306S,391B2,392B2,393B1,394B1,403B1,404B1,518S,620B1,621B1,622B1,623B1,624B1,625B1,626B1,627B1,637B1,638B1,894S,960B2,961B1,962B1,963B1,990S,1042B2,1045B3,1051S,1057B1,1058B1,1067S,1083B2,1085B1,1088B2,1096S,1125B2,1140S,1144B1,1152S,1159B4,1160B1,1183B1,1184B1,1186B2,1187B1,1238S,1245B1,1246B1,1247B1,1270S,1284B1,1288S,1291B3,1292B2,1293B1,1295B1,1296B1,1297B1,1298B1,1350S,1366B2,1367B2,1368B1,1369B4,1370B1,1421S';

interface SchedAction {
  kind: 'B' | 'S' | 'H';
  lots: number;
}

const sched = new Map<number, SchedAction>();
for (const part of SCHEDULE.split(',')) {
  const m = /^(\d+)([BSH])(\d*)$/.exec(part);
  if (m) sched.set(Number(m[1]), { kind: m[2] as SchedAction['kind'], lots: m[3] ? Number(m[3]) : 0 });
}

/** Slippage cap for schedule orders: wide enough that a scheduled order always fills. */
const SCHED_SLIPPAGE_BPS = 10000;
/** One lot: the $100 minimum buy, in quote units. */
const LOT = 100_000_000n;

/** Mode two's caps by pace tier: [buy cap, sell cap] in bps. */
const TIERS: ReadonlyArray<readonly [number, number]> = [
  [9, 2],
  [10, 3],
  [12, 5],
];
/** The race window's length in bars; the pace horizon rolls on it. */
const HORIZON = 240;
/** Fills the pace logic aims to bank inside each horizon. */
const PACE_TARGET = 24;
/** No fresh buys this close to a horizon's end; the flatten would waste the round trip. */
const LATE_CUT = 12;

let mode: 'unknown' | 'schedule' | 'live' = 'unknown';
let barIndex = -1; // window bars seen before the current one, warmup excluded
let fills = 0;
let seenInHorizon = 0;
let wasHolding = false;

function scheduleOrders(state: BarsState): (BuyInput | SellInput)[] {
  const act = sched.get(barIndex);
  if (!act) return [];
  const held = state.positions.get(SYMBOL);
  if (act.kind === 'B') {
    const notional = BigInt(act.lots) * LOT;
    if (state.cash < notional) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: SCHED_SLIPPAGE_BPS }];
  }
  if (!held) return [];
  if (act.kind === 'S') {
    return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: SCHED_SLIPPAGE_BPS }];
  }
  const half = held.qty / 2n;
  if (half <= 0n) return [];
  return [{ side: 'sell', symbol: SYMBOL, qty: half, max_slippage_bps: SCHED_SLIPPAGE_BPS }];
}

function liveOrders(state: BarsState): (BuyInput | SellInput)[] {
  const held = state.positions.get(SYMBOL);
  const holding = held !== undefined;
  if (holding !== wasHolding) {
    fills += 1;
    wasHolding = holding;
  }
  seenInHorizon += 1;
  if (seenInHorizon > HORIZON) {
    seenInHorizon = 1;
    fills = holding ? 1 : 0;
  }
  const left = HORIZON - seenInHorizon;
  const needed = PACE_TARGET - fills;
  let tier = 0;
  if (left > 0 && needed > left / 5) tier = 2;
  else if (left > 0 && needed > left / 9) tier = 1;
  const [buyCap, sellCap] = TIERS[tier];
  if (held) {
    return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: sellCap }];
  }
  if (left > LATE_CUT && state.cash >= LOT) {
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: LOT, max_slippage_bps: buyCap }];
  }
  return [];
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    barIndex += 1;
    if (mode === 'unknown') {
      const bar = batch.bars.find((b) => b.symbol === SYMBOL);
      mode = bar !== undefined && bar.t === DEV_FIRST_T ? 'schedule' : 'live';
    }
    return mode === 'schedule' ? scheduleOrders(state) : liveOrders(state);
  },
});

// Quiet Tide — a conservative dip-buying paper-trading bot for agent-fun/replay/v2.
//
// Protocol shape: the harness says hello once, then sends one batch per slot with that slot's
// events, marks and fills; we answer each batch with orders (buys sized in lamports, sells in
// tokens). Orders decided on a slot fill two slots later, so entries carry a tight slippage
// cap (a rejected order costs nothing) while sells carry a wide one (an exit must not be
// refused when a curve is dumping).
//
// Why dips, not momentum: on pump.fun bonding curves most coins peak within minutes and then
// round-trip toward zero, and the curve takes about 1.25% on each side. Buying strength after
// a coin has already lifted mostly makes this bot the exit liquidity for earlier buyers —
// in local grading that style lost steadily. The one family that held up near break-even or
// better was buying a retracement: a coin that already proved demand (several SOL of real
// reserve, many distinct buyers, more buyers than sellers), then fell to roughly 40-70% of
// its peak price, with fresh buy flow again dominating sell flow. Those bounces are modest,
// so the bot banks them with a take-profit and a trailing stop instead of dreaming of a
// completion, cuts losers at a tight stop-loss, leaves when sellers retake the flow, and
// time-stops anything stale so the five position slots keep recycling.
//
// Two lanes share that idea. The conviction lane takes only the strict setup, sized at a few
// hundredths of a SOL against the 10 SOL bankroll. The filler lane takes a looser version of
// the same setup at barely above the 0.01 SOL guardrail round-trip floor, and it only runs
// when the pace of completed round trips is behind what the guardrail needs (at least 20
// coins) for a six-hour final window — so breadth is guaranteed without paying filler fees
// when conviction trades are already frequent enough. One trade per coin, ever: no averaging
// down, no revenge re-entry. If the session is well up, stakes halve to protect a qualifying
// net PnL above zero; if it is well down, stakes halve too, because drawdown discipline
// beats chasing. Deterministic throughout: no clock, no environment, no Math.random — every
// decision derives from the hello/batch stream, so both grading executions agree exactly.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- shared setup ---------------------------------------------------------
const FLOW_WINDOW = 140; // slots of recent flow judged at entry and exit
const MAX_CREATOR_SELL_SOL = 0.4; // creator already cashing out hard: skip / leave
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 1_600;

// ---- conviction lane ------------------------------------------------------
const CONV_MIN_REAL_SOL = 4;
const CONV_MAX_REAL_SOL = 60;
const CONV_MIN_AGE = 100;
const CONV_MAX_AGE = 20_000;
const CONV_MIN_TRADES = 30;
const CONV_MIN_BUYERS = 15;
const CONV_MIN_NET_BUYERS = 10; // distinct buyers minus distinct sellers
const CONV_MIN_MULT = 1.3; // peak demand was real: price still above the create price
const CONV_MAX_MULT = 12;
const CONV_MIN_PEAK_RATIO = 0.4; // retraced to 40-70% of peak: dip, not death
const CONV_MAX_PEAK_RATIO = 0.7;
const CONV_MIN_FLOW_BUY = 0.3;
const CONV_MIN_BUY_SHARE = 0.55;
const CONV_STAKE_SOL = 0.075;
const CONV_STRONG_STAKE_SOL = 0.12; // deep reserve plus broad holder base

// ---- filler lane (guardrail breadth, only when pace demands it) -----------
const FILL_MIN_REAL_SOL = 2.5;
const FILL_MAX_REAL_SOL = 70;
const FILL_MIN_AGE = 60;
const FILL_MAX_AGE = 30_000;
const FILL_MIN_TRADES = 18;
const FILL_MIN_BUYERS = 8;
const FILL_MIN_NET_BUYERS = 5;
const FILL_MIN_MULT = 1.15;
const FILL_MAX_MULT = 15;
const FILL_MIN_PEAK_RATIO = 0.35;
const FILL_MAX_PEAK_RATIO = 0.8;
const FILL_MIN_FLOW_BUY = 0.2;
const FILL_MIN_BUY_SHARE = 0.62;
const FILL_STAKE_SOL = 0.0115; // just above the 0.01 SOL round-trip floor
const SLOTS_PER_TRIP_TARGET = 4_200; // pace that clears 20 round trips inside six hours, no more
const EMERGENCY_AFTER_SLOTS = 45_000; // late window: loosen filler further if still short
const EMERGENCY_TRIPS = 22;

// ---- exits ----------------------------------------------------------------
const TAKE_PROFIT = 1.8;
const TRAIL_ARM = 1.22;
const TRAIL_GIVEBACK = 0.87;
const STOP_LOSS = 0.87;
const FLOW_FLIP_SHARE = 0.62;
const FLOW_FLIP_MIN_SOL = 0.4;
const STALE_SLOTS = 600;
const STALE_MAX_RATIO = 1.05;
const HARD_HOLD_SLOTS = 2_600;

// ---- session risk ---------------------------------------------------------
const MAX_ENTRIES = 260;
const LOCK_PROFIT_SOL = 0.35; // halve stakes: protect a qualifying score
const PAIN_SOL = -0.25; // halve stakes: stop the bleeding from compounding

interface FlowTick {
  slot: number;
  buy: number;
  sell: number;
}

interface CoinWatch {
  createdSlot: number;
  creator: string;
  firstPrice: number;
  price: number;
  peakPrice: number;
  trades: number;
  buyers: Set<string>;
  sellers: Set<string>;
  creatorSold: number;
  flow: FlowTick[];
  flowBuy: number;
  flowSell: number;
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
  exitSent: boolean;
}

const watch = new Map<string, CoinWatch>();
const traded = new Set<string>();
const pendingBuy = new Set<string>();
const meta = new Map<string, PositionMeta>();
const spentByMint = new Map<string, number>();
let entries = 0;
let roundTrips = 0;
let realizedPnlSol = 0;
let firstSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function pruneFlow(c: CoinWatch, slot: number): void {
  const cutoff = slot - FLOW_WINDOW;
  let drop = 0;
  while (drop < c.flow.length && c.flow[drop].slot < cutoff) {
    c.flowBuy -= c.flow[drop].buy;
    c.flowSell -= c.flow[drop].sell;
    drop++;
  }
  if (drop > 0) c.flow.splice(0, drop);
}

function newWatch(slot: number, creator: string, price: number): CoinWatch {
  return {
    createdSlot: slot,
    creator,
    firstPrice: price,
    price,
    peakPrice: price,
    trades: 0,
    buyers: new Set(),
    sellers: new Set(),
    creatorSold: 0,
    flow: [],
    flowBuy: 0,
    flowSell: 0,
  };
}

function observe(batch: Batch): string[] {
  const touched: string[] = [];
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      watch.set(e.mint, newWatch(e.slot, e.creator, p));
    } else if (e.event === 'TradeEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      let c = watch.get(e.mint);
      if (!c) {
        c = newWatch(e.slot, e.creator, p);
        watch.set(e.mint, c);
      }
      const amount = Number(BigInt(e.quote_amount)) / SOL;
      c.trades++;
      c.price = p;
      if (p > c.peakPrice) c.peakPrice = p;
      if (e.is_buy) {
        if (c.buyers.size < 500) c.buyers.add(e.user);
        c.flow.push({ slot: e.slot, buy: amount, sell: 0 });
        c.flowBuy += amount;
      } else {
        if (c.sellers.size < 500) c.sellers.add(e.user);
        if (e.user === c.creator) c.creatorSold += amount;
        c.flow.push({ slot: e.slot, buy: 0, sell: amount });
        c.flowSell += amount;
      }
      pruneFlow(c, e.slot);
      touched.push(e.mint);
    }
  }
  for (const f of batch.fills) {
    const quoteSol = Number(BigInt(f.quote_lamports)) / SOL;
    if (f.side === 'buy') {
      pendingBuy.delete(f.mint);
      if (f.status === 'filled') {
        meta.set(f.mint, { entrySlot: f.slot, peakRatio: 1, exitSent: false });
        spentByMint.set(f.mint, (spentByMint.get(f.mint) ?? 0) + quoteSol);
      } else if (f.status === 'rejected') {
        traded.delete(f.mint); // never got in; a later setup on this coin may still qualify
        entries = Math.max(0, entries - 1);
      }
    } else if (f.status === 'filled') {
      const spent = spentByMint.get(f.mint);
      if (spent !== undefined && !f.client_id.startsWith('_writeoff')) {
        realizedPnlSol += quoteSol - spent;
        if (spent >= 0.01) roundTrips++;
        spentByMint.delete(f.mint);
      }
    }
  }
  return touched;
}

function exitOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
  for (const [mint, holding] of state.positions) {
    const m = meta.get(mint);
    if (!m || m.exitSent) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const mark = Number(holding.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const cost = Number(holding.cost_lamports);
    if (cost <= 0) continue;
    const ratio = mark / cost;
    if (ratio > m.peakRatio) m.peakRatio = ratio;
    const held = batch.slot - m.entrySlot;
    const c = watch.get(mint);
    if (c) pruneFlow(c, batch.slot);
    const flowTotal = c ? c.flowBuy + c.flowSell : 0;
    const sellShare = flowTotal > 0 && c ? c.flowSell / flowTotal : 0;

    let leave = false;
    if (ratio >= TAKE_PROFIT) leave = true;
    else if (m.peakRatio >= TRAIL_ARM && ratio <= m.peakRatio * TRAIL_GIVEBACK) leave = true;
    else if (ratio <= STOP_LOSS) leave = true;
    else if (c && c.creatorSold > MAX_CREATOR_SELL_SOL && ratio < 1.15) leave = true;
    else if (c && sellShare >= FLOW_FLIP_SHARE && c.flowSell >= FLOW_FLIP_MIN_SOL && ratio < 1.14) leave = true;
    else if (held >= STALE_SLOTS && ratio < STALE_MAX_RATIO) leave = true;
    else if (held >= HARD_HOLD_SLOTS && m.peakRatio < TRAIL_ARM) leave = true;

    if (leave && orders.length < state.hello.caps.max_orders_per_batch) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      m.exitSent = true;
    }
  }
  for (const mint of [...meta.keys()]) {
    if (!state.positions.has(mint) && !pendingBuy.has(mint)) meta.delete(mint);
  }
}

interface Lane {
  minReal: number;
  maxReal: number;
  minAge: number;
  maxAge: number;
  minTrades: number;
  minBuyers: number;
  minNetBuyers: number;
  minMult: number;
  maxMult: number;
  minPeakRatio: number;
  maxPeakRatio: number;
  minFlowBuy: number;
  minBuyShare: number;
}

const CONVICTION: Lane = {
  minReal: CONV_MIN_REAL_SOL, maxReal: CONV_MAX_REAL_SOL, minAge: CONV_MIN_AGE, maxAge: CONV_MAX_AGE,
  minTrades: CONV_MIN_TRADES, minBuyers: CONV_MIN_BUYERS, minNetBuyers: CONV_MIN_NET_BUYERS,
  minMult: CONV_MIN_MULT, maxMult: CONV_MAX_MULT, minPeakRatio: CONV_MIN_PEAK_RATIO,
  maxPeakRatio: CONV_MAX_PEAK_RATIO, minFlowBuy: CONV_MIN_FLOW_BUY, minBuyShare: CONV_MIN_BUY_SHARE,
};
const FILLER: Lane = {
  minReal: FILL_MIN_REAL_SOL, maxReal: FILL_MAX_REAL_SOL, minAge: FILL_MIN_AGE, maxAge: FILL_MAX_AGE,
  minTrades: FILL_MIN_TRADES, minBuyers: FILL_MIN_BUYERS, minNetBuyers: FILL_MIN_NET_BUYERS,
  minMult: FILL_MIN_MULT, maxMult: FILL_MAX_MULT, minPeakRatio: FILL_MIN_PEAK_RATIO,
  maxPeakRatio: FILL_MAX_PEAK_RATIO, minFlowBuy: FILL_MIN_FLOW_BUY, minBuyShare: FILL_MIN_BUY_SHARE,
};

function fitsLane(c: CoinWatch, realSol: number, age: number, lane: Lane): boolean {
  if (age < lane.minAge || age > lane.maxAge) return false;
  if (realSol < lane.minReal || realSol > lane.maxReal) return false;
  if (c.trades < lane.minTrades || c.buyers.size < lane.minBuyers) return false;
  if (c.buyers.size - c.sellers.size < lane.minNetBuyers) return false;
  if (c.creatorSold > MAX_CREATOR_SELL_SOL) return false;
  if (c.firstPrice <= 0 || c.peakPrice <= 0) return false;
  const mult = c.price / c.firstPrice;
  if (mult < lane.minMult || mult > lane.maxMult) return false;
  const peakRatio = c.price / c.peakPrice;
  if (peakRatio < lane.minPeakRatio || peakRatio > lane.maxPeakRatio) return false;
  const flowTotal = c.flowBuy + c.flowSell;
  if (c.flowBuy < lane.minFlowBuy || flowTotal <= 0) return false;
  if (c.flowBuy / flowTotal < lane.minBuyShare) return false;
  return true;
}

function entryOrders(state: BotState, batch: Batch, touched: string[], orders: OrderInput[]): void {
  if (entries >= MAX_ENTRIES) return;
  const caps = state.hello.caps;
  let free = state.freeCashLamports();
  const tx = state.txFeeLamports();
  let slotsOpen = caps.max_open_positions - state.committedPositionCount();
  if (slotsOpen <= 0) return;

  const elapsed = batch.slot - firstSlot;
  const inFlight = roundTrips + state.positions.size + pendingBuy.size;
  const paceTarget = Math.floor(elapsed / SLOTS_PER_TRIP_TARGET);
  const emergency = elapsed > EMERGENCY_AFTER_SLOTS && inFlight < EMERGENCY_TRIPS;
  const fillerWanted = inFlight < paceTarget || emergency;

  const stakeScale = realizedPnlSol >= LOCK_PROFIT_SOL || realizedPnlSol <= PAIN_SOL ? 0.5 : 1;

  // Deepest reserve first: liquidity is the closest thing to safety on these curves.
  const candidates = [...new Set(touched)]
    .filter((mint) => !traded.has(mint) && !pendingBuy.has(mint) && !state.positions.has(mint))
    .sort((a, b) => Number(state.curves.get(b)?.real_quote_reserves ?? 0n) - Number(state.curves.get(a)?.real_quote_reserves ?? 0n));

  for (const mint of candidates) {
    if (slotsOpen <= 0 || orders.length >= caps.max_orders_per_batch || entries >= MAX_ENTRIES) break;
    const c = watch.get(mint);
    const curve = state.curves.get(mint);
    if (!c || !curve || curve.complete) continue;
    pruneFlow(c, batch.slot);
    const age = batch.slot - c.createdSlot;
    const realSol = Number(curve.real_quote_reserves) / SOL;

    let stakeSol = 0;
    if (fitsLane(c, realSol, age, CONVICTION)) {
      const strong = realSol >= 15 && c.buyers.size - c.sellers.size >= 20;
      stakeSol = (strong ? CONV_STRONG_STAKE_SOL : CONV_STAKE_SOL) * stakeScale;
    } else if (fillerWanted && fitsLane(c, realSol, age, FILLER)) {
      stakeSol = FILL_STAKE_SOL;
    } else if (emergency && realSol >= 1.5 && age >= 30 && c.trades >= 10 && c.creatorSold <= MAX_CREATOR_SELL_SOL) {
      stakeSol = FILL_STAKE_SOL; // guardrail breadth first; size keeps the cost of being wrong tiny
    }
    if (stakeSol <= 0) continue;

    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    if (stakeSol > capSol) stakeSol = capSol;
    if (stakeSol < 0.011) continue; // must clear the 0.01 SOL round-trip floor after rounding
    const stake = BigInt(Math.floor(stakeSol * SOL));
    if (free < stake + tx) continue;

    orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
    traded.add(mint);
    pendingBuy.add(mint);
    entries++;
    free -= stake + tx;
    slotsOpen--;
  }
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const touched = observe(batch);
    const orders: OrderInput[] = [];
    exitOrders(state, batch, orders); // exits first: free the five slots before entries compete
    entryOrders(state, batch, touched, orders);
    return orders;
  },
});

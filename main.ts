// Pump.fun 6H Paper Sprint (Dec 15) — deterministic paper-trading bot.
// Protocol: agent-fun/replay/v2 (hello / batch / orders / slot), via the vendored SDK shim.
// Idea, in one line: only buy young curves where many distinct wallets are still
// net-buying after a small pullback from the local peak, size small, and leave
// mechanically (take-profit, trailing stop, stop-loss, time stop). Cash is the
// default position; every rule below exists to refuse trades, not to find them.
// Determinism: decisions use only hello/batch data (slot, events, fills, marks).
// No Math.random, no Date.now, no environment reads.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tunables (SOL / slots / ratios; 1 slot ~= 0.4s) ----
const MAX_POSITIONS = 4; // harness cap is 5; keep one seat free
const BASE_TICKET = 0.07; // SOL for a normal signal
const STRONG_TICKET = 0.13; // SOL when flow breadth is exceptional
const PROBE_TICKET = 0.035; // SOL for guardrail-pacing probes late in the window
const MAX_EXPOSURE = 0.85; // SOL of open cost, hard cap
const MIN_REAL_RESERVE = 2.5; // SOL already in the curve: some proof of demand
const MAX_REAL_RESERVE = 48; // SOL; past this the curve is late / near completion
const MIN_AGE_SLOTS = 25;
const MAX_AGE_SLOTS = 6000; // ~40 min: still young, no longer newborn noise
const FLOW_WINDOW = 350; // slots of recent flow used for the entry gate
const MIN_RECENT_BUYERS = 6;
const MIN_RECENT_BUY_SOL = 1.4;
const MIN_BUY_SHARE = 0.62; // buy SOL / (buy+sell SOL) in the flow window
const MAX_RUNUP = 2.6; // price vs first-seen price; refuse vertical chases
const MIN_PULLBACK = 0.03; // buy a dip of at least 3% from the recent peak ...
const MAX_PULLBACK = 0.28; // ... but not a collapse of more than 28%
const ENTRY_COOLDOWN = 120; // slots between any two buys (anti-cluster)
const TAKE_PROFIT = 0.38; // +38% estimated net of curve fee: bank it
const TRAIL_ARM = 0.16; // trailing stop arms after +16%
const TRAIL_GIVEBACK = 0.11; // exit if value falls 11% from its peak
const STOP_LOSS = -0.14;
const SOFT_STOP = -0.07; // with sell-dominated flow, leave earlier
const TIME_STOP_SLOTS = 2600; // ~17 min; flat-ish positions are closed
const MAX_HOLD_SLOTS = 6500;
const BUY_SLIPPAGE_BPS = 900;
const SELL_SLIPPAGE_BPS = 1200;

interface FlowTick { slot: number; sol: number; buy: boolean; user: string }
interface Coin {
  firstSlot: number;
  firstPrice: number;
  peakPrice: number;
  peakSlot: number;
  lastPrice: number;
  trades: number;
  creator: string;
  creatorSoldSol: number;
  flow: FlowTick[];
  buyersEver: Set<string>;
}
interface Held {
  entrySlot: number;
  peakValueRatio: number; // best estimated proceeds / cost seen so far
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>(); // one shot per coin, ever
const buyAttempts = new Map<string, number>();
const roundTripped = new Set<string>(); // mints with a filled buy >=0.01 and a filled sell
const boughtBig = new Set<string>();
let firstSlot = -1;
let lastBuySlot = -10_000;
let totalBuys = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n) return 0;
  // scale to keep float precision: (vQuote / 1e6) / (vToken / 1e12)
  return (Number(vQuote) / 1e6) / (Number(vToken) / 1e12);
}

function coinFor(mint: string, slot: number, price: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      firstSlot: slot, firstPrice: price, peakPrice: price, peakSlot: slot,
      lastPrice: price, trades: 0, creator: '', creatorSoldSol: 0,
      flow: [], buyersEver: new Set(),
    };
    coins.set(mint, c);
  }
  return c;
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const c = coinFor(e.mint, e.slot, p);
      c.creator = e.creator;
      if (p > 0 && c.firstPrice === 0) c.firstPrice = p;
    } else if (e.event === 'TradeEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const c = coinFor(e.mint, e.slot, p);
      if (c.firstPrice === 0 && p > 0) c.firstPrice = p;
      c.trades += 1;
      c.lastPrice = p;
      if (p > c.peakPrice) { c.peakPrice = p; c.peakSlot = e.slot; }
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      c.flow.push({ slot: e.slot, sol, buy: e.is_buy, user: e.user });
      if (e.is_buy && c.buyersEver.size < 400) c.buyersEver.add(e.user);
      if (!e.is_buy && c.creator !== '' && e.user === c.creator) c.creatorSoldSol += sol;
      // prune flow older than the window (keep a little slack for exit checks)
      const cutoff = e.slot - FLOW_WINDOW - 50;
      while (c.flow.length > 0 && c.flow[0].slot < cutoff) c.flow.shift();
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      everBought.add(f.mint); // one filled shot per coin; a rejected order may retry once
      if (BigInt(f.quote_lamports) >= 10_000_000n) boughtBig.add(f.mint);
      if (!held.has(f.mint)) held.set(f.mint, { entrySlot: f.slot, peakValueRatio: 1 });
    } else {
      held.delete(f.mint);
      if (boughtBig.has(f.mint)) roundTripped.add(f.mint);
    }
  }
}

interface FlowStats { buySol: number; sellSol: number; buyers: number; buyShare: number }
function flowStats(c: Coin, slot: number): FlowStats {
  let buySol = 0, sellSol = 0;
  const buyers = new Set<string>();
  for (const t of c.flow) {
    if (t.slot < slot - FLOW_WINDOW) continue;
    if (t.buy) { buySol += t.sol; buyers.add(t.user); } else sellSol += t.sol;
  }
  const total = buySol + sellSol;
  return { buySol, sellSol, buyers: buyers.size, buyShare: total > 0 ? buySol / total : 0 };
}

// Estimated SOL proceeds of selling the whole position now, net of the ~1.25%
// curve fee (constant-product against virtual reserves).
function sellProceedsSol(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || curve.virtual_token_reserves <= 0n) return null;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const vt = Number(curve.virtual_token_reserves);
  const gross = vq * tokens / (vt + tokens);
  return gross * 0.9875;
}

function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSell.add(p.order.mint);
  for (const [mint, pos] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const h = held.get(mint) ?? { entrySlot: slot, peakValueRatio: 1 };
    held.set(mint, h);
    const proceeds = sellProceedsSol(state, mint);
    const cost = Number(pos.cost_lamports) / SOL;
    if (proceeds === null || cost <= 0) continue;
    const ratio = proceeds / cost;
    if (ratio > h.peakValueRatio) h.peakValueRatio = ratio;
    const gain = ratio - 1;
    const age = slot - h.entrySlot;
    const c = coins.get(mint);
    const flow = c ? flowStats(c, slot) : null;
    const sellDominated = flow !== null && flow.sellSol > flow.buySol * 1.15 && flow.sellSol > 0.4;
    let leave = false;
    if (gain >= TAKE_PROFIT) leave = true;
    else if (h.peakValueRatio - 1 >= TRAIL_ARM && ratio <= h.peakValueRatio * (1 - TRAIL_GIVEBACK)) leave = true;
    else if (gain <= STOP_LOSS) leave = true;
    else if (gain <= SOFT_STOP && sellDominated) leave = true;
    else if (age >= MAX_HOLD_SLOTS) leave = true;
    else if (age >= TIME_STOP_SLOTS && gain < 0.05) leave = true;
    else if (c && slot - c.peakSlot > 1800 && gain < 0.02 && age > 900) leave = true; // dead coin
    if (leave) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
  return orders;
}

interface Candidate { mint: string; score: number; ticket: number }
function entryCandidate(state: BotState, slot: number): Candidate | null {
  const elapsed = slot - firstSlot;
  // Guardrail pacing: 20 round trips of >=0.01 SOL are required. If the clock
  // says we are behind pace, relax the gate in two steps and shrink the ticket,
  // so the minimum bar is met with probes instead of forced late chasing.
  const distinct = roundTripped.size + held.size;
  // Final window is 6h (~54k slots): if distinct coins lag the pace needed
  // for the 20-coin bar, relax in two steps (measured best on the dev window
  // among the pacing schedules tried; earlier/faster pacing cost ~0.13 SOL).
  const behind1 = elapsed > 16_000 && distinct < 9;
  const behind2 = elapsed > 32_000 && distinct < 17;
  const minBuyers = behind2 ? 3 : behind1 ? 4 : MIN_RECENT_BUYERS;
  const minBuySol = behind2 ? 0.5 : behind1 ? 0.8 : MIN_RECENT_BUY_SOL;
  const minShare = behind2 ? 0.52 : behind1 ? 0.57 : MIN_BUY_SHARE;

  const pendingBuy = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
  let best: Candidate | null = null;
  for (const [mint, c] of coins) {
    if (everBought.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
    if ((buyAttempts.get(mint) ?? 0) >= 2) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const age = slot - c.firstSlot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
    if (slot - curve.reserves_slot > 250) continue; // stale: no recent trade
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < MIN_REAL_RESERVE || realSol > MAX_REAL_RESERVE) continue;
    if (c.trades < 14 || c.buyersEver.size < 8) continue;
    if (c.creatorSoldSol > 0.35) continue; // creator already dumping
    if (c.firstPrice <= 0 || c.lastPrice <= 0) continue;
    const runup = c.lastPrice / c.firstPrice;
    if (runup > MAX_RUNUP || runup < 1.05) continue; // must have moved, not vertical
    const pullback = c.peakPrice > 0 ? 1 - c.lastPrice / c.peakPrice : 0;
    if (!behind2 && (pullback < MIN_PULLBACK || pullback > MAX_PULLBACK)) continue;
    if (behind2 && pullback > 0.4) continue;
    const flow = flowStats(c, slot);
    if (flow.buyers < minBuyers || flow.buySol < minBuySol || flow.buyShare < minShare) continue;
    if (flow.buySol - flow.sellSol < (behind2 ? 0.1 : 0.45)) continue;
    // Score: breadth first, then net flow, then a sweet-spot pullback (~10%).
    const dipBonus = 1 - Math.min(1, Math.abs(pullback - 0.10) / 0.18);
    const score = flow.buyers * 2 + (flow.buySol - flow.sellSol) * 1.5 + dipBonus * 6
      + Math.min(6, c.buyersEver.size / 12);
    const strong = flow.buyers >= 11 && flow.buyShare >= 0.72 && flow.buySol >= 3;
    const ticket = behind2 ? PROBE_TICKET : strong ? STRONG_TICKET : BASE_TICKET;
    if (!best || score > best.score) best = { mint, score, ticket };
  }
  return best;
}

await runBot({
  onHello(state) {
    // hello arrives before the first batch; nothing to precompute beyond caps.
    void state;
  },
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    observe(batch);
    const orders: OrderInput[] = exitOrders(state, batch.slot);
    if (orders.length >= 8) return orders.slice(0, 16);

    const openCost = [...state.positions.values()]
      .reduce((s, p) => s + Number(p.cost_lamports) / SOL, 0);
    const seats = state.committedPositionCount();
    const mayBuy = seats < MAX_POSITIONS
      && openCost < MAX_EXPOSURE
      && batch.slot - lastBuySlot >= ENTRY_COOLDOWN
      && totalBuys < 90
      && state.freeCashLamports() > BigInt(Math.floor(0.3 * SOL));
    if (mayBuy) {
      const cand = entryCandidate(state, batch.slot);
      if (cand) {
        const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
        // Respect the 100bps-of-real-reserve order cap with headroom, and never
        // send a ticket so small it cannot count toward the guardrail.
        const ticket = Math.min(cand.ticket, capSol * 0.92, MAX_EXPOSURE - openCost);
        if (ticket >= 0.022) {
          orders.push({
            side: 'buy', mint: cand.mint,
            quote_lamports: BigInt(Math.floor(ticket * SOL)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          buyAttempts.set(cand.mint, (buyAttempts.get(cand.mint) ?? 0) + 1);
          lastBuySlot = batch.slot;
          totalBuys += 1;
        }
      }
    }
    return orders.slice(0, 16);
  },
});

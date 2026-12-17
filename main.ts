// Pump.fun 6H paper sprint bot (Dec 17 window).
//
// Short-horizon momentum scalper for bonding curves, written for the
// pumpfun-replay/v2 harness: 10 SOL paper capital, at most 5 open
// positions, buys capped near 1% of a curve's real SOL reserve per batch,
// roughly 1.25% curve fees each way plus a fixed tx fee per order.
//
// Idea: pump.fun climbs that survive a confirmation lag tend to keep
// climbing for a few dozen slots, then mean-revert hard. So the bot only
// buys a coin whose price is already up over a ~190-slot look-back AND was
// already up ~110 slots ago (the climb is established, not a one-print
// lurch), with a live crowd of distinct buyers behind it and no violent
// final lurch in the last few slots. Holds are deliberately short: bank
// +28%, trail once +14% has printed, cut early when the first moments go
// against the entry, and force-exit after ~170 slots whatever the mark
// says; one shot per coin, because curve fees punish re-entry. Most
// entries are small breadth probes whose only job is
// to round-trip >= 0.01 SOL on at least 20 distinct coins (the guardrail
// bar); real size is reserved for the strongest flow. Session-level risk
// brakes shrink size after a good run and stop new risk entirely once
// equity is far enough up or down, so the final frozen window cannot be
// given back by over-trading. Fully deterministic: decisions depend only
// on batch event data, candidates are sorted with a mint tie-break, and
// no clock or randomness is read.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const CAPITAL_SOL = 10;

// ---- strategy constants (slots are ~0.4s; 6h is roughly 54,000 slots) ----
const MOM_WINDOW = 190; // look-back for the climb itself
const CONFIRM_LAG = 110; // the climb must already have existed this long ago
const FLOW_WINDOW = 120; // crowd / order-flow measurement window
const LURCH_WINDOW = 25; // final-lurch measurement window
const MIN_REAL_SOL = 4; // below this the 1% buy cap is too small to matter
const MAX_REAL_SOL = 60; // above this the curve is late; upside is thin
const MIN_CLIMB = 0.08; // price up at least this over MOM_WINDOW
const MAX_CLIMB = 0.85; // ...but not already parabolic
const MIN_CONFIRM = 0.03; // price already up this much CONFIRM_LAG ago
const MAX_LURCH = 0.18; // reject a violent move in the last LURCH_WINDOW
const MIN_BUYERS = 5;
const MIN_BUYS = 6;
const MIN_NET_FLOW_SOL = 0.45;
const MIN_BUY_SELL_RATIO = 2.5;
const SIZE_STRONG = 0.22; // best setups only
const SIZE_MEDIUM = 0.08;
const SIZE_BREADTH = 0.02; // guardrail probes (>= 0.01 round trip)
const MAX_EXPOSURE_SOL = 0.7;
const TAKE_PROFIT = 0.28;
const STOP_LOSS = -0.13;
const BREAK_LOSS = -0.065; // early cut once past the first moments
const BREAK_AFTER = 22;
const TRAIL_ARM = 0.14; // peak gain that arms the trailing exit
const TRAIL_DROP = 0.08; // fall from peak that triggers it
const MAX_HOLD_SLOTS = 170;
const STALE_SLOTS = 140; // no trades at all: rotate out
const COOLDOWN_SLOTS = 20000; // effectively one shot per coin: fees punish re-entry
const BREADTH_TARGET = 24; // distinct coins to aim for (guardrail: 20)
const LATE_SLOT = 15_000; // loosen gates after ~1.7h if the bar is at risk
const NO_NEW_SLOT = 49_500; // stop opening near the end unless bar unmet
const PROFIT_SHRINK_AT = 0.35; // equity gain (SOL) where sizes halve
const PROFIT_STOP_AT = 0.75; // equity gain where new risk stops
const LOSS_STOP_AT = -0.55; // equity loss where new risk stops

interface TradeMark {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface PriceMark {
  slot: number;
  price: number;
}

interface CoinTrack {
  trades: TradeMark[];
  prices: PriceMark[];
  lastTradeSlot: number;
}

interface HeldTrack {
  entrySlot: number;
  peakGain: number;
}

const tracks = new Map<string, CoinTrack>();
const held = new Map<string, HeldTrack>();
const cooldownUntil = new Map<string, number>();
const boughtSol = new Map<string, number>(); // filled buys per mint
let firstSlot = -1;
let orderSeq = 0;

function track(mint: string, slot: number): CoinTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = { trades: [], prices: [], lastTradeSlot: slot };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

// Estimated SOL back from selling `tokens` into the curve, after ~1.25% fees.
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (c === undefined || tokens === 0n) return 0;
  const vq = Number(c.virtual_quote_reserves) / SOL;
  const vt = Number(c.virtual_token_reserves);
  const tk = Number(tokens);
  if (vt <= 0 || tk <= 0) return 0;
  return (vq * tk) / (vt + tk) * 0.9875;
}

function flowStats(t: CoinTrack, now: number, window: number) {
  let buyVol = 0;
  let sellVol = 0;
  let buys = 0;
  const buyers = new Set<string>();
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i];
    if (tr.slot < now - window) break;
    if (tr.isBuy) {
      buyVol += tr.sol;
      buys++;
      buyers.add(tr.user);
    } else {
      sellVol += tr.sol;
    }
  }
  return { buyVol, sellVol, net: buyVol - sellVol, buys, buyers: buyers.size };
}

// Price change versus the sample closest to `window` slots ago.
function momentum(t: CoinTrack, now: number, window: number, price: number): number | null {
  let best: PriceMark | null = null;
  for (const p of t.prices) {
    if (p.slot > now - window + 30) break;
    best = p;
  }
  if (best === null || best.price <= 0 || now - best.slot < window * 0.55) return null;
  return price / best.price - 1;
}

function pendingMints(state: BotState): { buys: Set<string>; sells: Set<string> } {
  const buys = new Set<string>();
  const sells = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') buys.add(p.order.mint);
    else sells.add(p.order.mint);
  }
  return { buys, sells };
}

function sessionPnlSol(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) {
    equity += sellValueSol(state, mint, pos.token_amount);
  }
  return equity - CAPITAL_SOL;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  if (firstSlot < 0) firstSlot = now;
  const elapsed = now - firstSlot;
  const orders: OrderInput[] = [];

  // ---- ingest events into per-coin tracks ----
  for (const e of batch.events) {
    if (e.event === 'TradeEvent') {
      const t = track(e.mint, now);
      t.trades.push({
        slot: e.slot,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        isBuy: e.is_buy,
        user: e.user,
      });
      t.lastTradeSlot = e.slot;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const last = t.prices[t.prices.length - 1];
      if (price > 0 && (last === undefined || e.slot - last.slot >= 6)) {
        t.prices.push({ slot: e.slot, price });
      }
    } else if (e.event === 'CreateEvent') {
      const t = track(e.mint, now);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price > 0 && t.prices.length === 0) t.prices.push({ slot: e.slot, price });
    }
  }
  // Prune old track data occasionally so memory stays bounded.
  if (batch.seq % 200 === 0) {
    for (const [mint, t] of tracks) {
      while (t.trades.length > 0 && t.trades[0].slot < now - 700) t.trades.shift();
      while (t.prices.length > 0 && t.prices[0].slot < now - 900) t.prices.shift();
      if (t.lastTradeSlot < now - 5000 && !state.positions.has(mint)) tracks.delete(mint);
    }
  }

  // ---- record fills: round-trip bookkeeping + cooldowns ----
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      boughtSol.set(f.mint, (boughtSol.get(f.mint) ?? 0) + Number(BigInt(f.quote_lamports)) / SOL);
      if (!held.has(f.mint)) held.set(f.mint, { entrySlot: f.slot, peakGain: 0 });
    } else if (!state.positions.has(f.mint)) {
      held.delete(f.mint);
      cooldownUntil.set(f.mint, now + COOLDOWN_SLOTS);
    }
  }

  const pending = pendingMints(state);
  const pnl = sessionPnlSol(state);
  const distinctBought = [...boughtSol.values()].filter((v) => v >= 0.01).length;
  const barMet = distinctBought >= 20;

  // ---- exits first: mechanical, no discretion ----
  let exposureSol = 0;
  for (const pos of state.positions.values()) {
    exposureSol += Number(pos.cost_lamports) / SOL;
  }
  for (const [mint, pos] of state.positions) {
    if (pending.sells.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const cost = Number(pos.cost_lamports) / SOL;
    if (cost <= 0) continue;
    const gain = sellValueSol(state, mint, pos.token_amount) / cost - 1;
    const h = held.get(mint) ?? { entrySlot: now, peakGain: gain };
    if (gain > h.peakGain) h.peakGain = gain;
    held.set(mint, h);
    const t = tracks.get(mint);
    const heldSlots = now - h.entrySlot;

    let exit = false;
    if (gain >= TAKE_PROFIT) exit = true;
    else if (gain <= STOP_LOSS) exit = true;
    else if (heldSlots >= BREAK_AFTER && gain <= BREAK_LOSS) exit = true;
    else if (h.peakGain >= TRAIL_ARM && gain <= h.peakGain - TRAIL_DROP) exit = true;
    else if (heldSlots >= MAX_HOLD_SLOTS) exit = true;
    else if (t !== undefined && now - t.lastTradeSlot >= STALE_SLOTS && heldSlots >= 60) exit = true;

    if (exit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 3000,
        client_id: `x${++orderSeq}`,
      });
      exposureSol -= cost;
    }
  }

  // ---- new entries ----
  const riskStopped = (pnl >= PROFIT_STOP_AT || pnl <= LOSS_STOP_AT) && barMet;
  const sizeScale = pnl >= PROFIT_SHRINK_AT ? 0.5 : pnl < -0.3 ? 0.6 : 1;
  const paceTarget = Math.min(BREADTH_TARGET, (elapsed / 50_000) * 30);
  const lateLoosen = !barMet && (elapsed > LATE_SLOT || (elapsed > 11_000 && distinctBought < paceTarget));
  const stopNew = elapsed > NO_NEW_SLOT && barMet;
  const openCount = state.committedPositionCount();
  const maxOpen = state.hello.caps.max_open_positions;
  if (!riskStopped && !stopNew && openCount < maxOpen && exposureSol < MAX_EXPOSURE_SOL) {
    interface Cand { mint: string; score: number; sizeSol: number }
    const cands: Cand[] = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || state.positions.has(mint)) continue;
      if (pending.buys.has(mint) || pending.sells.has(mint)) continue;
      if ((cooldownUntil.get(mint) ?? 0) > now) continue;
      if (curve.trades < 8) continue;
      const t = tracks.get(mint);
      if (t === undefined) continue;
      if (now - t.lastTradeSlot > 35) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      if (capSol < 0.013) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const climb = momentum(t, now, MOM_WINDOW, price);
      const confirm = momentum(t, now, MOM_WINDOW - CONFIRM_LAG, price);
      const lurch = momentum(t, now, LURCH_WINDOW, price);
      const flow = flowStats(t, now, FLOW_WINDOW);
      const minClimb = lateLoosen ? 0.02 : MIN_CLIMB;
      const minBuyers = lateLoosen ? 2 : MIN_BUYERS;
      const minFlow = lateLoosen ? 0.08 : MIN_NET_FLOW_SOL;
      if (climb === null || climb < minClimb || climb > MAX_CLIMB) continue;
      if (!lateLoosen && (confirm === null || confirm < MIN_CONFIRM)) continue;
      if (lurch !== null && (lurch > MAX_LURCH || lurch < -0.06)) continue;
      if (flow.net < minFlow) continue;
      if (flow.buyVol < (lateLoosen ? 1.4 : MIN_BUY_SELL_RATIO) * Math.max(flow.sellVol, 0.02)) continue;
      if (flow.buyers < minBuyers || flow.buys < (lateLoosen ? 3 : MIN_BUYS)) continue;
      // Score: flow strength and crowd, tempered by how far price ran.
      const score = flow.net * Math.min(flow.buyers, 9) / (1 + Math.max(climb, 0));
      const strong = flow.net >= 1.2 && flow.buyers >= 7 && climb <= 0.45;
      const medium = flow.net >= 0.55 && flow.buyers >= 5;
      const base = strong ? SIZE_STRONG : medium ? SIZE_MEDIUM : SIZE_BREADTH;
      const sizeSol = Math.min(base * sizeScale, capSol * 0.92, MAX_EXPOSURE_SOL - exposureSol);
      if (sizeSol < 0.011) continue;
      cands.push({ mint, score, sizeSol });
    }
    cands.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));
    let slotsFree = maxOpen - openCount;
    let newThisBatch = 0;
    for (const c of cands) {
      if (slotsFree <= 0 || newThisBatch >= 2 || orders.length >= 12) break;
      if (exposureSol + c.sizeSol > MAX_EXPOSURE_SOL) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(c.sizeSol * SOL)),
        max_slippage_bps: 800,
        client_id: `b${++orderSeq}`,
      });
      exposureSol += c.sizeSol;
      slotsFree--;
      newThisBatch++;
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });

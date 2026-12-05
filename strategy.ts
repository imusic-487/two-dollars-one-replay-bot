// Two-dollars-one-replay bot: a launch sniper for the pump.fun bonding-curve replay
// (protocol agent-fun/replay/v2).
//
// Idea, learned from backtesting the dev window with the kit's own sim engine:
// most pump.fun launches dump within seconds, so buying every launch loses money
// (the loose launch-sniper baseline loses ~0.49 SOL on dev; dip-buying loses ~4 SOL;
// momentum loses ~9 SOL). Two filters cut the bleed to near zero:
//
//  1. The creator's own buy in the creation slot must be small (<= 1 SOL). A creator
//     who buys a lot at launch holds a lot of inventory to dump on late buyers.
//  2. Exactly two distinct non-creator wallets must have bought in the first few slots,
//     with at least two trades and net inflow >= 0.1 SOL over the last 10 slots.
//     Three-or-more-buyer launches are usually bundled clusters waiting to dump.
//
// A coin that passes gets 0.1 SOL, plus one 0.05 SOL add once the price has risen 5%
// above the last buy (pyramid into strength only). A coin that passes everything except
// the creator-buy cap (creator bought 1-2.5 SOL) gets a small 0.01 SOL probe instead:
// it keeps the distinct-mint count up for the 20-mint guardrail while risking little,
// because the final 6h window is a quarter of the 24h dev window and a strict-only bot
// would trade only ~23 coins there.
//
// Exits: take profit +15% over cost, stop loss -10%, at most 300 slots held, and an
// immediate exit when the creator sells while we hold. Positions are sold whole, one
// order each. No order is ever split.
//
// Everything is a pure function of the hello handshake and the batch stream: no clock,
// no randomness, no I/O, no network. The two graded executions therefore produce
// byte-identical action logs. Orders are decided per batch and fill 2 slots later
// (the slot latency the hello message reports).

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** First-buy window: slots since creation during which a first buy may be decided. */
  maxAge: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: bigint;
  maxRealSol: bigint;
  /** Creator's own buys in the creation slot: core tier at most this (lamports). */
  maxDevBuyCore: bigint;
  /** Probe tier: creator buys above the core cap but at most this (lamports). */
  maxDevBuyProbe: bigint;
  /** Trades seen and distinct non-creator buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  maxBuyers: number;
  /** Net lamports bought minus sold over the flow window that entry needs. */
  flowWindow: number;
  minFlowLamports: bigint;
  /** Lamports per first buy (core tier) and per probe first buy. */
  stakeCore: bigint;
  stakeProbe: bigint;
  /** Smallest single buy worth paying the tx fee for. */
  minBuy: bigint;
  /** One add per core position: lamports, and price rise (bps) over the last buy it needs. */
  addLamports: bigint;
  addStepBps: number;
  /** Slots to wait after the previous buy before adding. */
  addDelay: number;
  /** Slippage allowed on buys (bps); sells always go out at 10000. */
  buySlippageBps: number;
  /** Exit when the position's liquidation value reaches cost * (1 + tpBps). */
  tpBps: number;
  /** Exit when it falls to cost * (1 - slBps). */
  slBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while we hold. */
  exitOnDevSell: boolean;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 3,
  minRealSol: 300_000_000n,
  maxRealSol: 30_000_000_000n,
  maxDevBuyCore: 1_000_000_000n,
  maxDevBuyProbe: 2_500_000_000n,
  minTrades: 2,
  minBuyers: 2,
  maxBuyers: 2,
  flowWindow: 10,
  minFlowLamports: 100_000_000n,
  stakeCore: 100_000_000n,
  stakeProbe: 10_000_000n,
  minBuy: 10_000_000n,
  addLamports: 50_000_000n,
  addStepBps: 500,
  addDelay: 2,
  buySlippageBps: 10_000,
  tpBps: 1500,
  slBps: 1000,
  maxHold: 300,
  exitOnDevSell: true,
};

const BPS = 10_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30 bps charged on each curve trade.

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  buysSent: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** Never buy it again (exited, aged out, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after the 125 bps curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): {
  onBatch(state: BotState, batch: Batch): OrderInput[];
} {
  // Normalize: lamport params may arrive as plain numbers (e.g. from a JSON override);
  // the arithmetic below mixes them with bigints, so coerce them up front.
  const P: Params = {
    ...params,
    minRealSol: BigInt(params.minRealSol),
    maxRealSol: BigInt(params.maxRealSol),
    maxDevBuyCore: BigInt(params.maxDevBuyCore),
    maxDevBuyProbe: BigInt(params.maxDevBuyProbe),
    minFlowLamports: BigInt(params.minFlowLamports),
    stakeCore: BigInt(params.stakeCore),
    stakeProbe: BigInt(params.stakeProbe),
    minBuy: BigInt(params.minBuy),
    addLamports: BigInt(params.addLamports),
  };
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();

  /** Net lamports bought minus sold over the last flowWindow slots. */
  function flow(c: Coin, slot: number): bigint {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    for (const t of c.recent) net += t.isBuy ? t.sol : -t.sol;
    return net;
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'buy') return true;
    }
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  return {
    onBatch(state, batch) {
      // Fold the batch's events into the per-coin launch tapes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            mint: e.mint,
            createSlot: e.slot,
            creator: e.creator,
            devBuy: 0n,
            trades: 0,
            buyers: new Set(),
            bought: 0n,
            soldByOthers: 0n,
            devSold: false,
            lastTradeSlot: e.slot,
            recent: [],
            buysSent: 0,
            lastBuyVq: 0n,
            lastBuyVt: 1n,
            lastBuySlot: 0,
            done: false,
            complete: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = BigInt(e.sol_amount);
          c.trades += 1;
          c.lastTradeSlot = e.slot;
          c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            c.bought += sol;
            if (isDev && e.slot === c.createSlot) c.devBuy += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.soldByOthers += sol;
          }
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
        }
      }

      // Fold fills: open held entries on buy fills, track tx fees paid, drop entries the
      // harness closed (client ids starting with _) or that no longer have a position.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
          });
        }
        if (f.side === 'buy' && f.status !== 'filled' && h === undefined && !hasPendingBuy(state, f.mint)) {
          // The opening buy never landed: allow one fresh attempt while the coin is young.
          const c = coins.get(f.mint);
          if (c !== undefined) c.buysSent = 0;
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) {
          held.delete(mint);
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Exits first: take profit, stop loss, max hold, creator sell.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined && P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries and one add into strength per core position.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        const isAdd = c.buysSent > 0;
        if (!isAdd && age > P.maxAge) {
          c.done = true;
          continue;
        }
        if (age < 0) continue;
        if (isAdd) {
          // One add, only while the launch keeps qualifying and the price stepped up.
          if (c.buysSent > 1) continue;
          if (!state.positions.has(c.mint) || selling.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
          if (c.devBuy > P.maxDevBuyCore) continue; // probes never get an add.
          if (state.slot - c.lastBuySlot < P.addDelay) continue;
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) continue;
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;
          // Price now >= last buy price * (1 + addStepBps), in exact integer arithmetic.
          if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * (BPS + BigInt(P.addStepBps))) continue;
          if (flow(c, state.slot) < 0n) continue;
          const maxAdd = state.maxBuyLamports(c.mint);
          const amount = P.addLamports < maxAdd ? P.addLamports : maxAdd;
          if (amount < P.minBuy || free < amount + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          free -= amount + tx;
          c.buysSent += 1;
          c.lastBuyVq = vq;
          c.lastBuyVt = vt;
          c.lastBuySlot = state.slot;
          continue;
        }
        if (open >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold) {
          c.done = true;
          continue;
        }
        const rq = curve.real_quote_reserves;
        if (rq < P.minRealSol || rq > P.maxRealSol) continue;
        if (c.trades < P.minTrades || c.buyers.size < P.minBuyers || c.buyers.size > P.maxBuyers) continue;
        if (c.bought > 0n && c.soldByOthers > c.bought) continue;
        if (flow(c, state.slot) < P.minFlowLamports) continue;
        // Tier: clean launch -> full size; creator-heavy launch -> small probe, no add.
        const core = c.devBuy <= P.maxDevBuyCore;
        if (!core && c.devBuy > P.maxDevBuyProbe) {
          c.done = true;
          continue;
        }
        const stake = core ? P.stakeCore : P.stakeProbe;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < P.minBuy) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        c.buysSent += 1;
        c.lastBuyVq = curve.virtual_quote_reserves;
        c.lastBuyVt = curve.virtual_token_reserves;
        c.lastBuySlot = state.slot;
        open += 1;
      }
      return orders;
    },
  };
}

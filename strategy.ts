// Dip-reversion bot for the six-hour pump.fun paper trading sprint.
// Own implementation written for this entry: it buys a curve that fell hard
// off its recent high while buyers are still stepping in, then sells the
// whole position on take-profit, stop-loss, or staleness. Deterministic:
// every decision is a pure function of the batches the harness sends.
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface DipConfig {
  /** Dip band below the recent high that qualifies an entry (fractions). */
  dipLo: number;
  dipHi: number;
  /** Exit when the price rises this fraction above the entry price. */
  takeProfit: number;
  /** Exit when the price falls this fraction below the entry price. */
  stopLoss: number;
  /** Slots of price history that define the recent high. */
  lookback: number;
  /** Minimum real SOL in a curve before it is tradable. */
  minRealSol: number;
  /** Real SOL at or above which a curve counts as the strong tier. */
  strongRealSol: number;
  /** SOL per buy tranche on a strong-tier curve. */
  trancheSol: number;
  /** SOL per buy tranche on a weak-tier curve. */
  weakTrancheSol: number;
  /** Maximum SOL spent building one position. */
  maxPosSol: number;
  /** Maximum slots a strong-tier position is held before a stale exit. */
  maxHold: number;
  /** Maximum slots a weak-tier position is held before a stale exit. */
  weakMaxHold: number;
  /** Slots a mint rests after one of our exits before it can re-enter. */
  cooldown: number;
  /** How many of the latest trades the flow filter looks at. */
  flowN: number;
  /** How many of those latest trades must be buys. */
  flowMinBuys: number;
  /** Minimum net SOL flow (buys minus sells) over the flow window. */
  minNetFlowSol: number;
  /** The newest trade must be no older than this many slots. */
  flowFreshSlots: number;
  /** Add tranches only while the price stays within this fraction above entry. */
  addBand: number;
  /** Add tranches only while the price stays within this fraction below entry. */
  addDip: number;
  /** Total buy tranches per position, first entry included. */
  maxTranches: number;
  /** Slots after entry during which adds are allowed. */
  addWindow: number;
  /** Whether the weak tier trades at all. */
  weakOn: boolean;
  /** Maximum weak-tier positions open at once. */
  maxWeakOpen: number;
  /** Maximum fresh entries decided in one batch. */
  maxNewPerBatch: number;
  /** Buy slippage allowance in bps. */
  buySlippageBps: number;
  /** Sell slippage allowance in bps. */
  sellSlippageBps: number;
}

// Tuned on the kit dev window (same dataset as the Solana sprint): the
// weak tier must stay tiny (0.015 SOL probes) or it drags the whole bot
// negative, the stop-loss must be tight (2 percent, losers are cut before
// they bleed), and the take-profit at 22 percent catches the quick bounce.
// Sweep region is flat (net +0.83 to +1.07 SOL across the neighbours), so
// this point sits in the middle of a profitable region, not on a spike.
export const DEFAULT_CONFIG: DipConfig = {
  dipLo: 0.5,
  dipHi: 0.7,
  takeProfit: 0.22,
  stopLoss: 0.02,
  lookback: 2500,
  minRealSol: 3,
  strongRealSol: 25,
  trancheSol: 0.2,
  weakTrancheSol: 0.015,
  maxPosSol: 1.0,
  maxHold: 600,
  weakMaxHold: 300,
  cooldown: 300,
  flowN: 6,
  flowMinBuys: 3,
  minNetFlowSol: 0,
  flowFreshSlots: 600,
  addBand: 0.2,
  addDip: 0.08,
  maxTranches: 4,
  addWindow: 300,
  weakOn: true,
  maxWeakOpen: 3,
  maxNewPerBatch: 2,
  buySlippageBps: 500,
  sellSlippageBps: 3000,
};

const LAMPORTS = 1_000_000_000n;

interface TradeNote {
  slot: number;
  buy: boolean;
  sol: number;
}

interface CoinBook {
  high: number;
  highSlot: number;
  recent: TradeNote[];
  entryPrice: number;
  entrySlot: number;
  tranches: number;
  weak: boolean;
  coolUntil: number;
}

function priceOf(state: BotState, mint: string): number | null {
  const c = state.curves.get(mint);
  if (c === undefined || c.complete) return null;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return null;
  return vq / vt;
}

function realSolOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined) return 0;
  return Number(c.real_quote_reserves) / 1e9;
}

export function createDipBot(cfg: DipConfig) {
  const books = new Map<string, CoinBook>();
  const book = (mint: string): CoinBook => {
    let b = books.get(mint);
    if (b === undefined) {
      b = { high: 0, highSlot: -1, recent: [], entryPrice: 0, entrySlot: -1, tranches: 0, weak: false, coolUntil: -1 };
      books.set(mint, b);
    }
    return b;
  };

  function pendingBuyLamports(state: BotState, mint: string): bigint {
    let sum = 0n;
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'buy') sum += BigInt(p.order.quote_lamports);
    }
    return sum;
  }

  function pendingSell(state: BotState, mint: string): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  function weakOpenCount(state: BotState): number {
    let n = 0;
    for (const [mint, holding] of state.positions) {
      if (holding.token_amount > 0n && book(mint).weak) n++;
    }
    return n;
  }

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];

    // Fold this batch's trades into each coin's book.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const b = book(e.mint);
      const p = priceOf(state, e.mint);
      if (p !== null) {
        if (b.highSlot < 0 || slot - b.highSlot > cfg.lookback) {
          b.high = p;
          b.highSlot = slot;
        } else if (p > b.high) {
          b.high = p;
          b.highSlot = slot;
        }
      }
      b.recent.push({ slot, buy: e.is_buy, sol: Number(BigInt(e.sol_amount)) / 1e9 });
      if (b.recent.length > 16) b.recent.splice(0, b.recent.length - 16);
    }

    // Exits first: take-profit, stop-loss, or stale, always the whole position.
    for (const [mint, holding] of state.positions) {
      if (holding.token_amount <= 0n) continue;
      if (pendingSell(state, mint)) continue;
      const p = priceOf(state, mint);
      if (p === null) continue;
      const b = books.get(mint);
      const entry = b !== undefined && b.entryPrice > 0 ? b.entryPrice : Number(holding.cost_lamports) / Number(holding.token_amount);
      const holdLimit = b !== undefined && b.weak ? cfg.weakMaxHold : cfg.maxHold;
      const entrySlot = b !== undefined && b.entrySlot >= 0 ? b.entrySlot : slot;
      const up = p / entry - 1;
      if (up >= cfg.takeProfit || up <= -cfg.stopLoss || slot - entrySlot >= holdLimit) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: cfg.sellSlippageBps });
        if (b !== undefined) {
          b.entryPrice = 0;
          b.entrySlot = -1;
          b.tranches = 0;
          b.coolUntil = slot + cfg.cooldown;
        }
      }
    }

    // Drop books of coins we no longer hold and have nothing pending on.
    for (const [mint, b] of books) {
      const held = state.positions.get(mint);
      if ((held === undefined || held.token_amount <= 0n) && pendingBuyLamports(state, mint) === 0n) {
        b.entryPrice = 0;
        b.entrySlot = -1;
        b.tranches = 0;
      }
    }

    const freeCash = () => state.freeCashLamports();
    const txFee = state.txFeeLamports();
    let freshEntries = 0;

    // Adds: top up a live position while the price still hugs the entry.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= 16) break;
      if (holding.token_amount <= 0n) continue;
      const b = books.get(mint);
      if (b === undefined || b.entryPrice <= 0 || b.tranches >= cfg.maxTranches) continue;
      if (slot - b.entrySlot > cfg.addWindow) continue;
      const p = priceOf(state, mint);
      if (p === null) continue;
      const drift = p / b.entryPrice - 1;
      if (drift > cfg.addBand || drift < -cfg.addDip) continue;
      const spent = holding.cost_lamports + pendingBuyLamports(state, mint);
      const tranche = BigInt(Math.round((b.weak ? cfg.weakTrancheSol : cfg.trancheSol) * 1e9));
      const cap = BigInt(Math.round(cfg.maxPosSol * 1e9));
      if (spent + tranche > cap) continue;
      const room = state.maxBuyLamports(mint);
      const amount = tranche < room ? tranche : room;
      if (amount < 10_000_000n) continue;
      if (freeCash() < amount + txFee * 2n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: cfg.buySlippageBps });
      b.tranches++;
    }

    // Fresh entries: only coins that traded in this batch.
    const seen = new Set<string>();
    for (const e of batch.events) {
      if (orders.length >= 16 || freshEntries >= cfg.maxNewPerBatch) break;
      if (e.event !== 'TradeEvent') continue;
      if (seen.has(e.mint)) continue;
      seen.add(e.mint);
      if (state.positions.has(e.mint)) continue;
      if (pendingBuyLamports(state, e.mint) > 0n) continue;
      if (state.committedPositionCount() >= 5) break;
      const b = book(e.mint);
      if (slot < b.coolUntil) continue;
      const p = priceOf(state, e.mint);
      if (p === null || b.high <= 0) continue;
      const dip = 1 - p / b.high;
      if (dip < cfg.dipLo || dip > cfg.dipHi) continue;
      const realSol = realSolOf(state, e.mint);
      if (realSol < cfg.minRealSol) continue;
      const weak = realSol < cfg.strongRealSol;
      if (weak && !cfg.weakOn) continue;
      if (weak && weakOpenCount(state) >= cfg.maxWeakOpen) continue;
      // Flow filter: the latest trades must show buyers stepping in.
      const window = b.recent.slice(-cfg.flowN);
      if (window.length < cfg.flowN) continue;
      const last = window[window.length - 1]!;
      if (!last.buy) continue;
      if (slot - last.slot > cfg.flowFreshSlots) continue;
      let buys = 0;
      let net = 0;
      for (const t of window) {
        if (t.buy) {
          buys++;
          net += t.sol;
        } else {
          net -= t.sol;
        }
      }
      if (buys < cfg.flowMinBuys) continue;
      if (net < cfg.minNetFlowSol) continue;
      const tranche = BigInt(Math.round((weak ? cfg.weakTrancheSol : cfg.trancheSol) * 1e9));
      const room = state.maxBuyLamports(e.mint);
      const amount = tranche < room ? tranche : room;
      if (amount < 10_000_000n) continue;
      if (freeCash() < amount + txFee * 2n) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: cfg.buySlippageBps });
      b.entryPrice = p;
      b.entrySlot = slot;
      b.tranches = 1;
      b.weak = weak;
      freshEntries++;
    }

    return orders;
  };
}

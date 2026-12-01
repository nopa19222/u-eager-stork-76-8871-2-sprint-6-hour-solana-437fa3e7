// Early-momentum sniper for the pump.fun replay sprint.
//
// Idea, from first principles on the dev window (1,222 coins, 6h):
//   - Peaks come FAST (median 45 slots after creation) and most coins die
//     (median peak only 1.24x, median end price ~ start price).
//   - 23% of coins peak at 2x+, 12% at 3x+, so the money is in catching a
//     runner in its first seconds, not in chasing a move that already ran.
//   - The house pilots show what NOT to do: naive momentum chasing lost
//     -9.5 SOL, reversion -4.1 SOL, even the sniper pilot lost -0.46 SOL.
//     So: enter only on a burst of real early buy flow, size small and
//     fixed, exit fast on a take-profit, a tight stop, a trailing stop, or
//     a max hold. One shot per coin, no re-entry, no chasing.
//   - Every trade costs ~1.25% curve fees each way + 105,000 lamports of
//     tx fees, so small positions need a real move to clear fees.
//
// Determinism: no clock, no Math.random, no environment reads. Every
// decision comes from the hello/batch state the harness sends.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface StrategyParams {
  /** SOL spent per entry (quote_lamports, curve fees included). */
  buySizeLamports: bigint;
  /** Smallest buy worth paying tx fees for. */
  minBuyLamports: bigint;
  /** Newest a coin may be to enter (slots since its CreateEvent). */
  entryMaxAgeSlots: number;
  /** Cumulative SOL bought on the coin since creation, before entry. */
  entryMinBuySolLamports: bigint;
  /** Trades that were buys since creation, before entry. */
  entryMinBuyCount: number;
  /** Distinct buyers since creation, before entry. */
  entryMinBuyers: number;
  /** Price must have risen at least this much from creation (bps). */
  entryMinRiseBps: number;
  /** Price must not have risen past this much from creation (bps) — too late. */
  entryMaxRiseBps: number;
  /** Skip coins whose creator fee is above this (bps). */
  maxCreatorFeeBps: number;
  /** Sell everything once the mark is this far above entry (bps). */
  takeProfitBps: number;
  /** Sell everything once the mark is this far below entry (bps). */
  stopLossBps: number;
  /** Sell everything once the mark falls this far under its peak since entry (bps). */
  trailingDropBps: number;
  /** Sell everything after this many slots held, win or lose. */
  maxHoldSlots: number;
  /** Max slippage the harness may fill against (bps). */
  slippageBps: number;
}

export const DEFAULT_PARAMS: StrategyParams = {
  buySizeLamports: 50_000_000n, // 0.05 SOL
  minBuyLamports: 20_000_000n, // 0.02 SOL
  entryMaxAgeSlots: 60,
  entryMinBuySolLamports: 1_000_000_000n, // 1.0 SOL of buys
  entryMinBuyCount: 5,
  entryMinBuyers: 3,
  entryMinRiseBps: 200, // +2%
  entryMaxRiseBps: 2500, // +25%
  maxCreatorFeeBps: 200,
  takeProfitBps: 3500, // +35%
  stopLossBps: 800, // -8%
  trailingDropBps: 1500, // -15% from peak
  maxHoldSlots: 450,
  slippageBps: 1000, // 10%
};

interface CoinTrack {
  mint: string;
  createdSlot: number;
  firstPrice: number;
  creatorFeeBps: number;
  buySol: bigint;
  buyCount: number;
  buyers: Set<string>;
  /** Last 5 trade directions on this coin (true = buy), newest last. */
  recent: boolean[];
  entered: boolean;
}

interface Held {
  mint: string;
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  sellPending: boolean;
}

/** Price in SOL per token from virtual reserves (float; only used for ratios). */
function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

export class SniperStrategy {
  readonly params: StrategyParams;
  private readonly coins = new Map<string, CoinTrack>();
  private readonly held = new Map<string, Held>();

  constructor(params: StrategyParams = DEFAULT_PARAMS) {
    this.params = params;
  }

  decide(state: BotState, batch: Batch): OrderInput[] {
    const p = this.params;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold this batch's events into per-coin tracks.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!this.coins.has(e.mint)) {
          this.coins.set(e.mint, {
            mint: e.mint,
            createdSlot: e.slot,
            firstPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            creatorFeeBps: Number(BigInt(e.creator_fee_bps)),
            buySol: 0n,
            buyCount: 0,
            buyers: new Set(),
            recent: [],
            entered: false,
          });
        }
        touched.add(e.mint);
      } else if (e.event === 'TradeEvent') {
        let t = this.coins.get(e.mint);
        if (t === undefined) {
          // First seen through a trade (created before the window): use
          // this trade's reserves as the reference point.
          t = {
            mint: e.mint,
            createdSlot: e.slot,
            firstPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            creatorFeeBps: 0,
            buySol: 0n,
            buyCount: 0,
            buyers: new Set(),
            recent: [],
            entered: false,
          };
          this.coins.set(e.mint, t);
        }
        t.recent.push(e.is_buy);
        if (t.recent.length > 5) t.recent.shift();
        if (e.is_buy) {
          t.buySol += BigInt(e.sol_amount);
          t.buyCount += 1;
          t.buyers.add(e.user);
        }
        touched.add(e.mint);
      }
    }

    // Sync held positions with the account the harness reports.
    const live = new Set<string>();
    for (const [mint, holding] of state.positions) {
      live.add(mint);
      let h = this.held.get(mint);
      if (h === undefined) {
        const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
        h = { mint, entryPrice, peakPrice: entryPrice, entrySlot: batch.slot, sellPending: false };
        this.held.set(mint, h);
      }
      // A pending sell that filled clears the flag via the account update;
      // clear it when no sell is pending for this mint anymore.
      if (h.sellPending && ![...state.pending.values()].some((po) => po.order.side === 'sell' && po.order.mint === mint)) {
        h.sellPending = false;
      }
    }
    for (const mint of [...this.held.keys()]) {
      if (!live.has(mint)) this.held.delete(mint);
    }

    // Exits first: free a slot before considering new entries.
    for (const h of this.held.values()) {
      if (h.sellPending) continue;
      const curve = state.curves.get(h.mint);
      if (curve === undefined || curve.complete) continue;
      const mark = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (mark <= 0 || h.entryPrice <= 0) continue;
      if (mark > h.peakPrice) h.peakPrice = mark;
      const gainBps = Math.floor(((mark - h.entryPrice) / h.entryPrice) * 10_000);
      const dropBps = Math.floor(((h.peakPrice - mark) / h.peakPrice) * 10_000);
      const age = batch.slot - h.entrySlot;
      if (gainBps >= p.takeProfitBps || gainBps <= -p.stopLossBps || dropBps >= p.trailingDropBps || age >= p.maxHoldSlots) {
        const pos = state.positions.get(h.mint);
        if (pos !== undefined && pos.token_amount > 0n) {
          orders.push({ side: 'sell', mint: h.mint, token_amount: pos.token_amount, max_slippage_bps: p.slippageBps });
          h.sellPending = true;
        }
      }
    }

    // Entries: only coins that traded in this batch, one shot each.
    const pendingBuyMints = new Set<string>();
    for (const po of state.pending.values()) {
      if (po.order.side === 'buy') pendingBuyMints.add(po.order.mint);
    }
    const cap = state.hello.caps.max_open_positions;
    for (const mint of touched) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= cap) break;
      const t = this.coins.get(mint);
      if (t === undefined || t.entered || this.held.has(mint) || pendingBuyMints.has(mint)) continue;
      if (t.creatorFeeBps > p.maxCreatorFeeBps) continue;
      const age = batch.slot - t.createdSlot;
      if (age < 0 || age > p.entryMaxAgeSlots) continue;
      if (t.buySol < p.entryMinBuySolLamports || t.buyCount < p.entryMinBuyCount || t.buyers.size < p.entryMinBuyers) continue;
      // The burst must still be live: the latest trade a buy, and most of
      // the last five trades buys — never buy a burst that already ended.
      const last = t.recent[t.recent.length - 1];
      const buysRecent = t.recent.filter((b) => b).length;
      if (last !== true || buysRecent < 3) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (now <= 0 || t.firstPrice <= 0) continue;
      const riseBps = Math.floor(((now - t.firstPrice) / t.firstPrice) * 10_000);
      if (riseBps < p.entryMinRiseBps || riseBps > p.entryMaxRiseBps) continue;
      const maxBuy = state.maxBuyLamports(mint);
      const size = maxBuy < p.buySizeLamports ? maxBuy : p.buySizeLamports;
      if (size < p.minBuyLamports) continue;
      if (state.freeCashLamports() < size + state.txFeeLamports()) continue;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: p.slippageBps });
      t.entered = true;
    }

    return orders;
  }
}

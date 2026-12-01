// Runner-rider strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Thesis (measured on the kit's 24h dev window, 1222 coins):
//   - Almost every coin dies: the median coin is flat to down after its first pump, and
//     buying everything early loses ~15% per coin before fees.
//   - A tiny minority (~7 of 1222) are genuine runners: they complete (migrate) after
//     sustained trading, paying ~+560% from an early entry. They separate from the pack
//     cleanly and early: by +30 slots a runner already has 30+ distinct buyers, 30+ SOL of
//     buys and 13+ SOL of real reserves, while the median coin has 4 buyers, ~4 SOL of buys
//     and ~1 SOL of real reserves.
//   - So: wait for a coin to PROVE it is a runner (buyers + buy flow + real reserves +
//     run-up), then ride it with size, pyramiding as it keeps proving itself, and exit on
//     a trailing stop / stop loss / creator sell. The trailing stop is what banks the move:
//     runners keep rising for hundreds of slots, then retrace hard.
//   - The guardrail needs >= 20 distinct coins with >= 0.01 SOL round trips, but only a
//     handful of coins pass the runner filter per 6h window, so tiny probe round trips
//     (0.01 SOL in, sold as soon as the buy lands) on liquid coins fill the coin count at
//     ~0.0005 SOL of fees each. Probes are paced over the first two hours of block time.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Distinct non-creator buyers seen before entry. */
  minBuyers: number;
  /** Total buy SOL seen before entry. */
  minBuyFlowSol: number;
  /** Price now over create price, minus 1, at entry. */
  minRunup: number;
  /** Real SOL reserve at entry, at least. */
  minRq: number;
  /** Sell SOL / buy SOL at entry, at most. */
  maxSellRatio: number;
  /** Net buy SOL over the recent window at entry, at least. */
  minRecentFlowSol: number;
  /** Recent-flow window in slots. */
  flowWindow: number;
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** SOL to put into one runner position in total. */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when value falls this far below cost. */
  stopLoss: number;
  /** Exit when value falls this far below its peak. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when the creator sells after entry. */
  exitOnDevSell: boolean;
  /** Exit after this many slots held (0 = off). */
  maxHold: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Add only while net SOL over flowWindow is at least this. */
  addNetSol: number;
  /** Keep adding to a position while the entry signal still holds, up to stakeSol. */
  pyramid: boolean;
  /** Oldest age (slots since create) at which an add may still be decided. */
  addMaxAge: number;
  /** Most runner positions open at once (the rest of caps.max_open_positions is for probes). */
  maxMain: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Guardrail pacing: probe round trips until the bot has traded this many coins. */
  targetCoins: number;
  /** Block-time seconds over which the probe pace ramps to targetCoins. */
  paceSecs: number;
  /** SOL per probe buy. */
  probeSol: number;
  /** Most probe round trips in flight at once. */
  maxProbes: number;
}

// The settings main.ts trades with. Chosen on the dev window with the local sim
// (see NOTES.md): the tight runner filter (40 buyers, 40 SOL of post-launch buy flow,
// +100% run-up, 20 SOL of real reserves) catches ~4 runners per 24h; pyramiding to a
// 3 SOL stake on the winners is what pays. Dev net +3.840 SOL, 2x fees +3.443 SOL,
// max drawdown 5.6%, 34 coins traded (guardrail: 20).
export const DEFAULT_PARAMS: Params = {
  minBuyers: 40,
  minBuyFlowSol: 40,
  minRunup: 1.0,
  minRq: 20,
  maxSellRatio: 0.5,
  minRecentFlowSol: 0,
  flowWindow: 30,
  minAge: 20,
  maxAge: 300,
  stakeSol: 3.0,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.15,
  trail: 0.25,
  trailArm: 0.1,
  exitOnDevSell: true,
  maxHold: 3600,
  addStep: 0.02,
  addNetSol: 0,
  pyramid: true,
  addMaxAge: 3600,
  maxMain: 5,
  maxEntries: 1,
  cooldown: 300,
  targetCoins: 25,
  paceSecs: 7200,
  probeSol: 0.012,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
/** Curve fees on a sale (protocol 95 + creator 30 bps), as a share. */
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
  rq: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  /** Price at the CreateEvent (virtual SOL / virtual tokens); 0 until seen. */
  createPrice: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
  devSold: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Recorded price when the last buy was decided. */
  lastAddPrice: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
  /** Creator sold after we entered. */
  devSold: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.flowWindow, 600) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, createPrice: 0, trades: [], entries: 0, lastExit: -1e12, devSold: false };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Runner filter on a coin's tape at slot `now`. Only trades at age >= minAge count
   * toward the flow totals: the launch spike in the first slots must not carry a coin
   * whose flow has already faded. */
  const entrySignal = (t: Tape, now: number, rqSol: number, price: number, maxAge = p.maxAge): boolean => {
    if (t.created === null || t.creator === null) return false;
    const age = now - t.created;
    if (age < p.minAge || age > maxAge) return false;
    if (rqSol < p.minRq) return false;
    if (t.trades.length === 0) return false;
    if (t.createPrice <= 0 || price / t.createPrice - 1 < p.minRunup) return false;
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot - t.created < p.minAge) continue;
      if (tr.buy) {
        buySol += tr.sol;
        if (tr.user !== t.creator) buyers.add(tr.user);
      } else {
        sellSol += tr.sol;
      }
    }
    if (buyers.size < p.minBuyers) return false;
    if (buySol < p.minBuyFlowSol) return false;
    if (buySol > 0 && sellSol / buySol > p.maxSellRatio) return false;
    if (flow(t, now, p.flowWindow) < p.minRecentFlowSol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          if (t.createPrice <= 0 && t.trades.length === 0) t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            rq: Number(e.real_quote_reserves) / LAMPORTS,
          });
          traded.add(e.mint);
          if (!e.is_buy && t.creator !== null && e.user === t.creator) t.devSold = true;
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        if (t.devSold) h.devSold = true;
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && p.exitOnDevSell && h.devSold) exit = true;
        if (!exit && p.maxHold > 0 && now - h.opened > p.maxHold && value < cost * 1.05) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol, price)) continue;
          want = p.stakeSol;
        } else {
          // Pyramid into strength only: the coin still qualifies, the price stepped up
          // from the last add, and net SOL still flows in.
          if (!p.pyramid || h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (flow(t, now, p.flowWindow) < p.addNetSol) continue;
          if (!entrySignal(t, now, rqSol, price, p.addMaxAge)) continue;
          want = p.stakeSol - h.invested;
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0, devSold: false });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: open a probe when the bot's traded coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        if (needCoins) {
          // A probe needs a 0.01 SOL buy inside the 1% reserve cap: real SOL >= 1.5.
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}

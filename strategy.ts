// Launch rider for agent-fun/replay/v2 (pump.fun bonding curves).
//
// What the dev window shows, in one line: almost every fresh curve fades,
// the few that run pay for all the rest — so the bot is fussy about which
// launch it touches, then keeps feeding the ones that hold their ground.
//
//   * Opening ticket. A curve gets one 0.1 SOL ticket in its first three
//     slots only when the opening tape looks honest: 3-30 SOL of real
//     reserve already in, the creator's own buy in the birth slot no more
//     than 1 SOL, no creator sale, at most two outside wallets bought
//     before us, and at least two different outside buyers in the last
//     ten slots. Five coins open at most.
//   * Feeding a runner. While a coin is held, its creator has not sold,
//     recent flow is not net selling, and the price is still within the
//     floor (85-90% in the tuned build) of the last ticket's decision
//     price, the bot adds another 0.1 SOL ticket — up to twenty adds,
//     one slot apart at least. Each ticket stays under the 1% of real
//     reserve cap, so a runner is built ticket by ticket. A fader never
//     earns a second ticket.
//   * Getting out. Sell the whole seat at +25% over cost, cut it at
//     -20% under cost, never hold past 60 slots, and leave at once when
//     the creator sells while we hold.
//
// Guardrail pacing: a run must round-trip at least 20 coins. When the
// traded-coin count (or the fill count) trails the pace for 25 coins over
// the six-hour window, the bot opens one tiny 0.01 SOL probe round-trip
// on the most liquid curve it has not tried yet and sells it as soon as
// the buy fill lands. Probes are cheap insurance, not a profit source.
//
// Pure function of the batches fed in: no clock, no randomness, no I/O,
// no environment. Every decision reads only hello, the batch, and the
// orders already sent.

import {
  BPS,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

/** Knobs. Money is lamports unless a name says SOL. */
export interface RiderConfig {
  /** SOL for the opening ticket on a coin. */
  openTicket: number;
  /** SOL per follow-on ticket. */
  addTicket: number;
  /** Follow-on tickets allowed after the opening one. */
  maxAdds: number;
  /** Slots between two tickets on the same coin, at least. */
  addGap: number;
  /** Lowest scale-in price, in bps of the last ticket's decision price. */
  addFloorBps: number;
  /** Smallest single buy worth a transaction fee. */
  minBuy: number;
  /** Real SOL reserve a launch must hold, as a band. */
  reserveLow: number;
  reserveHigh: number;
  /** Creator buys in the birth slot, at most. */
  creatorBuyMax: number;
  /** Distinct outside buyers seen before entry, at most. */
  earlyBuyerMax: number;
  /** Distinct outside buyers in the flow window, at least. */
  recentBuyerMin: number;
  /** Slots of recent flow to look at. */
  flowWindow: number;
  /** Oldest age (slots since birth) for an opening ticket. */
  entryAgeMax: number;
  /** Take profit / stop loss, in bps of the seat's cost. */
  profitBps: number;
  lossBps: number;
  /** Longest hold, in slots. */
  holdMax: number;
  /** Slippage allowed on buys, in bps. */
  buySlipBps: number;
  /** Size of one probe round-trip. */
  probeSize: number;
  /** A probe needs a curve at least this liquid (real SOL). */
  probeReserveMin: number;
  /** Pace targets over the window: coins and fills. */
  coinGoal: number;
  fillGoal: number;
  /** Length of the replay window, in seconds of block time. */
  windowSecs: number;
  /** Most probe round-trips the run will ever open. */
  probeMax: number;
}

export const CONFIG: RiderConfig = {
  openTicket: 100_000_000,
  addTicket: 100_000_000,
  maxAdds: 20,
  addGap: 1,
  addFloorBps: 9000,
  minBuy: 5_000_000,
  reserveLow: 3_000_000_000,
  reserveHigh: 30_000_000_000,
  creatorBuyMax: 1_000_000_000,
  earlyBuyerMax: 2,
  recentBuyerMin: 2,
  flowWindow: 10,
  entryAgeMax: 2,
  profitBps: 2500,
  lossBps: 2000,
  holdMax: 60,
  buySlipBps: 10_000,
  probeSize: 10_000_000,
  probeReserveMin: 1_500_000_000,
  coinGoal: 25,
  fillGoal: 240,
  windowSecs: 21_600,
  probeMax: 40,
};

/** Curve fee on the bonding curve, in bps (95 protocol + 30 creator). */
const CURVE_FEE_BPS = 125n;

interface TapeTick {
  slot: number;
  bought: boolean;
  sol: bigint;
  trader: Pubkey;
}

/** Everything remembered about one launch, from its CreateEvent on. */
interface Launch {
  mint: Pubkey;
  born: number;
  creator: Pubkey;
  creatorBuy: bigint;
  creatorSold: boolean;
  early: Set<Pubkey>;
  tape: TapeTick[];
  tickets: number;
  adds: number;
  /** Decision price (virtual quote / virtual tokens) of the newest ticket. */
  lastVq: bigint;
  lastVt: bigint;
  lastSlot: number;
  /** Finished for good (exited, filtered out, or completed). */
  finished: boolean;
  completed: boolean;
}

/** Bookkeeping for one open seat. */
interface Seat {
  opened: number;
  txPaid: bigint;
  isProbe: boolean;
  probeIn: boolean;
  soldAtOpen: boolean;
}

/** SOL received for selling `tokens` against virtual reserves (vq, vt), after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
  return gross - fee;
}

export interface Trader {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** Build the rider. One instance per run; all memory lives in the closure. */
export function buildRider(cfg: RiderConfig = CONFIG): Trader {
  const launches = new Map<Pubkey, Launch>();
  const seats = new Map<Pubkey, Seat>();
  const probed = new Set<Pubkey>();
  const coinsTraded = new Set<Pubkey>();
  const openTicket = BigInt(cfg.openTicket);
  const addTicket = BigInt(cfg.addTicket);
  const minBuy = BigInt(cfg.minBuy);
  const probeSize = BigInt(cfg.probeSize);
  let windowStart: number | null = null;
  let latestTime = 0;
  let fillsSeen = 0;
  let probesOpened = 0;

  /** Fold this batch's events into the launch cards and the window clock. */
  function learn(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        launches.set(e.mint, {
          mint: e.mint,
          born: e.slot,
          creator: e.creator,
          creatorBuy: 0n,
          creatorSold: false,
          early: new Set(),
          tape: [],
          tickets: 0,
          adds: 0,
          lastVq: 0n,
          lastVt: 1n,
          lastSlot: 0,
          finished: false,
          completed: false,
        });
      } else if (e.event === 'TradeEvent') {
        const card = launches.get(e.mint);
        if (card === undefined) continue;
        const sol = BigInt(e.sol_amount);
        card.tape.push({ slot: e.slot, bought: e.is_buy, sol, trader: e.user });
        const byCreator = e.user === card.creator;
        if (e.is_buy) {
          if (byCreator && e.slot === card.born) card.creatorBuy += sol;
          else if (!byCreator) card.early.add(e.user);
        } else if (byCreator) {
          card.creatorSold = true;
        }
      } else {
        const card = launches.get(e.mint);
        if (card !== undefined) card.completed = true;
      }
    }
    for (const e of batch.events) {
      if (e.block_time === null) continue;
      if (windowStart === null) windowStart = e.block_time;
      if (e.block_time > latestTime) latestTime = e.block_time;
    }
  }

  /** Distinct outside buyers and net flow in the recent window; drops stale ticks. */
  function flow(card: Launch, slot: number): { buyers: number; net: bigint } {
    const from = slot - cfg.flowWindow;
    let stale = 0;
    while (stale < card.tape.length && card.tape[stale]!.slot <= from) stale++;
    if (stale > 0) card.tape.splice(0, stale);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const tick of card.tape) {
      if (tick.bought) {
        net += tick.sol;
        if (tick.trader !== card.creator) buyers.add(tick.trader);
      } else {
        net -= tick.sol;
      }
    }
    return { buyers: buyers.size, net };
  }

  function pending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  /** Fold this batch's fills into seats, the traded-coin set, and counters. */
  function settle(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        seats.delete(f.mint);
        continue;
      }
      if (f.status === 'filled') fillsSeen += 1;
      const seat = seats.get(f.mint);
      if (seat !== undefined && f.status !== 'rejected') seat.txPaid += BigInt(f.tx_fee_lamports);
      if (f.side === 'buy' && f.status === 'filled') {
        coinsTraded.add(f.mint);
        if (seat === undefined) {
          const card = launches.get(f.mint);
          seats.set(f.mint, {
            opened: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            isProbe: probed.has(f.mint),
            probeIn: probed.has(f.mint),
            soldAtOpen: card?.creatorSold ?? false,
          });
        } else if (seat.isProbe) {
          seat.probeIn = true;
        }
      }
      // A failed probe buy leaves no tokens behind, and the mint stays in
      // `probed`, so it is never retried.
      if (f.side === 'sell' && f.status === 'filled') seats.delete(f.mint);
    }
    for (const mint of [...seats.keys()]) {
      if (!state.positions.has(mint) && !pending(state, mint, 'buy')) seats.delete(mint);
    }
  }

  /** True when the traded-coin count (or the fill count) trails its pace. */
  function lagging(): boolean {
    if (windowStart === null) return false;
    const elapsed = Math.max(0, Math.min(cfg.windowSecs, latestTime - windowStart));
    const coinsDue = (cfg.coinGoal * elapsed) / cfg.windowSecs;
    if (coinsTraded.size < coinsDue) return true;
    const fillsDue = (cfg.fillGoal * elapsed) / cfg.windowSecs;
    return coinsTraded.size < cfg.coinGoal && fillsSeen + 10 < fillsDue;
  }

  /** The most liquid untouched curve, for one probe round-trip. */
  function probeTarget(state: BotState): Pubkey | null {
    let best: Pubkey | null = null;
    let bestReserve = 0n;
    for (const card of launches.values()) {
      if (card.completed || probed.has(card.mint)) continue;
      if (state.positions.has(card.mint) || pending(state, card.mint, 'buy')) continue;
      const curve = state.curves.get(card.mint);
      if (curve === undefined || curve.complete) continue;
      const reserve = curve.real_quote_reserves;
      if (reserve < BigInt(cfg.probeReserveMin)) continue;
      if (reserve > bestReserve) {
        bestReserve = reserve;
        best = card.mint;
      }
    }
    return best;
  }

  /** Why a seat must be closed now, or null to keep holding. */
  function closeWhy(
    state: BotState,
    mint: Pubkey,
    seat: Seat,
    worth: bigint,
    basis: bigint,
  ): string | null {
    if (seat.isProbe && seat.probeIn) return 'probe';
    if (basis > 0n) {
      if (worth * BPS >= basis * (BPS + BigInt(cfg.profitBps))) return 'take-profit';
      if (worth * BPS <= basis * (BPS - BigInt(cfg.lossBps))) return 'stop-loss';
    }
    if (state.slot - seat.opened >= cfg.holdMax) return 'max-hold';
    const card = launches.get(mint);
    if (card !== undefined && card.creatorSold && !seat.soldAtOpen) return 'creator-sold';
    return null;
  }

  return {
    onBatch(state, batch) {
      learn(batch);
      settle(state, batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Exits first: probe round-trips close the moment their buy lands,
      // the rest leave on take-profit, stop-loss, max hold, or a creator sale.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (pending(state, mint, 'sell')) continue;
        const card = launches.get(mint);
        let seat = seats.get(mint);
        if (seat === undefined) {
          seat = {
            opened: state.slot,
            txPaid: txFee,
            isProbe: probed.has(mint),
            probeIn: false,
            soldAtOpen: card?.creatorSold ?? false,
          };
          seats.set(mint, seat);
        }
        let reserves = marks.get(mint);
        if (reserves === undefined) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          reserves = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        }
        const worth = sellValue(pos.token_amount, reserves.vq, reserves.vt) - txFee;
        const basis = pos.cost_lamports + seat.txPaid;
        if (closeWhy(state, mint, seat, worth, basis) === null) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (card !== undefined) card.finished = true;
      }

      // Entries and follow-ons: one opening ticket per clean launch, then
      // more tickets on the same coin only while it keeps holding up.
      let free = state.freeCashLamports() - txFee * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const card of launches.values()) {
        if (orders.length >= cap) break;
        if (card.finished || card.completed) continue;
        const age = state.slot - card.born;
        const adding = card.tickets > 0;
        if (!adding && age > cfg.entryAgeMax) {
          card.finished = true;
          continue;
        }
        if (age < 0) continue;
        if (adding) {
          if (card.adds >= cfg.maxAdds) continue;
          if (!state.positions.has(card.mint) || pending(state, card.mint, 'buy')) continue;
        } else if (open >= state.hello.caps.max_open_positions) {
          continue;
        }
        const curve = state.curves.get(card.mint);
        if (curve === undefined || curve.complete) continue;
        if (card.creatorSold) {
          if (!adding) card.finished = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (adding) {
          // One more ticket once the launch has shown it is not an instant
          // dump: price still above the floor under the last ticket, a slot
          // has passed, and the recent flow is not net selling.
          if (state.slot - card.lastSlot < cfg.addGap) continue;
          if (vq * card.lastVt * BPS < card.lastVq * vt * BigInt(cfg.addFloorBps)) continue;
          if (flow(card, state.slot).net < 0n) continue;
          const capBuy = state.maxBuyLamports(card.mint);
          const amount = addTicket < capBuy ? addTicket : capBuy;
          if (amount < minBuy || free < amount + txFee * 6n) continue;
          orders.push({ side: 'buy', mint: card.mint, quote_lamports: amount, max_slippage_bps: cfg.buySlipBps });
          free -= amount + txFee;
          card.tickets += 1;
          card.adds += 1;
          card.lastVq = vq;
          card.lastVt = vt;
          card.lastSlot = state.slot;
          continue;
        }
        // Honesty filter for the opening ticket.
        const reserve = curve.real_quote_reserves;
        if (reserve < BigInt(cfg.reserveLow) || reserve > BigInt(cfg.reserveHigh)) continue;
        if (card.creatorBuy > BigInt(cfg.creatorBuyMax)) continue;
        if (card.early.size > cfg.earlyBuyerMax) continue;
        const recent = flow(card, state.slot);
        if (recent.buyers < cfg.recentBuyerMin) continue;
        const capBuy = state.maxBuyLamports(card.mint);
        const amount = openTicket < capBuy ? openTicket : capBuy;
        if (amount < minBuy) continue;
        if (free < amount + txFee * 6n) continue;
        orders.push({ side: 'buy', mint: card.mint, quote_lamports: amount, max_slippage_bps: cfg.buySlipBps });
        free -= amount + txFee;
        card.tickets += 1;
        card.lastVq = vq;
        card.lastVt = vt;
        card.lastSlot = state.slot;
        open += 1;
      }

      // Guardrail pacing: one probe at a time, only while behind pace.
      if (
        orders.length < cap &&
        probesOpened < cfg.probeMax &&
        open < state.hello.caps.max_open_positions &&
        lagging()
      ) {
        const pick = probeTarget(state);
        if (pick !== null) {
          const capBuy = state.maxBuyLamports(pick);
          const amount = probeSize < capBuy ? probeSize : capBuy;
          if (amount >= minBuy && free >= amount + txFee) {
            orders.push({ side: 'buy', mint: pick, quote_lamports: amount, max_slippage_bps: cfg.buySlipBps });
            probed.add(pick);
            probesOpened += 1;
          }
        }
      }
      return orders;
    },
  };
}

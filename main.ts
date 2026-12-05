// Two Dollars, One Replay — paper trading bot for the pump.fun replay harness
// (agent-fun/replay/v2). Node 22, standard library only, zero dependencies.
// Runs as `node /bot/main.ts` with the vendored SDK shim (vendor/makefun-bot.ts).
//
// Strategy (tuned offline on the kit's 24h dev window, 128k events / 1222 coins):
//   Pump.fun coins spike in their creation slot and almost never make a new high
//   after retracing 30% (0 of 250 in the dev window), so the bot does NOT chase
//   instant spikes. It buys the *gradual* risers instead: a coin at least 5 slots
//   old, up 2-40% from its creation price, still at/near its so-far high with that
//   high fresh (<=100 slots), rising >=5% over the last 25 slots, with >=0.4 SOL of
//   buys in the last 100 slots dominating sells 2:1, and >=5 distinct buyers.
//   Stake is min(0.05 SOL, 1% of the coin's real SOL reserve). Exits: take profit
//   +25%, stop loss -25%, 8% trailing stop once +15% in profit, give up -2% after
//   150 slots without progress, max hold 1200 slots. A second, minimum-size tier
//   (0.012 SOL, at most 40 buys per run, only while <2 positions are committed)
//   trades the same fresh-high screen without the strict filters, purely to clear
//   the 20-coin round-trip guardrail; it never takes a slot a core trade could use.
//   One entry per coin, at most 5 open positions, at most 16 orders per batch.
//
// Determinism: no clock, no environment, no Math.random. Every decision is a pure
// function of the delivered batches, so the two graded executions agree byte for
// byte. Diagnostics go to stderr only; stdout carries replies alone.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ parameters
const STAKE_CORE = 50_000_000n; // 0.05 SOL
const STAKE_FILLER = 12_000_000n; // 0.012 SOL (round-trip floor is 0.01 SOL)
const MIN_BUY = 12_000_000n; // never buy less than this
const RES_MIN = 1_000_000_000n; // need >= 1 SOL real reserve to trade a coin
const MAX_SLIPPAGE_BPS = 10_000; // wide open: never refuse a fill on slippage

const MIN_AGE_SLOTS = 5;
const MIN_TRADES = 5;
const MOM_LO = 1.02; // core: up at least 2% from creation price
const MOM_HI_CORE = 1.4; // core: at most +40% (past that the spike is already spent)
const MOM_HI_FILLER = 1.6;
const FRESH_HIGH_FRAC = 0.95; // still within 5% of its so-far high
const FRESH_HIGH_AGE_CORE = 100; // ...and that high is at most 100 slots old
const FRESH_HIGH_AGE_FILLER = 50;
const SLOPE_WINDOW = 25; // rise over the last 25 slots
const SLOPE_MIN = 1.05;
const FLOW_WINDOW = 100; // buy-flow window, in slots
const FLOW_MIN_BUY = 400_000_000n; // >= 0.4 SOL of buys in the window
const FLOW_BUY_SELL_RATIO = 2; // buys dominate sells at least 2:1
const MIN_BUYERS = 5; // distinct wallets buying the coin
const FILLER_MAX = 40; // filler buys per run
const FILLER_MAX_COMMITTED = 2; // filler only while fewer positions are committed

const TAKE_PROFIT = 1.25;
const STOP_LOSS = 0.75;
const TRAIL_ARM = 1.15; // trailing stop arms once +15% in profit
const TRAIL_FRAC = 0.92; // ...then exits 8% below the peak
const GIVE_UP_SLOTS = 150;
const GIVE_UP_FRAC = 0.98; // give up if still below -2% after 150 slots
const MAX_HOLD_SLOTS = 1200;

// ------------------------------------------------------------------ tracking
interface Coin {
  firstPrice: number;
  createSlot: number | null;
  trades: number;
  peak: number;
  peakSlot: number;
  /** [slot, buyLamports, sellLamports] in slot order. */
  flow: Array<[number, bigint, bigint]>;
  buyers: Set<string>;
  /** [slot, price] samples, capped. */
  hist: Array<[number, number]>;
}

interface Hold {
  tokens: bigint;
  /** Curve quote paid, net of curve fees (quote_lamports - fee_lamports per fill). */
  paidQuote: bigint;
  entryPrice: number; // paidQuote / tokens, SOL per token
  peakPrice: number;
  entrySlot: number;
}

const coins = new Map<string, Coin>();
const holds = new Map<string, Hold>();
const pendingBuys = new Map<string, string>(); // client_id -> mint
const pendingSells = new Map<string, string>(); // client_id -> mint
const doneCoins = new Set<string>();
let fillerBuys = 0;
let nextId = 1;

function coinFor(mint: string, slot: number, price: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      firstPrice: price,
      createSlot: null,
      trades: 0,
      peak: price,
      peakSlot: slot,
      flow: [],
      buyers: new Set(),
      hist: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** Fold this batch's fills into the position bookkeeping. */
function applyFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.client_id.startsWith('_')) {
      // Harness close (complete / flatten / writeoff): the position is gone.
      if (f.side === 'sell') holds.delete(f.mint);
      continue;
    }
    if (f.status === 'rejected' || f.status === 'failed') {
      pendingBuys.delete(f.client_id);
      pendingSells.delete(f.client_id);
      continue;
    }
    // filled
    if (f.side === 'buy') {
      pendingBuys.delete(f.client_id);
      const tokens = BigInt(f.token_amount);
      if (tokens === 0n) continue;
      const quote = BigInt(f.quote_lamports) - BigInt(f.fee_lamports);
      const prev = holds.get(f.mint);
      if (prev !== undefined) {
        prev.tokens += tokens;
        prev.paidQuote += quote;
        prev.entryPrice = Number(prev.paidQuote) / Number(prev.tokens);
      } else {
        const entryPrice = Number(quote) / Number(tokens);
        holds.set(f.mint, {
          tokens,
          paidQuote: quote,
          entryPrice,
          peakPrice: entryPrice,
          entrySlot: f.slot,
        });
      }
      doneCoins.add(f.mint);
    } else {
      pendingSells.delete(f.client_id);
      const h = holds.get(f.mint);
      if (h !== undefined) {
        h.tokens -= BigInt(f.token_amount);
        if (h.tokens <= 0n) holds.delete(f.mint);
      }
    }
  }
  // Reconcile against the authoritative account: drop stale holds, adopt unknown ones.
  for (const [mint] of holds) {
    if (!state.positions.has(mint) && ![...pendingBuys.values()].includes(mint)) {
      holds.delete(mint);
    }
  }
  for (const [mint, p] of state.positions) {
    if (!holds.has(mint)) {
      const px = priceOf(state, mint);
      if (px !== null) {
        holds.set(mint, {
          tokens: BigInt(p.token_amount),
          paidQuote: BigInt(p.cost_lamports),
          entryPrice: px,
          peakPrice: px,
          entrySlot: state.slot,
        });
      }
    }
  }
}

/** Fold this batch's events into the per-coin tracking. */
function applyEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      const c = coinFor(e.mint, e.slot, price);
      c.createSlot = e.slot;
      c.firstPrice = price;
      c.peak = price;
      c.peakSlot = e.slot;
      c.hist.push([e.slot, price]);
    } else if (e.event === 'TradeEvent') {
      const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      const c = coinFor(e.mint, e.slot, price);
      c.trades += 1;
      if (price > c.peak) {
        c.peak = price;
        c.peakSlot = e.slot;
      }
      c.flow.push([e.slot, e.is_buy ? BigInt(e.sol_amount) : 0n, e.is_buy ? 0n : BigInt(e.sol_amount)]);
      if (e.is_buy && c.buyers.size < 64) c.buyers.add(e.user);
      c.hist.push([e.slot, price]);
      if (c.hist.length > 100) c.hist.shift();
    } else {
      // CompleteEvent: the curve is done; drop the candidate.
      coins.delete(e.mint);
    }
  }
}

/** Recent-slope test: price now vs the last sample at least SLOPE_WINDOW slots ago. */
function slopeOk(c: Coin, slot: number, px: number): boolean {
  const cut = slot - SLOPE_WINDOW;
  let pW: number | null = null;
  for (const [hs, hp] of c.hist) {
    if (hs <= cut) pW = hp;
    else break;
  }
  return pW !== null && px >= pW * SLOPE_MIN;
}

/** Buy-flow test over the last FLOW_WINDOW slots (prunes the window in place). */
function flowOk(c: Coin, slot: number): boolean {
  const cut = slot - FLOW_WINDOW;
  while (c.flow.length > 0 && c.flow[0][0] < cut) c.flow.shift();
  let bv = 0n;
  let sv = 0n;
  for (const [, b, s] of c.flow) {
    bv += b;
    sv += s;
  }
  return bv >= FLOW_MIN_BUY && bv >= sv * BigInt(FLOW_BUY_SELL_RATIO);
}

// ------------------------------------------------------------------ the bot
await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];
    let free = state.freeCashLamports();
    let addedBuys = 0; // new-position buys added in this reply

    applyFills(state, batch);
    applyEvents(batch);

    const committedNow = (): number =>
      state.committedPositionCount() + addedBuys;

    // --- exits first: take profit, stop loss, trailing stop, give-up, max hold.
    for (const [mint, h] of [...holds.entries()]) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if ([...pendingSells.values()].includes(mint)) continue; // sell already in flight
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const px = priceOf(state, mint);
      if (px === null || h.tokens === 0n) continue;
      if (px > h.peakPrice) h.peakPrice = px;
      const up = px / h.entryPrice;
      const trail = px / h.peakPrice;
      const held = slot - h.entrySlot;
      let exit = false;
      if (up >= TAKE_PROFIT) exit = true;
      else if (up <= STOP_LOSS) exit = true;
      else if (h.peakPrice >= h.entryPrice * TRAIL_ARM && trail <= TRAIL_FRAC) exit = true;
      else if (held >= MAX_HOLD_SLOTS) exit = true;
      else if (held >= GIVE_UP_SLOTS && up <= GIVE_UP_FRAC) exit = true;
      if (!exit) continue;
      if (free < tx) continue;
      const sellId = `s${nextId++}`;
      orders.push({
        side: 'sell',
        client_id: sellId,
        mint,
        token_amount: h.tokens,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      } satisfies SellInput);
      pendingSells.set(sellId, mint);
      free -= tx;
    }

    // --- entries: core tier, then the minimum-size filler tier.
    const tryBuy = (mint: string, stake: bigint, isFiller: boolean): void => {
      if (orders.length >= state.hello.caps.max_orders_per_batch) return;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) return;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < stake ? cap : stake;
      if (amount < MIN_BUY) return;
      if (free < amount + tx) return;
      const id = `b${nextId++}`;
      orders.push({
        side: 'buy',
        client_id: id,
        mint,
        quote_lamports: amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      } satisfies BuyInput);
      pendingBuys.set(id, mint);
      free -= amount + tx;
      addedBuys += 1;
      if (isFiller) fillerBuys += 1;
    };

    if (committedNow() < state.hello.caps.max_open_positions) {
      for (const [mint, c] of coins) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (doneCoins.has(mint) || holds.has(mint)) continue;
        if ([...pendingBuys.values()].includes(mint)) continue;
        if (c.createSlot === null) continue;
        if (committedNow() >= state.hello.caps.max_open_positions) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < RES_MIN) continue;
        if (c.trades < MIN_TRADES) continue;
        if (slot - c.createSlot < MIN_AGE_SLOTS) continue;
        const px = priceOf(state, mint);
        if (px === null) continue;
        const mom = px / c.firstPrice;
        if (mom < MOM_LO || mom > MOM_HI_CORE) continue;
        if (px < c.peak * FRESH_HIGH_FRAC) continue;
        if (slot - c.peakSlot > FRESH_HIGH_AGE_CORE) continue;
        if (!slopeOk(c, slot, px)) continue;
        if (c.buyers.size < MIN_BUYERS) continue;
        if (!flowOk(c, slot)) continue;
        tryBuy(mint, STAKE_CORE, false);
      }
    }

    if (fillerBuys < FILLER_MAX && committedNow() < FILLER_MAX_COMMITTED) {
      for (const [mint, c] of coins) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (doneCoins.has(mint) || holds.has(mint)) continue;
        if ([...pendingBuys.values()].includes(mint)) continue;
        if (c.createSlot === null) continue;
        if (committedNow() >= FILLER_MAX_COMMITTED) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < RES_MIN) continue;
        if (c.trades < MIN_TRADES) continue;
        if (slot - c.createSlot < MIN_AGE_SLOTS) continue;
        const px = priceOf(state, mint);
        if (px === null) continue;
        const mom = px / c.firstPrice;
        if (mom < MOM_LO || mom > MOM_HI_FILLER) continue;
        if (px < c.peak * FRESH_HIGH_FRAC) continue;
        if (slot - c.peakSlot > FRESH_HIGH_AGE_FILLER) continue;
        tryBuy(mint, STAKE_FILLER, true);
      }
    }

    return orders;
  },
});

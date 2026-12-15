// Early-momentum + pullback-pyramid bot for agent-fun/replay/v2
// (pumpfun-forward-6h, 10 SOL paper, ranked by net PnL in SOL).
//
// The final window is unseen, so nothing here is fitted to a specific
// tape: every rule is causal (only events already delivered) and every
// threshold is a round, mechanism-based number.
//
// Mechanism: on a pump.fun bonding curve, price scales with the square
// of virtual quote reserves and a curve completes near ~85 SOL of real
// reserve. The multi-x segment is therefore the run from roughly
// 10-30 SOL of real reserve toward completion, but most fresh curves
// die. This bot buys only where demand is already proven on the tape
// AND still accelerating (recent buy flow dominating, reserve near its
// peak, many distinct buyers, creator not selling), starts on probation
// size, pyramids on strength and on shallow pullbacks that hold, banks
// winners in two stages, and exits hard on shock sells, reserve
// drawdown from peak, stalls, or a value stop.
//
// Guardrails are engineered, not hoped for:
//  - Breadth: a probe tier round-trips 0.015 SOL (buffer above the
//    0.01 SOL floor) on liquid coins until 30 distinct coins have
//    traded, escalating to multiple probes per batch with looser
//    thresholds if breadth is behind schedule late in the window.
//    Rejected probe buys are retried on other coins.
//  - Drawdown: at most 4 pyramid positions, each targeted at 30% of
//    mark-to-market equity and at most 18% of the coin's real reserve,
//    a 10% value stop, and an equity governor that halves new risk at
//    5% drawdown and halts new opens at 10%. Four simultaneous stops
//    cost roughly 4 x 0.30 x 0.10 = 12% of equity, far inside 50%.
//  - End of window: slot-count based (no clock). New opens stop at
//    82% of the 6h window, adds at 90%, everything flattens at 96.5%
//    so gains are realised in cash, not left as marks.
//
// Deterministic: no clock, no environment, no randomness; every map is
// insertion ordered and every sort has a total order.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Tuning {
  openMinRq: number; // SOL real reserve needed to open a pyramid
  openMaxRq: number; // above this the remaining upside is too thin
  minBuyers: number; // distinct buyers proving broad demand
  maxSellShare: number; // lifetime sell volume / total volume ceiling
  maxRecentSellShare: number; // same, over the recent flow window
  peakFrac: number; // reserve must sit within this fraction of its peak
  equityFrac: number; // target cost per pyramid as a share of equity
  reserveFrac: number; // target cost ceiling as a share of real reserve
  maxPyramids: number; // concurrent pyramid positions
  harvestRq: number; // flatten at/above this reserve, before completion
  shockShare: number; // one sell >= this share of reserve -> flatten
  trailDdLow: number; // reserve fall from peak -> flatten (rq < 30)
  trailDdHigh: number; // reserve fall from peak -> flatten (rq >= 30)
  stallSlots: number; // slots without a fresh reserve peak -> flatten
  valueStop: number; // estimated value < cost*(1-this) -> flatten
  bankAt1: number; // first bank when value >= cost*bankAt1
  bankShare1: number; // token share sold at first bank
  bankAt2: number; // second bank when value >= cost*bankAt2
  bankShare2: number; // token share sold at second bank
  probeCoins: number; // distinct coins the probe tier aims to cover
  probeSol: number; // probe buy size, buffered above the 0.01 SOL floor
  governorDd: number; // equity drawdown that halts new pyramid opens
  windowSlots: number; // 6h at ~400ms slots
}

export const TUNING: Tuning = {
  openMinRq: 9,
  openMaxRq: 58,
  minBuyers: 10,
  maxSellShare: 0.18,
  maxRecentSellShare: 0.25,
  peakFrac: 0.93,
  equityFrac: 0.3,
  reserveFrac: 0.18,
  maxPyramids: 4,
  harvestRq: 72,
  shockShare: 0.06,
  trailDdLow: 0.045,
  trailDdHigh: 0.03,
  stallSlots: 700,
  valueStop: 0.1,
  bankAt1: 1.28,
  bankShare1: 0.4,
  bankAt2: 1.65,
  bankShare2: 0.5,
  probeCoins: 30,
  probeSol: 0.015,
  governorDd: 0.1,
  windowSlots: 54000,
};

const LAMPORTS = 1e9;
const MIN_BUY = 10_000_000n; // 0.01 SOL round-trip floor
const FLOW_WINDOW = 450; // slots of recent flow kept per coin

interface FlowBucket { slot: number; buy: number; sell: number }

interface Tape {
  creator: string;
  sawCreate: boolean;
  creatorSellSol: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  flow: FlowBucket[];
  peakRq: number;
  peakSlot: number;
  lastRq: number;
  firstSlot: number;
  shockSlot: number;
  complete: boolean;
  isProbe: boolean;
  probeCooldownUntil: number;
  bankStage: number;
  entrySlot: number;
  leaving: boolean; // flatten in slices until flat; never re-enter
}

export function makeStrategy(t: Tuning) {
  const tape = new Map<string, Tape>();
  const tradedCoins = new Set<string>();
  let firstSlot = -1;
  let peakEquity = 0;
  let initialEquity = 0;

  const view = (mint: string, slot: number): Tape => {
    let v = tape.get(mint);
    if (v === undefined) {
      v = {
        creator: '', sawCreate: false, creatorSellSol: 0,
        buyers: new Set(), buySol: 0, sellSol: 0, flow: [],
        peakRq: 0, peakSlot: slot, lastRq: 0, firstSlot: slot,
        shockSlot: -1, complete: false, isProbe: false,
        probeCooldownUntil: -1, bankStage: 0, entrySlot: -1, leaving: false,
      };
      tape.set(mint, v);
    }
    return v;
  };

  const recentFlow = (v: Tape, slot: number): { buy: number; sell: number } => {
    let buy = 0;
    let sell = 0;
    for (const b of v.flow) {
      if (slot - b.slot <= FLOW_WINDOW) { buy += b.buy; sell += b.sell; }
    }
    return { buy, sell };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      const elapsed = slot - firstSlot;
      const frac = elapsed / t.windowSlots;
      for (const f of batch.fills) {
        if (f.status === 'filled') {
          tradedCoins.add(f.mint);
          const v = tape.get(f.mint);
          if (v && f.side === 'buy' && v.entrySlot < 0) v.entrySlot = slot;
        } else if (f.side === 'buy') {
          // A refused probe buy must not burn the coin's breadth slot:
          // clear the probe flag and cool the coin down, retry elsewhere.
          const v = tape.get(f.mint);
          if (v && v.isProbe && !state.positions.has(f.mint)) {
            v.isProbe = false;
            v.probeCooldownUntil = slot + 300;
          }
        }
      }

      // Fold the tape: per-coin demand features from this batch's events.
      const touched: string[] = [];
      const seenNow = new Set<string>();
      for (const e of batch.events) {
        const v = view(e.mint, slot);
        if (!seenNow.has(e.mint)) { seenNow.add(e.mint); touched.push(e.mint); }
        if (e.event === 'CreateEvent') {
          v.creator = e.creator;
          v.sawCreate = true;
        } else if (e.event === 'TradeEvent') {
          const rq = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
          const amt = Number(BigInt(e.quote_amount)) / LAMPORTS;
          let bucket = v.flow[v.flow.length - 1];
          if (!bucket || bucket.slot !== slot) {
            bucket = { slot, buy: 0, sell: 0 };
            v.flow.push(bucket);
            while (v.flow.length > 0 && slot - v.flow[0].slot > FLOW_WINDOW) v.flow.shift();
          }
          if (e.is_buy) {
            v.buyers.add(e.user);
            v.buySol += amt;
            bucket.buy += amt;
          } else {
            v.sellSol += amt;
            bucket.sell += amt;
            if (e.user === v.creator) v.creatorSellSol += amt;
            if (rq > 1 && amt >= t.shockShare * rq) v.shockSlot = slot;
          }
          v.lastRq = rq;
          if (rq > v.peakRq) { v.peakRq = rq; v.peakSlot = slot; }
        } else {
          v.complete = true;
        }
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      let free = state.freeCashLamports();
      const sellPending = new Set<string>();
      const buyPending = new Set<string>();
      const buyPendingSol = new Map<string, number>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') sellPending.add(p.order.mint);
        else {
          buyPending.add(p.order.mint);
          buyPendingSol.set(p.order.mint,
            (buyPendingSol.get(p.order.mint) ?? 0) + Number(BigInt(p.order.quote_lamports)) / LAMPORTS);
        }
      }

      // Mark-to-curve estimate of a holding, haircut for fees and impact:
      // selling x tokens into (vq, vt) returns about x*vq/(vt+x).
      const markValue = (mint: string): number => {
        const h = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!h || !curve || curve.virtual_token_reserves === 0n) return 0;
        const tokens = Number(h.token_amount);
        const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
        const vt = Number(curve.virtual_token_reserves);
        return (tokens * vq) / (vt + tokens) * 0.9875;
      };

      // Mark-to-market equity drives sizing and the drawdown governor.
      let equity = Number(state.cash) / LAMPORTS;
      for (const mint of state.positions.keys()) equity += markValue(mint);
      if (initialEquity === 0) initialEquity = equity;
      if (equity > peakEquity) peakEquity = equity;
      const equityDd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      const riskScale = equityDd > t.governorDd ? 0 : equityDd > t.governorDd / 2 ? 0.5 : 1;
      const noNewOpens = frac > 0.82 || riskScale === 0;
      const noAdds = frac > 0.9;
      const finalWindow = frac > 0.965;

      // ---- Exits first, so cash and slots free up before new risk.
      let pyramidsHeld = 0;
      for (const [mint, h] of state.positions) {
        const v = tape.get(mint);
        if (v && !v.isProbe) pyramidsHeld++;
        if (sellPending.has(mint) || orders.length >= orderCap) continue;
        const curve = state.curves.get(mint);
        if (curve?.complete) continue;
        const rq = Math.max(v?.lastRq ?? 0, Number(curve?.real_quote_reserves ?? 0n) / LAMPORTS);
        const cost = Number(h.cost_lamports) / LAMPORTS;
        const value = markValue(mint);

        let flatten = v?.leaving === true || finalWindow;
        if (v?.isProbe) flatten = true; // probes round-trip at once
        else if (rq >= t.harvestRq) flatten = true;
        else if (v && v.shockSlot >= 0 && slot - v.shockSlot <= 2) flatten = true;
        else if (v && v.creatorSellSol > 0.25) flatten = true;
        else if (v && v.peakRq > 0 && rq < v.peakRq * (1 - (rq < 30 ? t.trailDdLow : t.trailDdHigh))) flatten = true;
        else if (v && slot - v.peakSlot > t.stallSlots && value < cost * 1.15) flatten = true;
        else if (v && slot - v.peakSlot > t.stallSlots * 2) flatten = true;
        else if (v && v.entrySlot >= 0 && slot - v.entrySlot > 6000 && value < cost * 1.05) flatten = true;
        else if (cost > 0.02 && value < cost * (1 - t.valueStop)) flatten = true;

        if (flatten) {
          // Slice big exits: a sell quoting more than the reserve can
          // return is refused whole, so cap each slice near 45% of the
          // reserve and keep slicing on later batches until flat.
          let tokens = h.token_amount;
          const sliceCapSol = rq * 0.45;
          if (value > sliceCapSol && value > 0 && sliceCapSol > 0) {
            const shareBps = BigInt(Math.max(1, Math.floor((sliceCapSol / value) * 10000)));
            tokens = (h.token_amount * shareBps) / 10000n;
            if (tokens === 0n) tokens = h.token_amount / 100n + 1n;
          }
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 9000 });
          free -= txFee;
          if (v) {
            v.leaving = true;
            if (!v.isProbe && tokens === h.token_amount) pyramidsHeld--;
          }
          continue;
        }

        // Two-stage banked harvest: realise into strength, trail the rest.
        if (v && cost > 0) {
          const stage = v.bankStage === 0 && value >= cost * t.bankAt1 ? 1
            : v.bankStage === 1 && value >= cost * t.bankAt2 ? 2 : 0;
          if (stage > 0) {
            const share = stage === 1 ? t.bankShare1 : t.bankShare2;
            const part = (h.token_amount * BigInt(Math.round(share * 1000))) / 1000n;
            if (part > 0n && part < h.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 9000 });
              free -= txFee;
              v.bankStage = stage;
            }
          }
        }
      }

      // ---- Pyramid opens and adds, strongest proven demand first.
      // Score blends buyer breadth, reserve depth and recent buy flow;
      // mint string breaks ties so the order is total and replay-stable.
      interface Cand { mint: string; v: Tape; held: boolean; score: number }
      const cands: Cand[] = [];
      const consider = (mint: string, v: Tape): void => {
        if (v.complete || v.isProbe || v.leaving) return;
        const held = state.positions.has(mint);
        const flow = recentFlow(v, slot);
        const flowTotal = flow.buy + flow.sell;
        if (!held) {
          if (noNewOpens) return;
          if (pyramidsHeld + cands.filter((c) => !c.held).length >= t.maxPyramids) return;
          if (!v.sawCreate || v.creatorSellSol > 0.1) return;
          if (slot - v.firstSlot < 30 && v.lastRq < 25) return; // sniper zone
          if (v.lastRq < t.openMinRq || v.lastRq > t.openMaxRq) return;
          if (v.buyers.size < t.minBuyers) return;
          const total = v.buySol + v.sellSol;
          if (total > 0 && v.sellSol / total > t.maxSellShare) return;
          if (flowTotal > 0 && flow.sell / flowTotal > t.maxRecentSellShare) return;
          // Demand must still be arriving, not just have arrived once.
          if (flow.buy < Math.max(1.0, 0.07 * v.lastRq)) return;
          if (v.peakRq > 0 && v.lastRq < v.peakRq * t.peakFrac) return;
          if (v.shockSlot >= 0 && slot - v.shockSlot <= 5) return;
        } else {
          if (noAdds) return;
          if (v.lastRq >= t.harvestRq) return;
          if (v.shockSlot >= 0 && slot - v.shockSlot <= 5) return;
          if (v.creatorSellSol > 0.1) return;
          const peakRatio = v.peakRq > 0 ? v.lastRq / v.peakRq : 1;
          const onStrength = peakRatio >= 0.985;
          // Pullback pyramid: a shallow dip that holds while recent
          // flow still buys is a cheaper add than chasing the peak.
          const onPullback = peakRatio >= 0.93 && peakRatio < 0.985
            && flowTotal > 0 && flow.sell / flowTotal <= 0.2 && flow.buy >= 0.5;
          if (!onStrength && !onPullback) return;
        }
        const buyShare = flowTotal > 0 ? flow.buy / flowTotal : 0.5;
        cands.push({
          mint, v, held,
          score: v.buyers.size * Math.sqrt(Math.max(v.lastRq, 1)) * (0.5 + buyShare),
        });
      };
      for (const mint of touched) consider(mint, tape.get(mint)!);
      for (const mint of state.positions.keys()) {
        if (seenNow.has(mint)) continue;
        const v = tape.get(mint);
        if (v) consider(mint, v);
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      const positionCap = state.hello.caps.max_open_positions;
      for (const { mint, v, held } of cands) {
        if (orders.length >= orderCap) break;
        if (sellPending.has(mint)) continue;
        if (!held && state.committedPositionCount() +
            orders.filter((o) => o.side === 'buy').length >= positionCap) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap <= 0n) continue;
        const cost = held ? Number(state.positions.get(mint)!.cost_lamports) / LAMPORTS : 0;
        // Probation: a fresh pyramid stays small until reserve depth
        // confirms; after that it may grow to the equity/reserve target.
        const target = v.lastRq < 18
          ? 0.06
          : Math.min(equity * t.equityFrac * (held ? Math.max(riskScale, 0.5) : riskScale),
              v.lastRq * t.reserveFrac);
        const room = target - cost - (buyPendingSol.get(mint) ?? 0);
        if (room <= 0.005) continue;
        // Spread adds across batches: one slice never exceeds 12% of
        // equity, so a single bad fill cannot dominate the position.
        const slice = Math.min(room, equity * 0.12, (Number(cap) / LAMPORTS) * 0.97);
        let amount = BigInt(Math.floor(slice * LAMPORTS));
        if (amount > free - txFee) amount = free - txFee;
        if (amount < MIN_BUY) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 3000 });
        free -= amount + txFee;
        if (!held) pyramidsHeld++;
      }

      // ---- Probe tier: breadth guardrail. Cheap round trips on liquid
      // coins until 30 distinct coins have traded; escalates when
      // breadth is behind schedule so the >=20 rule is met even in a
      // quiet window. 30 x 0.015 SOL of flow is reused as each probe
      // exits; expected fee bleed is a few ten-thousandths per probe.
      if (tradedCoins.size < t.probeCoins && !finalWindow) {
        const behind = frac > 0.55 && tradedCoins.size < 24;
        const desperate = frac > 0.8 && tradedCoins.size < 21;
        const maxProbes = desperate ? 4 : behind ? 3 : 1;
        const minRq = desperate ? 1.5 : behind ? 2.5 : 4;
        const minBuyers = desperate ? 2 : behind ? 3 : 5;
        const peakNeed = desperate ? 0.9 : behind ? 0.93 : 0.95;
        let placed = 0;
        const probeCands: { mint: string; v: Tape }[] = [];
        for (const mint of touched) {
          const v = tape.get(mint)!;
          if (v.complete || v.leaving || v.isProbe) continue;
          if (slot < v.probeCooldownUntil) continue;
          if (tradedCoins.has(mint) || state.positions.has(mint) || buyPending.has(mint)) continue;
          if (orders.some((o) => o.side === 'buy' && o.mint === mint)) continue;
          if (v.lastRq < minRq || v.buyers.size < minBuyers || v.creatorSellSol > 0.1) continue;
          if (v.peakRq > 0 && v.lastRq < v.peakRq * peakNeed) continue;
          const amount = BigInt(Math.floor(t.probeSol * LAMPORTS));
          if (state.maxBuyLamports(mint) < amount) continue;
          probeCands.push({ mint, v });
        }
        probeCands.sort((a, b) => b.v.lastRq - a.v.lastRq || (a.mint < b.mint ? -1 : 1));
        for (const { mint, v } of probeCands) {
          if (placed >= maxProbes || orders.length >= orderCap) break;
          const committed = state.committedPositionCount() +
            orders.filter((o) => o.side === 'buy').length;
          if (committed >= positionCap) break;
          const amount = BigInt(Math.floor(t.probeSol * LAMPORTS));
          if (free < amount + txFee) break;
          v.isProbe = true;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 3000 });
          free -= amount + txFee;
          placed++;
        }
      }

      return orders.slice(0, orderCap);
    },
  };
}

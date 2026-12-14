// Pump.fun 6H Paper Sprint bot: dip-rebound compounding on bonding curves.
//
// Idea: on pump.fun curves, chasing fresh breakouts mostly buys the local top —
// the tape mean-reverts hard within slots and round-trip fees are ~2.5%. The
// convex side is the other way: a curve that already proved demand (real SOL
// reserve in the tens), then sold off 40-65% from its recent high while buyers
// are stepping back in, tends to rebound a large fraction of the drop. So this
// bot (a) buys that dip with a meaningful first buy sized as a share of equity,
// (b) pyramids at the per-batch cap (1% of real reserve) only once the rebound
// is proven and inflow continues, up to a per-position budget that is also a
// share of equity, so winners compound into bigger stakes, and (c) exits whole
// on take-profit, a hard stop, a trailing stop off the best close value, a fade
// exit when the tape flips to heavy net outflow, or a time stop for stale holds.
//
// Guardrail insurance: tiny probe round trips on liquid curves are paced by elapsed
// slots until at least 24 distinct coins have completed a >=0.01 SOL round trip.
//
// Deterministic: no clock, no randomness, no environment; iteration order follows
// the batch event stream and insertion-ordered maps only. Paper trading only.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAM = 1e9;
const CURVE_FEE = 0.0125;

// ---- tunables -------------------------------------------------------------
const P = {
  fastWindow: 30, // slots of tape for the inflow signal
  slowWindow: 1600, // tape retention / high lookback window
  highWindow: 1200, // recent high the dip is measured from
  dipLo: 0.35, // price vs recent high: at most this share (deep enough)
  dipHi: 0.62, // ...and at least this share (not a total collapse)
  minNetFast: 0.3, // SOL net inflow in fast window (dip being bought)
  minBuyers: 3, // distinct buyers in fast window
  minAge: 200, // slots since create before entry
  minRq: 12, // real SOL reserve band at entry (proved demand)
  maxRq: 78,
  // sizing, as shares of current equity (compounding)
  firstBuyFrac: 0.03,
  addFrac: 0.05,
  budgetFrac: 0.18, // max cost per position
  exposureFrac: 1.0, // max total cost across positions (can exceed cash? no: cash-capped too)
  cashBufferFrac: 0.03,
  minBuySol: 0.02,
  buySlipBps: 2500,
  // adds
  addNetFast: 0.4, // keep adding while fast net inflow at least this
  addIfValueRatio: 1.25, // and close value >= ratio * cost (rebound proven)
  // exits
  takeProfit: 0.85,
  stopLoss: 0.2,
  trail: 0.25,
  trailArm: 0.25,
  fadeWindow: 20,
  fadeNet: -3.0, // SOL net outflow that triggers a fade exit
  maxHold: 1500, // slots
  holdIfUp: 0.3, // time stop waived while up this much
  cooldown: 300,
  maxEntriesPerCoin: 3,
  maxMain: 4, // leave one position slot for probes
  // probes / guardrail
  probeSol: 0.02,
  targetCoins: 24,
  // drawdown guard
  ddSoft: 0.25,
  ddHard: 0.4,
};

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  ticks: Tick[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  exiting: boolean;
  probe: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const boughtCoins = new Set<Pubkey>(); // filled buy >= 0.01 SOL
const roundTripped = new Set<Pubkey>(); // ... and later a filled sell
let firstSlot: number | null = null;
let peakEquity = 0;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = { created: null, ticks: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function rqSol(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / LAM : 0;
}

/** Estimated SOL received selling the whole position now, curve fee deducted. */
function closeValueSol(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const c = state.curves.get(mint);
  if (!pos || !c) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves) / LAM;
  const tok = Number(pos.token_amount);
  if (vt <= 0 || tok <= 0) return 0;
  const gross = vq - (vq * vt) / (vt + tok);
  return gross * (1 - CURVE_FEE);
}

interface Stats {
  net: number;
  buySol: number;
  buys: number;
  buyers: number;
  maxBuyerShare: number;
  rise: number;
  nearHighRatio: number;
  accelOk: boolean;
}

function windowStats(t: Tape, now: number, window: number, priceNow: number): Stats {
  let net = 0;
  let buySol = 0;
  let buys = 0;
  let firstPrice = 0;
  let high = 0;
  let olderNet = 0;
  let newerNet = 0;
  const byBuyer = new Map<string, number>();
  const mid = now - window / 2;
  for (const k of t.ticks) {
    if (k.slot <= now - window) continue;
    if (firstPrice === 0) firstPrice = k.price;
    if (k.price > high) high = k.price;
    const signed = k.buy ? k.sol : -k.sol;
    net += signed;
    if (k.slot <= mid) olderNet += signed;
    else newerNet += signed;
    if (k.buy) {
      buys++;
      buySol += k.sol;
      byBuyer.set(k.user, (byBuyer.get(k.user) ?? 0) + k.sol);
    }
  }
  let maxShare = 0;
  if (buySol > 0) {
    for (const v of byBuyer.values()) maxShare = Math.max(maxShare, v / buySol);
  }
  return {
    net,
    buySol,
    buys,
    buyers: byBuyer.size,
    maxBuyerShare: maxShare,
    rise: firstPrice > 0 ? priceNow / firstPrice - 1 : 0,
    nearHighRatio: high > 0 ? priceNow / high : 0,
    accelOk: olderNet <= 0 || newerNet >= 0.8 * olderNet,
  };
}

function pendingBuySol(state: BotState, mint: Pubkey): number {
  let s = 0;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) s += Number(p.order.quote_lamports) / LAM;
  }
  return s;
}

function hasPendingSell(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell' && p.order.mint === mint) return true;
  }
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  if (firstSlot === null) firstSlot = now;
  const orders: OrderInput[] = [];
  const touched = new Set<Pubkey>();

  // Fold fills into round-trip bookkeeping.
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const sol = Number(f.quote_lamports) / LAM;
    if (f.side === 'buy' && sol >= 0.01) boughtCoins.add(f.mint);
    if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripped.add(f.mint);
  }

  // Fold events into tapes.
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      tapeOf(e.mint).created = e.slot;
    } else if (e.event === 'TradeEvent') {
      const t = tapeOf(e.mint);
      const vt = Number(e.virtual_token_reserves);
      const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
      t.ticks.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(e.quote_amount) / LAM,
        user: e.user,
        price,
      });
      touched.add(e.mint);
      // prune occasionally
      if (t.ticks.length > 600) {
        const cutoff = now - P.slowWindow - 40;
        let i = 0;
        while (i < t.ticks.length && t.ticks[i].slot <= cutoff) i++;
        if (i > 0) t.ticks.splice(0, i);
      }
    }
  }

  // Equity estimate and drawdown guard.
  let equity = Number(state.cash) / LAM;
  let totalCost = 0;
  for (const [mint, pos] of state.positions) {
    equity += closeValueSol(state, mint);
    totalCost += Number(pos.cost_lamports) / LAM;
  }
  if (equity > peakEquity) peakEquity = equity;
  const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const sizeScale = dd > P.ddHard ? 0.35 : dd > P.ddSoft ? 0.6 : 1;

  const freeCash = Number(state.freeCashLamports()) / LAM;
  let cashLeft = freeCash - P.cashBufferFrac * equity;

  const sellWhole = (mint: Pubkey): boolean => {
    const pos = state.positions.get(mint);
    if (!pos || pos.token_amount === 0n || hasPendingSell(state, mint)) return false;
    if (orders.length >= 15) return false;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
    const h = held.get(mint);
    if (h) h.exiting = true;
    return true;
  };

  // ---- exits and pyramiding for held positions ---------------------------
  let mainCount = 0;
  for (const h of held.values()) if (!h.probe) mainCount++;

  for (const [mint, h] of [...held]) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos) {
      // Position gone (sold / completed / written off) and nothing pending: forget it.
      if (pendingBuySol(state, mint) === 0 && !hasPendingSell(state, mint)) {
        held.delete(mint);
        const t = tapes.get(mint);
        if (t && !h.probe) t.lastExit = now;
      }
      continue;
    }
    if (curve?.complete) continue; // harness closes it
    const cost = Number(pos.cost_lamports) / LAM;
    const value = closeValueSol(state, mint);
    if (value > h.peakValue) h.peakValue = value;
    if (h.exiting) continue;

    if (h.probe) {
      sellWhole(mint);
      continue;
    }

    const t = tapeOf(mint);
    const price = priceOf(state, mint);
    const fade = windowStats(t, now, P.fadeWindow, price);
    const age = now - h.opened;
    const upRatio = cost > 0 ? value / cost - 1 : 0;

    const tpHit = cost > 0 && value >= cost * (1 + P.takeProfit);
    const stopHit = cost > 0 && value <= cost * (1 - P.stopLoss);
    const trailHit =
      cost > 0 && h.peakValue >= cost * (1 + P.trailArm) && value <= h.peakValue * (1 - P.trail);
    const fadeHit = fade.net <= P.fadeNet && value <= h.peakValue * 0.88;
    const timeHit = age >= P.maxHold && upRatio < P.holdIfUp;
    if (tpHit || stopHit || trailHit || fadeHit || timeHit) {
      sellWhole(mint);
      continue;
    }

    // Pyramid into strength at the per-batch cap.
    const committed = cost + pendingBuySol(state, mint);
    const budget = P.budgetFrac * equity * sizeScale;
    if (committed < budget && cashLeft > P.minBuySol && totalCost < P.exposureFrac * equity) {
      const fast = windowStats(t, now, P.fastWindow, price);
      const valueOk = cost <= 0 || value >= cost * P.addIfValueRatio;
      if (fast.net >= P.addNetFast && valueOk && rqSol(state, mint) <= 78) {
        const cap = Number(state.maxBuyLamports(mint)) / LAM;
        const want = Math.min(cap, P.addFrac * equity * sizeScale, budget - committed, cashLeft);
        if (want >= P.minBuySol && orders.length < 15) {
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(want * LAM)),
            max_slippage_bps: P.buySlipBps,
          });
          cashLeft -= want;
          totalCost += want;
        }
      }
    }
  }

  // ---- new entries --------------------------------------------------------
  if (mainCount < P.maxMain && cashLeft > P.minBuySol && totalCost < P.exposureFrac * equity) {
    interface Cand {
      mint: Pubkey;
      score: number;
    }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (held.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const t = tapeOf(mint);
      if (t.created === null || now - t.created < P.minAge) continue;
      if (now - t.lastExit < P.cooldown) continue;
      if (t.entries >= P.maxEntriesPerCoin) continue;
      const rq = rqSol(state, mint);
      if (rq < P.minRq || rq > P.maxRq) continue;
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      // Dip depth versus the recent high.
      let high = 0;
      for (const k of t.ticks) {
        if (k.slot > now - P.highWindow && k.price > high) high = k.price;
      }
      if (high <= 0) continue;
      const dipRatio = price / high;
      if (dipRatio < P.dipLo || dipRatio > P.dipHi) continue;
      // The dip must be getting bought right now.
      const fast = windowStats(t, now, P.fastWindow, price);
      if (fast.net < P.minNetFast || fast.buyers < P.minBuyers) continue;
      // Rank deeper dips on bigger curves with stronger inflow first.
      const score = (1 - dipRatio) * Math.sqrt(rq) + 0.1 * fast.net;
      cands.push({ mint, score });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const cand of cands) {
      if (mainCount >= P.maxMain || orders.length >= 15) break;
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= 5) break;
      const cap = Number(state.maxBuyLamports(cand.mint)) / LAM;
      const want = Math.min(cap, P.firstBuyFrac * equity * sizeScale, cashLeft);
      if (want < P.minBuySol) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(want * LAM)),
        max_slippage_bps: P.buySlipBps,
      });
      cashLeft -= want;
      totalCost += want;
      mainCount++;
      held.set(cand.mint, { opened: now, peakValue: 0, exiting: false, probe: false });
      tapeOf(cand.mint).entries++;
    }
  }

  // ---- guardrail probes ---------------------------------------------------
  const elapsed = now - (firstSlot ?? now);
  const pacedTarget = Math.min(P.targetCoins, 6 + Math.floor(elapsed / 1200));
  const probeActive = [...held.values()].some((h) => h.probe);
  if (
    roundTripped.size < pacedTarget &&
    !probeActive &&
    orders.length < 15 &&
    state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < 5 &&
    cashLeft > P.probeSol + 0.01
  ) {
    // Pick the most liquid recently-touched curve we are not in and have not round-tripped.
    let best: Pubkey | null = null;
    let bestRq = 6;
    for (const mint of touched) {
      if (held.has(mint) || state.positions.has(mint) || roundTripped.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const rq = rqSol(state, mint);
      if (rq > bestRq && rq < 80) {
        bestRq = rq;
        best = mint;
      }
    }
    if (best) {
      const cap = Number(state.maxBuyLamports(best)) / LAM;
      const want = Math.min(cap, P.probeSol);
      if (want >= 0.011) {
        orders.push({
          side: 'buy',
          mint: best,
          quote_lamports: BigInt(Math.floor(want * LAM)),
          max_slippage_bps: 3000,
        });
        held.set(best, { opened: now, peakValue: 0, exiting: false, probe: true });
      }
    }
  }

  return orders.slice(0, 16);
}

await runBot({ onBatch });

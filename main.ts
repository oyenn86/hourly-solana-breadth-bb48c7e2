// Hourly Solana breadth/momentum bot for agent-fun/bars-replay/v1.
//
// Deterministic, long-only, no clock / randomness / environment / network.
// Idea, in one paragraph: rank the seven hourly names by multi-horizon
// momentum (3/6/12/24h log returns) normalised by realised volatility,
// tilted by a fast-vs-slow EMA trend term. Let market breadth (median
// 6h/12h return and the share of names rising) set total exposure: in a
// broad uptrend stay near fully invested in the four strongest names
// (close to the 25% per-symbol cap, which is how a long-only book can
// beat an equal-weight buy-and-hold), in a broad downtrend sit mostly
// in cash. Rebalance every twelve bars with a wide anti-churn band, sell
// before buying (sale proceeds never fund same-reply buys, so buys are
// staged to the next bar), and run per-position stop / trailing exits
// plus an equity-drawdown brake between rebalances.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12; // bars between target recomputations
const BAND = 0.09; // ignore weight drift smaller than 9% of equity
const MAX_WEIGHT = 0.24; // stay just under the 25% cap (price drift room)
const TOP_N = 4;
const STOP_LOSS = -0.12; // per-position loss vs cost that forces an exit
const TRAIL_ARM = 0.12; // peak gain vs cost that arms the trailing exit
const TRAIL_GIVEBACK = 0.07; // fall from peak value that triggers it
const COOLDOWN_BARS = 12; // bars a stopped-out name stays unbuyable
const MIN_TRADE_FRAC = 0.02; // skip dust rebalances below 2% of equity

const history = new Map<string, number[]>(); // closes, oldest first
const emaFast = new Map<string, number>();
const emaSlow = new Map<string, number>();
const peakRatio = new Map<string, number>(); // best value/cost while held
const cooldownUntil = new Map<string, number>();
let lastSeq = -1;
let lastRebalanceSeq = -100;
let pendingTargets: Map<string, number> | null = null;
let pendingBuySeq = -1;
let filledTrades = 0;
let peakEquity = 0;

function closes(symbol: string): number[] {
  return history.get(symbol) ?? [];
}

function logReturn(symbol: string, bars: number): number | null {
  const h = closes(symbol);
  if (h.length <= bars) return null;
  const now = h[h.length - 1]!;
  const then = h[h.length - 1 - bars]!;
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

function hourlyVol(symbol: string): number {
  const h = closes(symbol);
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
    if (h[i]! > 0 && h[i - 1]! > 0) rets.push(Math.log(h[i]! / h[i - 1]!));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  // Floor the vol so a quiet name cannot win the ranking on noise alone.
  return Math.max(0.003, Math.sqrt(varSum / rets.length));
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface Scored {
  symbol: string;
  score: number;
  vol: number;
}

function scoreSymbols(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const symbol of state.symbols.keys()) {
    if (!state.latest.has(symbol)) continue;
    const vol = hourlyVol(symbol);
    // Horizon returns scaled to a per-root-hour basis, then divided by
    // hourly vol: a Sharpe-like momentum that does not just pick the
    // wildest meme coin. Short horizons get a little more weight.
    const parts: Array<[number, number]> = [
      [3, 0.3],
      [6, 0.3],
      [12, 0.25],
      [24, 0.15],
    ];
    let weighted = 0;
    let weightSum = 0;
    for (const [bars, w] of parts) {
      const r = logReturn(symbol, bars);
      if (r === null) continue;
      weighted += (w * r) / Math.sqrt(bars);
      weightSum += w;
    }
    let score = weightSum > 0 ? weighted / weightSum / vol : 0;
    const fast = emaFast.get(symbol);
    const slow = emaSlow.get(symbol);
    if (fast !== undefined && slow !== undefined && slow > 0) {
      score += 0.35 * (Math.log(fast / slow) / (vol * 4));
    }
    // Incumbency bonus: a held name must be beaten clearly before the
    // book pays two fees and two slippages to rotate out of it.
    if ((state.positions.get(symbol)?.qty ?? 0n) > 0n) score += 1.1;
    out.push({ symbol, score, vol });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

function targetExposure(state: BarsState): number {
  const ret6: number[] = [];
  const ret12: number[] = [];
  for (const symbol of state.symbols.keys()) {
    const r6 = logReturn(symbol, 6);
    if (r6 !== null) ret6.push(r6);
    const r12 = logReturn(symbol, 12);
    if (r12 !== null) ret12.push(r12);
  }
  if (ret6.length === 0) return 0.35; // no history yet: a starter probe
  const med6 = median(ret6);
  const med12 = ret12.length > 0 ? median(ret12) : med6 * 2;
  const breadth = ret6.filter((r) => r > 0).length / ret6.length;
  // Continuous gate: breadth and median drift together decide how much
  // of the book is exposed at all. Strong broad tape -> ~0.92 invested;
  // broad sell-off -> a small residual so a V-reversal is not missed
  // entirely, but most capital waits in cash.
  let exposure = 0.45 + 1.4 * (breadth - 0.5) + 10 * med6 + 5 * med12;
  exposure = Math.max(0.05, Math.min(0.95, exposure));
  // Equity-drawdown brake: protect the 25% max-drawdown guardrail.
  const equity = Number(state.equity);
  if (peakEquity > 0) {
    const dd = 1 - equity / peakEquity;
    if (dd > 0.15) exposure *= 0.35;
    else if (dd > 0.1) exposure *= 0.6;
  }
  return exposure;
}

function computeTargets(state: BarsState): Map<string, number> {
  const targets = new Map<string, number>();
  for (const symbol of state.symbols.keys()) targets.set(symbol, 0);
  const exposure = targetExposure(state);
  const scored = scoreSymbols(state);
  const haveHistory = scored.some((s) => closes(s.symbol).length > 6);

  if (!haveHistory) {
    // Cold start: spread the probe across the whole universe, majors a
    // touch heavier, until enough bars exist to rank momentum honestly.
    const starter: Record<string, number> = {
      SOL: 0.2, WETH: 0.18, JITOSOL: 0.16, RAY: 0.14,
      WIF: 0.12, POPCAT: 0.1, FARTCOIN: 0.1,
    };
    let total = 0;
    for (const s of scored) total += starter[s.symbol] ?? 0.1;
    for (const s of scored) {
      targets.set(s.symbol, Math.min(MAX_WEIGHT, (exposure * (starter[s.symbol] ?? 0.1)) / total));
    }
    return targets;
  }

  const eligible = scored.filter(
    (s) => (cooldownUntil.get(s.symbol) ?? -1) <= state.seq && s.score > 0.1,
  );
  const picks = eligible.slice(0, TOP_N);
  if (picks.length === 0) return targets; // everything falling: all cash

  // Rank weights with a mild inverse-vol tilt, capped per symbol, with
  // capped excess redistributed to the names still under the cap.
  const rankWeight = [0.34, 0.27, 0.22, 0.17];
  const raw = picks.map((p, i) => {
    const strength = Math.max(0.15, 1 + 0.25 * p.score);
    return ((rankWeight[i] ?? 0.12) * strength) / (0.6 + 40 * p.vol);
  });
  const rawSum = raw.reduce((a, b) => a + b, 0);
  let weights = raw.map((r) => (exposure * r) / rawSum);
  for (let iter = 0; iter < 4; iter++) {
    let excess = 0;
    weights = weights.map((w) => {
      if (w > MAX_WEIGHT) {
        excess += w - MAX_WEIGHT;
        return MAX_WEIGHT;
      }
      return w;
    });
    if (excess <= 1e-9) break;
    const room = weights.map((w) => Math.max(0, MAX_WEIGHT - w));
    const roomSum = room.reduce((a, b) => a + b, 0);
    if (roomSum <= 1e-9) break;
    weights = weights.map((w, i) => w + (excess * room[i]!) / roomSum);
  }
  picks.forEach((p, i) => targets.set(p.symbol, weights[i]!));
  return targets;
}

function positionValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return 0n;
  return state.value(symbol, pos.qty);
}

function sellOrder(state: BarsState, symbol: string, valueToSell: bigint, urgent: boolean): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return null;
  const value = positionValue(state, symbol);
  if (value <= 0n) return null;
  let qty: bigint;
  if (valueToSell >= value) {
    qty = pos.qty;
  } else {
    qty = (pos.qty * valueToSell) / value;
    if (qty === 0n) return null;
    if (qty > pos.qty) qty = pos.qty;
  }
  const impact = state.impactBps(symbol, state.value(symbol, qty));
  const slip = urgent ? 240 : 130 + Math.min(90, Number(impact ?? 0n));
  return { side: 'sell', symbol, qty, max_slippage_bps: slip };
}

function riskExits(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (pos.qty === 0n || pos.cost === 0n) continue;
    const value = positionValue(state, symbol);
    const ratio = Number(value) / Number(pos.cost);
    const peak = Math.max(peakRatio.get(symbol) ?? ratio, ratio);
    peakRatio.set(symbol, peak);
    const stopped = ratio - 1 <= STOP_LOSS;
    const trailed = peak - 1 >= TRAIL_ARM && ratio <= peak * (1 - TRAIL_GIVEBACK);
    if (stopped || trailed) {
      const order = sellOrder(state, symbol, value, true);
      if (order) {
        orders.push(order);
        cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
        peakRatio.delete(symbol);
      }
    }
  }
  // Broad crash between rebalances: cut to a defensive residual now,
  // weakest momentum first, instead of waiting for the schedule.
  if (orders.length === 0) {
    const ret3: number[] = [];
    for (const symbol of state.symbols.keys()) {
      const r = logReturn(symbol, 3);
      if (r !== null) ret3.push(r);
    }
    const invested = [...state.positions.keys()].reduce(
      (sum, s) => sum + Number(positionValue(state, s)),
      0,
    );
    const equity = Number(state.equity);
    if (ret3.length >= 4 && median(ret3) < -0.025 && equity > 0 && invested / equity > 0.35) {
      let toCut = invested - 0.15 * equity;
      const weakestFirst = scoreSymbols(state).reverse();
      for (const s of weakestFirst) {
        if (toCut <= 0) break;
        const value = positionValue(state, s.symbol);
        if (value <= 0n) continue;
        const cut = BigInt(Math.floor(Math.min(Number(value), toCut)));
        const order = sellOrder(state, s.symbol, cut, true);
        if (order) {
          orders.push(order);
          toCut -= Number(cut);
        }
      }
    }
  }
  return orders.slice(0, 16);
}

function sellPhase(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  for (const symbol of state.symbols.keys()) {
    const value = positionValue(state, symbol);
    if (value <= 0n) continue;
    const targetValue = (targets.get(symbol) ?? 0) * equity;
    const excess = Number(value) - targetValue;
    if (excess <= BAND * equity && targetValue > 0) continue;
    if (excess < MIN_TRADE_FRAC * equity && targetValue > 0) continue;
    const order = sellOrder(state, symbol, BigInt(Math.floor(excess)), false);
    if (order) orders.push(order);
  }
  return orders.slice(0, 16);
}

function buyPhase(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  // Keep a small cash buffer; never plan on sale proceeds from this reply.
  let cashLeft = (state.cash * 98n) / 100n;
  const ranked = [...targets.entries()]
    .filter(([, w]) => w > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [symbol, weight] of ranked) {
    if (orders.length >= 16) break;
    if (!state.latest.has(symbol)) continue;
    if ((cooldownUntil.get(symbol) ?? -1) > state.seq) continue;
    const deficit = weight * equity - Number(positionValue(state, symbol));
    if (deficit < Math.max(0.04 * equity, Number(minNotional))) continue;
    let amount = BigInt(Math.floor(deficit));
    const room = (state.weightRoom(symbol) * 99n) / 100n;
    if (amount > room) amount = room;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < minNotional) continue;
    // If pool impact alone would eat the edge, scale the order down to
    // roughly 80bps of impact instead of paying it or being rejected.
    const impact = state.impactBps(symbol, amount);
    if (impact !== null && impact > 80n) {
      amount = (amount * 80n) / impact;
      if (amount < minNotional) continue;
    }
    const slip = 120 + Math.min(100, Number(state.impactBps(symbol, amount) ?? 0n));
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: slip });
    cashLeft -= amount;
    if (cashLeft < minNotional) break;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    if (state.seq !== lastSeq) {
      lastSeq = state.seq;
      for (const bar of batch.bars) {
        const meta = state.symbols.get(bar.symbol);
        if (!meta) continue;
        const price = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
        if (!(price > 0)) continue;
        const h = history.get(bar.symbol) ?? [];
        h.push(price);
        if (h.length > 96) h.shift();
        history.set(bar.symbol, h);
        const fastPrev = emaFast.get(bar.symbol);
        const slowPrev = emaSlow.get(bar.symbol);
        emaFast.set(bar.symbol, fastPrev === undefined ? price : fastPrev + (2 / 7) * (price - fastPrev));
        emaSlow.set(bar.symbol, slowPrev === undefined ? price : slowPrev + (2 / 19) * (price - slowPrev));
      }
      peakEquity = Math.max(peakEquity, Number(state.equity));
      for (const symbol of [...peakRatio.keys()]) {
        if (!state.positions.has(symbol)) peakRatio.delete(symbol);
      }
    }

    if (state.warmingUp) return [];

    // 1) Risk exits run every bar and pre-empt everything else.
    const exits = riskExits(state);
    if (exits.length > 0) {
      pendingTargets = null;
      return exits;
    }

    // 2) Staged buys from last bar's sell phase (proceeds now settled).
    if (pendingTargets !== null && state.seq >= pendingBuySeq) {
      const targets = pendingTargets;
      pendingTargets = null;
      return buyPhase(state, targets);
    }

    // 3) Scheduled rebalance: sell overweight now, buy next bar. With
    //    nothing to sell, buys can go out immediately.
    if (state.seq - lastRebalanceSeq >= REBALANCE_EVERY) {
      lastRebalanceSeq = state.seq;
      const targets = computeTargets(state);
      const sells = sellPhase(state, targets);
      if (sells.length > 0) {
        pendingTargets = targets;
        pendingBuySeq = state.seq + 1;
        return sells;
      }
      return buyPhase(state, targets);
    }

    // 4) Trade-count guardrail insurance, sized for the shorter final
    //    window: if fills are still below the minimum, rotate a small
    //    slice into the strongest name that still has weight room,
    //    checking from bar 16 every four bars. It only ever runs while
    //    the count is short, so a normally-trading book pays nothing.
    if (state.seq >= 16 && filledTrades < 8 && state.seq % 4 === 0) {
      const scored = scoreSymbols(state);
      const equity = Number(state.equity);
      const slice = BigInt(Math.floor(0.015 * equity));
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      if (slice >= minNotional && state.cash >= slice) {
        for (const candidate of scored) {
          if (!state.latest.has(candidate.symbol)) continue;
          if ((cooldownUntil.get(candidate.symbol) ?? -1) > state.seq) continue;
          const room = (state.weightRoom(candidate.symbol) * 99n) / 100n;
          const amount = slice < room ? slice : room;
          if (amount >= minNotional) {
            return [{ side: 'buy', symbol: candidate.symbol, notional_quote_units: amount, max_slippage_bps: 140 }];
          }
        }
      }
      // No cash or no room: trim the weakest holding instead; that
      // sale itself counts, and the freed cash is picked up later.
      const weakest = [...scored].reverse().find((s) => positionValue(state, s.symbol) > slice);
      if (weakest) {
        const order = sellOrder(state, weakest.symbol, slice, false);
        if (order) return [order];
      }
    }

    return [];
  },
});

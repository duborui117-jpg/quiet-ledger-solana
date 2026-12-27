/**
 * QUIET LEDGER — patient probes, two leaders, cash as a position
 *
 * Competition: Hourly SOL/USDC Paper Trading Challenge (Dec 27), make.fun bars-replay/v1.
 * Philosophy: In a short 72h forward window where buy-and-hold can lose sharply, cash is a
 * position. Open with tiny equal 2.5% probes on k==0 so the >=8-trade guardrail is met with
 * minimal risk, cut losers and trailing breakdowns promptly on every bar, and concentrate into
 * at most two proven trend leaders (score > 0.002) on a patient 12-hour cadence.
 *
 * Pure erasable TypeScript for Node 22+: deterministic, zero imports beyond vendor shim.
 */

import { runBars, BPS, type BarsState, type Batch, type Bot, type OrderInput } from './vendor/makefun-bars.ts';

// --- Strategy parameters (bigint basis points for quote-unit sizing) ---
const PROBE_WEIGHT_BPS = 250n; // 2.5% of equity per probe on k==0
const CASH_DEPLOY_BPS = 9_500n; // keep 5% cash buffer for fees/slippage
const EQUITY_PRESERVE_BPS = 9_600n; // pause adds below 96% of equity peak
const HARD_STOP_COST_BPS = 9_800n; // cut position if mark value < 98% of cost
const LEADER_WEIGHTS_BPS: readonly bigint[] = [2_000n, 1_500n]; // 20% rank0, 15% rank1
const ADD_SHORTFALL_BPS = 400n; // require >4% equity shortfall to add (avoids churn)
const ENTRY_MAX_SLIPPAGE_BPS = 400;
const EXIT_MAX_SLIPPAGE_BPS = 10_000;

const EMA_FAST_ALPHA = 2 / (5 + 1);
const EMA_SLOW_ALPHA = 2 / (20 + 1);
const MIN_SIGNAL_CLOSES = 12;
const MOM_LONG_LOOKBACK = 36;
const MOM_SHORT_LOOKBACK = 12;
const VOL_LOOKBACK = 36;
const VOL_MIN_RETURNS = 3;
const VOL_FALLBACK = 0.006;
const FRESH_HIGH_LOOKBACK = 18;
const FRESH_HIGH_TOLERANCE = 0.9985;
const SCORE_SHORT_MOM_WEIGHT = 0.4;
const SCORE_VOL_PENALTY = 0.03;
const MIN_CANDIDATE_SCORE = 0.002;
const HIGH_VOL_THRESHOLD = 0.015;
const TRAIL_STOP_FLOOR = 0.025;
const TRAIL_STOP_VOL_MULT = 2.5;
const STALE_EXIT_MIN_HELD_BARS = 12;
const STALE_EXIT_EMA_FACTOR = 0.997;
const ADD_CADENCE_BARS = 12;

interface SymbolHistory {
  readonly symbol: string;
  readonly universeIndex: number;
  closes: number[];
  ema5: number | null;
  ema20: number | null;
  heldPeakClose: number | null;
  firstSeenBar: number | null;
}

interface SymbolSignal {
  readonly symbol: string;
  readonly universeIndex: number;
  readonly vol: number;
  readonly trendUp: boolean;
  readonly freshHigh: boolean;
  readonly score: number;
}

interface PlannedBuy {
  readonly symbol: string;
  readonly desired: bigint;
}

interface LedgerContext {
  initialized: boolean;
  universe: string[];
  minNotional: bigint;
  maxOrdersPerBar: number;
  equityPeak: bigint;
  trackers: Map<string, SymbolHistory>;
}

// --- Pure math & signal helpers ---

function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/**
 * Stdev of the last up-to-36 log returns; falls back to 0.006 when fewer than 3 returns exist
 * so early-bar trailing stops still have a sensible volatility floor.
 */
function computeVolatility(closes: readonly number[]): number {
  const n = closes.length;
  if (n - 1 < VOL_MIN_RETURNS) return VOL_FALLBACK;

  const count = Math.min(VOL_LOOKBACK, n - 1);
  const startIdx = n - count;
  const returns: number[] = [];

  for (let i = startIdx; i < n; i++) {
    const prev = closes[i - 1]!;
    const curr = closes[i]!;
    if (prev > 0 && curr > 0) returns.push(Math.log(curr / prev));
  }
  if (returns.length < VOL_MIN_RETURNS) return VOL_FALLBACK;

  let sum = 0;
  for (let i = 0; i < returns.length; i++) sum += returns[i]!;
  const mean = sum / returns.length;

  let sqDiffSum = 0;
  for (let i = 0; i < returns.length; i++) {
    const d = returns[i]! - mean;
    sqDiffSum += d * d;
  }
  return Math.sqrt(sqDiffSum / returns.length);
}

/**
 * Compute momentum, trend, breakout, and composite score for one symbol.
 * Returns null until at least 12 closes have been recorded.
 */
function computeSignal(tracker: SymbolHistory): SymbolSignal | null {
  const closes = tracker.closes;
  const n = closes.length;
  if (n < MIN_SIGNAL_CLOSES || tracker.ema5 === null || tracker.ema20 === null) return null;

  const latest = closes[n - 1]!;
  const ref36 = closes[Math.max(0, n - 1 - MOM_LONG_LOOKBACK)]!;
  const ref12 = closes[Math.max(0, n - 1 - MOM_SHORT_LOOKBACK)]!;
  if (latest <= 0 || ref36 <= 0 || ref12 <= 0) return null;

  const mom36 = Math.log(latest / ref36);
  const mom12 = Math.log(latest / ref12);
  const vol = computeVolatility(closes);
  const trendUp = tracker.ema5 > tracker.ema20;

  // Fresh high: latest close is at or within 15 bps of the prior 18-bar max (excluding latest).
  const prevStart = Math.max(0, n - 1 - FRESH_HIGH_LOOKBACK);
  let priorMax = -Infinity;
  for (let i = prevStart; i < n - 1; i++) {
    if (closes[i]! > priorMax) priorMax = closes[i]!;
  }
  const freshHigh = priorMax > 0 && latest >= priorMax * FRESH_HIGH_TOLERANCE;

  const score =
    mom36 / MOM_LONG_LOOKBACK +
    SCORE_SHORT_MOM_WEIGHT * (mom12 / MOM_SHORT_LOOKBACK) -
    SCORE_VOL_PENALTY * vol;

  return { symbol: tracker.symbol, universeIndex: tracker.universeIndex, vol, trendUp, freshHigh, score };
}

/** Rank descending by score; ties broken deterministically by universe order. */
function compareSignalsDesc(a: SymbolSignal, b: SymbolSignal): number {
  if (b.score !== a.score) return b.score - a.score;
  return a.universeIndex - b.universeIndex;
}

// --- State tracking helpers ---

function createContext(): LedgerContext {
  return {
    initialized: false,
    universe: [],
    minNotional: 0n,
    maxOrdersPerBar: 0,
    equityPeak: 0n,
    trackers: new Map<string, SymbolHistory>(),
  };
}

function ensureInitialized(ctx: LedgerContext, state: BarsState): void {
  if (ctx.initialized) return;
  ctx.initialized = true;
  ctx.minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  ctx.maxOrdersPerBar = state.hello.caps.max_orders_per_bar;
  ctx.equityPeak = state.equity;

  for (let i = 0; i < state.hello.symbols.length; i++) {
    const sym = state.hello.symbols[i]!.symbol;
    ctx.universe.push(sym);
    ctx.trackers.set(sym, {
      symbol: sym,
      universeIndex: i,
      closes: [],
      ema5: null,
      ema20: null,
      heldPeakClose: null,
      firstSeenBar: null,
    });
  }
}

/**
 * Record closes, EMAs, held-position peak/age, and equity peak on every batch (incl. warm-up).
 * state.close(sym) repeats the last known close on missing bars and returns null before first bar.
 */
function updateHistory(ctx: LedgerContext, state: BarsState, effectiveBar: number): void {
  if (state.equity > ctx.equityPeak) ctx.equityPeak = state.equity;

  for (const sym of ctx.universe) {
    const tracker = ctx.trackers.get(sym)!;
    const rawClose = state.close(sym);

    if (rawClose !== null) {
      const close = Number(rawClose);
      tracker.closes.push(close);
      if (tracker.ema5 === null || tracker.ema20 === null) {
        tracker.ema5 = close;
        tracker.ema20 = close;
      } else {
        tracker.ema5 = EMA_FAST_ALPHA * close + (1 - EMA_FAST_ALPHA) * tracker.ema5;
        tracker.ema20 = EMA_SLOW_ALPHA * close + (1 - EMA_SLOW_ALPHA) * tracker.ema20;
      }
    }

    // Track per-position peak close and holding age; reset cleanly once flat.
    const pos = state.positions.get(sym);
    if (pos !== undefined && pos.qty > 0n) {
      const latestClose = tracker.closes.length > 0 ? tracker.closes[tracker.closes.length - 1]! : null;
      if (tracker.firstSeenBar === null) {
        tracker.firstSeenBar = effectiveBar;
        tracker.heldPeakClose = latestClose;
      } else if (latestClose !== null) {
        tracker.heldPeakClose =
          tracker.heldPeakClose === null ? latestClose : Math.max(tracker.heldPeakClose, latestClose);
      }
    } else {
      tracker.firstSeenBar = null;
      tracker.heldPeakClose = null;
    }
  }
}

// --- Rule handlers ---

/**
 * Rule 1 (k == 0): buy every symbol with a close at 2.5% equity each, capped by weightRoom and
 * a fair share of 95% cash. Ensures early trade-count participation while staying mostly in cash.
 */
function buildProbeOrders(ctx: LedgerContext, state: BarsState): OrderInput[] {
  if (state.equity <= 0n || state.cash <= 0n || ctx.maxOrdersPerBar <= 0) return [];

  const eligible = ctx.universe.filter((sym) => state.close(sym) !== null);
  if (eligible.length === 0) return [];

  const cashBudget = (state.cash * CASH_DEPLOY_BPS) / BPS;
  const fairShare = cashBudget / BigInt(eligible.length);
  const probeTarget = (state.equity * PROBE_WEIGHT_BPS) / BPS;

  const orders: OrderInput[] = [];
  let spent = 0n;

  for (const sym of eligible) {
    if (orders.length >= ctx.maxOrdersPerBar) break;
    const cap = minBigInt(state.weightRoom(sym), minBigInt(fairShare, cashBudget - spent));
    const notional = minBigInt(probeTarget, cap);
    if (notional <= 0n || notional < ctx.minNotional) continue;

    spent += notional;
    orders.push({
      side: 'buy',
      symbol: sym,
      notional_quote_units: notional,
      max_slippage_bps: ENTRY_MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

/**
 * Rule 2 (every bar k >= 1): sell whole position on hard cost stop, trailing volatility stop,
 * or stale trend-break. Returned alone so sell proceeds never mix with buys in one reply.
 */
function buildExitOrders(ctx: LedgerContext, state: BarsState, effectiveBar: number): OrderInput[] {
  if (ctx.maxOrdersPerBar <= 0) return [];

  const sells: OrderInput[] = [];

  for (const sym of ctx.universe) {
    if (sells.length >= ctx.maxOrdersPerBar) break;
    const pos = state.positions.get(sym);
    if (pos === undefined || pos.qty <= 0n) continue;

    const rawClose = state.close(sym);
    if (rawClose === null) continue;

    const tracker = ctx.trackers.get(sym)!;
    const close = Number(rawClose);
    const value = state.value(sym, pos.qty, rawClose);
    const vol = computeVolatility(tracker.closes);

    const hitCostStop = value * BPS < pos.cost * HARD_STOP_COST_BPS;
    const trailDist = Math.max(TRAIL_STOP_FLOOR, TRAIL_STOP_VOL_MULT * vol);
    const hitTrailStop =
      tracker.heldPeakClose !== null && close < tracker.heldPeakClose * (1 - trailDist);

    const heldBars = tracker.firstSeenBar === null ? 0 : effectiveBar - tracker.firstSeenBar;
    let hitStaleTrend = false;
    if (
      heldBars >= STALE_EXIT_MIN_HELD_BARS &&
      tracker.ema5 !== null &&
      tracker.ema20 !== null &&
      tracker.ema5 < tracker.ema20 * STALE_EXIT_EMA_FACTOR
    ) {
      const sig = computeSignal(tracker);
      if (sig !== null && sig.score < 0) hitStaleTrend = true;
    }

    if (hitCostStop || hitTrailStop || hitStaleTrend) {
      sells.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: EXIT_MAX_SLIPPAGE_BPS });
    }
  }
  return sells;
}

/**
 * Rule 3 (k == 12 and every k % 12 == 0, k > 0): concentrate into top-2 trend leaders unless
 * equity is in >4% drawdown from peak. Scales aggregate buys to fit within 95% cash.
 */
function buildAddOrders(ctx: LedgerContext, state: BarsState): OrderInput[] {
  if (state.equity <= 0n || state.cash <= 0n || ctx.maxOrdersPerBar <= 0) return [];
  if (state.equity * BPS < ctx.equityPeak * EQUITY_PRESERVE_BPS) return [];

  const candidates: SymbolSignal[] = [];
  for (const sym of ctx.universe) {
    const sig = computeSignal(ctx.trackers.get(sym)!);
    if (sig !== null && sig.trendUp && sig.freshHigh && sig.score > MIN_CANDIDATE_SCORE) {
      candidates.push(sig);
    }
  }
  if (candidates.length === 0) return [];

  candidates.sort(compareSignalsDesc);
  const leaders = candidates.slice(0, LEADER_WEIGHTS_BPS.length);
  const minShortfall = (state.equity * ADD_SHORTFALL_BPS) / BPS;
  const planned: PlannedBuy[] = [];

  for (let rank = 0; rank < leaders.length; rank++) {
    const leader = leaders[rank]!;
    let targetBps = LEADER_WEIGHTS_BPS[rank]!;
    if (leader.vol > HIGH_VOL_THRESHOLD) targetBps = targetBps / 2n;

    const targetValue = (state.equity * targetBps) / BPS;
    const currentValue = state.value(leader.symbol, state.positions.get(leader.symbol)?.qty ?? 0n);
    const shortfall = targetValue - currentValue;
    if (shortfall <= minShortfall) continue;

    const desired = minBigInt(shortfall, state.weightRoom(leader.symbol));
    if (desired > 0n) planned.push({ symbol: leader.symbol, desired });
  }
  if (planned.length === 0) return [];

  const cashBudget = (state.cash * CASH_DEPLOY_BPS) / BPS;
  let totalDesired = 0n;
  for (const p of planned) totalDesired += p.desired;
  if (totalDesired <= 0n || cashBudget <= 0n) return [];

  const orders: OrderInput[] = [];
  let spent = 0n;

  for (const p of planned) {
    if (orders.length >= ctx.maxOrdersPerBar) break;
    const rawNotional = totalDesired > cashBudget ? (p.desired * cashBudget) / totalDesired : p.desired;
    const notional = minBigInt(rawNotional, cashBudget - spent);
    if (notional <= 0n || notional < ctx.minNotional) continue;

    spent += notional;
    orders.push({
      side: 'buy',
      symbol: p.symbol,
      notional_quote_units: notional,
      max_slippage_bps: ENTRY_MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

// --- Bot assembly & entrypoint ---

function createQuietLedgerBot(): Bot {
  const ctx = createContext();

  return {
    onHello(state: BarsState): void {
      ensureInitialized(ctx, state);
    },

    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      ensureInitialized(ctx, state);

      const k = batch.seq - state.warmupBars;
      updateHistory(ctx, state, k);

      if (state.warmingUp) return [];
      if (k === 0) return buildProbeOrders(ctx, state);

      if (k >= 1) {
        const exits = buildExitOrders(ctx, state, k);
        if (exits.length > 0) return exits;
      }

      if (k > 0 && k % ADD_CADENCE_BARS === 0) {
        return buildAddOrders(ctx, state);
      }

      return [];
    },
  };
}

await runBars(createQuietLedgerBot());

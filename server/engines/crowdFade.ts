import type { CrowdFadeStats, CrowdFadeTrade } from '../../src/types/crowdFade.ts';
import type { PriceBar } from '../providers/binancePositioning.ts';

export const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/**
 * Crowd Fade: when far more accounts than usual are on one side, take the other side.
 * These values were fixed before the final unseen-period test. Changing any of them
 * makes the recorded paper results incomparable with that test.
 */
export const CROWD_FADE_RULE = {
  assets: ['BTC', 'ETH', 'SOL', 'XRP', 'BNB', 'DOGE', 'ADA', 'LINK', 'AVAX', 'SUI'],
  lookbackHours: 720,
  minCoverage: 0.8,
  zThreshold: 1.5,
  stopDailyVolMultiple: 1.5,
  minRiskFraction: 0.005,
  maxRiskFraction: 0.1,
  rewardRisk: 3,
  maxHoldHours: 240,
  roundTripCostFraction: 0.0014,
  reviewAfterTrades: 100,
} as const;

function meanAndStd(values: number[]): { mean: number; std: number } | null {
  if (values.length < CROWD_FADE_RULE.lookbackHours * CROWD_FADE_RULE.minCoverage) return null;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
  return { mean, std: Math.sqrt(variance) };
}

/** How unusual the reading at `hourMs` is against its own trailing 30 days. */
export function crowdZScore(ratioByHour: ReadonlyMap<number, number>, hourMs: number): number | null {
  const current = ratioByHour.get(hourMs);
  if (current === undefined) return null;
  const window: number[] = [];
  for (let i = 0; i < CROWD_FADE_RULE.lookbackHours; i += 1) {
    const ratio = ratioByHour.get(hourMs - i * HOUR_MS);
    if (ratio !== undefined) window.push(Math.log(ratio));
  }
  const stats = meanAndStd(window);
  if (!stats || stats.std < 1e-9) return null;
  return (Math.log(current) - stats.mean) / stats.std;
}

/** Fires only on the hour the crowd becomes extreme, not on every hour it stays extreme. */
export function detectCrowdExtreme(
  ratioByHour: ReadonlyMap<number, number>,
  hourMs: number
): { direction: 'LONG' | 'SHORT'; zScore: number } | null {
  const now = crowdZScore(ratioByHour, hourMs);
  const before = crowdZScore(ratioByHour, hourMs - HOUR_MS);
  if (now === null || before === null) return null;
  if (Math.abs(now) <= CROWD_FADE_RULE.zThreshold || Math.abs(before) > CROWD_FADE_RULE.zThreshold) return null;
  return { direction: now > 0 ? 'SHORT' : 'LONG', zScore: now };
}

/** Stop distance as a fraction of price, from the last 30 days of closed hourly bars. */
export function stopFraction(closedHourlyBars: PriceBar[]): number | null {
  const bars = closedHourlyBars.slice(-(CROWD_FADE_RULE.lookbackHours + 1));
  const returns: number[] = [];
  for (let i = 1; i < bars.length; i += 1) returns.push(Math.log(bars[i].close / bars[i - 1].close));
  const stats = meanAndStd(returns);
  if (!stats) return null;
  const raw = CROWD_FADE_RULE.stopDailyVolMultiple * stats.std * Math.sqrt(24);
  return Math.min(Math.max(raw, CROWD_FADE_RULE.minRiskFraction), CROWD_FADE_RULE.maxRiskFraction);
}

export function openCrowdFadeTrade(input: {
  asset: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  signalHourMs: number;
  longShortRatio: number;
  zScore: number;
  entryPrice: number;
  riskFraction: number;
  nowMs: number;
}): CrowdFadeTrade {
  const { entryPrice, riskFraction, nowMs, ...signal } = input;
  const side = input.direction === 'LONG' ? 1 : -1;
  const risk = entryPrice * riskFraction;
  return {
    ...signal,
    id: `CF-${input.asset}-${new Date(input.signalHourMs).toISOString().slice(0, 13).replace(/\D/g, '')}`,
    openedAtMs: nowMs,
    expiresAtMs: nowMs + CROWD_FADE_RULE.maxHoldHours * HOUR_MS,
    entryPrice,
    stopPrice: entryPrice - side * risk,
    targetPrice: entryPrice + side * risk * CROWD_FADE_RULE.rewardRisk,
    riskFraction,
    checkedUntilMs: Math.ceil(nowMs / MINUTE_MS) * MINUTE_MS,
    lastPrice: entryPrice,
    status: 'OPEN',
    exitReason: null,
    exitPrice: null,
    closedAtMs: null,
    grossR: null,
    costR: CROWD_FADE_RULE.roundTripCostFraction / riskFraction,
    fundingR: null,
    netR: null,
    openAlert: { state: 'PENDING', attempts: 0, error: null },
    closeAlert: null,
  };
}

export function rMultiple(trade: CrowdFadeTrade, price: number): number {
  const side = trade.direction === 'LONG' ? 1 : -1;
  return (side * (price - trade.entryPrice)) / (trade.entryPrice * trade.riskFraction);
}

/**
 * Walks closed bars forward. If one bar touches both levels the stop is assumed first,
 * and a bar opening beyond the stop fills at that worse open.
 */
export function advanceCrowdFadeTrade(
  trade: CrowdFadeTrade,
  closedBars: PriceBar[],
  barMs = MINUTE_MS
): CrowdFadeTrade {
  if (trade.status !== 'OPEN') return trade;
  const long = trade.direction === 'LONG';
  let next = trade;
  for (const bar of closedBars) {
    if (bar.openTime < next.checkedUntilMs) continue;
    let exit: { reason: 'STOP' | 'TARGET' | 'TIME'; price: number; atMs: number } | null = null;
    if (bar.openTime >= trade.expiresAtMs) {
      exit = { reason: 'TIME', price: bar.open, atMs: bar.openTime };
    } else if (long ? bar.low <= trade.stopPrice : bar.high >= trade.stopPrice) {
      const price = long ? Math.min(trade.stopPrice, bar.open) : Math.max(trade.stopPrice, bar.open);
      exit = { reason: 'STOP', price, atMs: bar.openTime };
    } else if (long ? bar.high >= trade.targetPrice : bar.low <= trade.targetPrice) {
      exit = { reason: 'TARGET', price: trade.targetPrice, atMs: bar.openTime };
    }
    next = { ...next, checkedUntilMs: bar.openTime + barMs, lastPrice: exit?.price ?? bar.close };
    if (exit) {
      const grossR = rMultiple(trade, exit.price);
      return {
        ...next,
        status: 'CLOSED',
        exitReason: exit.reason,
        exitPrice: exit.price,
        closedAtMs: exit.atMs,
        grossR,
        netR: grossR - trade.costR,
        closeAlert: { state: 'PENDING', attempts: 0, error: null },
      };
    }
  }
  return next;
}

/** Longs pay positive funding, shorts receive it. */
export function applyFunding(trade: CrowdFadeTrade, rates: number[]): CrowdFadeTrade {
  if (trade.grossR === null) return trade;
  const side = trade.direction === 'LONG' ? 1 : -1;
  const fundingR = (-side * rates.reduce((s, r) => s + r, 0)) / trade.riskFraction;
  return { ...trade, fundingR, netR: trade.grossR - trade.costR + fundingR };
}

/** One position per coin; a new signal must come from an hour that began after the last exit's hour. */
export function canOpenForAsset(trades: CrowdFadeTrade[], asset: string, signalHourMs: number): boolean {
  return trades.every((t) => {
    if (t.asset !== asset) return true;
    if (t.status === 'OPEN' || t.closedAtMs === null || t.signalHourMs >= signalHourMs) return false;
    return signalHourMs > (Math.floor(t.closedAtMs / HOUR_MS) + 1) * HOUR_MS;
  });
}

export function summarizeCrowdFade(trades: CrowdFadeTrade[]): CrowdFadeStats {
  const closed = trades
    .filter((t) => t.status === 'CLOSED' && t.netR !== null)
    .sort((a, b) => (a.closedAtMs ?? 0) - (b.closedAtMs ?? 0));
  let total = 0;
  let peak = 0;
  let maxDrawdownR = 0;
  let run = 0;
  let longestLosingRun = 0;
  for (const t of closed) {
    const r = t.netR ?? 0;
    total += r;
    peak = Math.max(peak, total);
    maxDrawdownR = Math.max(maxDrawdownR, peak - total);
    run = r < 0 ? run + 1 : 0;
    longestLosingRun = Math.max(longestLosingRun, run);
  }
  const n = closed.length;
  const share = (count: number) => (n > 0 ? (100 * count) / n : null);
  return {
    closed: n,
    open: trades.filter((t) => t.status === 'OPEN').length,
    winRatePct: share(closed.filter((t) => (t.netR ?? 0) > 0).length),
    fullTargetPct: share(closed.filter((t) => t.exitReason === 'TARGET').length),
    averageNetR: n > 0 ? total / n : null,
    totalNetR: total,
    maxDrawdownR,
    longestLosingRun,
    reviewAfterTrades: CROWD_FADE_RULE.reviewAfterTrades,
  };
}

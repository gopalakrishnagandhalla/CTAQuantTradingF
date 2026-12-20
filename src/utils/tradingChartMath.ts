import {
  TIMEFRAME_MS,
  type ExchangeId,
  type OhlcvCandle,
  type PublishedResearchSignal,
  type StreamTickerTick,
  type Timeframe,
} from '../types/market.ts';

export const MAX_CHART_CANDLES = 1500;

export function computeEmaSeries(values: number[], period: number): Array<number | null> {
  const result: Array<number | null> = new Array(values.length).fill(null);
  if (values.length < period || period <= 0) return result;

  let sum = 0;
  for (let i = 0; i < period; i += 1) {
    sum += values[i];
  }
  let ema = sum / period;
  result[period - 1] = ema;

  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i += 1) {
    ema = values[i] * k + ema * (1 - k);
    result[i] = ema;
  }
  return result;
}

export function computeSmaSeries(values: number[], period: number): Array<number | null> {
  const result: Array<number | null> = new Array(values.length).fill(null);
  if (values.length < period || period <= 0) return result;
  let running = 0;
  for (let i = 0; i < values.length; i += 1) {
    running += values[i];
    if (i >= period) {
      running -= values[i - period];
    }
    if (i >= period - 1) {
      result[i] = running / period;
    }
  }
  return result;
}

export function computeRsiSeries(closes: number[], period = 14): Array<number | null> {
  const result: Array<number | null> = new Array(closes.length).fill(null);
  if (closes.length <= period) return result;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i += 1) {
    const delta = closes[i] - closes[i - 1];
    if (delta >= 0) gainSum += delta;
    else lossSum += Math.abs(delta);
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  result[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < closes.length; i += 1) {
    const delta = closes[i] - closes[i - 1];
    const gain = delta > 0 ? delta : 0;
    const loss = delta < 0 ? Math.abs(delta) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    result[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }

  return result;
}

export function computeMacdSeries(
  closes: number[],
  fastPeriod = 12,
  slowPeriod = 26,
  signalPeriod = 9
): {
  macd: Array<number | null>;
  signal: Array<number | null>;
  histogram: Array<number | null>;
} {
  const fast = computeEmaSeries(closes, fastPeriod);
  const slow = computeEmaSeries(closes, slowPeriod);
  const macd: Array<number | null> = closes.map((_, i) =>
    fast[i] !== null && slow[i] !== null ? (fast[i] as number) - (slow[i] as number) : null
  );

  const validMacdValues: number[] = [];
  const validIndices: number[] = [];
  macd.forEach((v, idx) => {
    if (v !== null) {
      validMacdValues.push(v);
      validIndices.push(idx);
    }
  });

  const signalRaw = computeEmaSeries(validMacdValues, signalPeriod);
  const signal: Array<number | null> = new Array(closes.length).fill(null);
  const histogram: Array<number | null> = new Array(closes.length).fill(null);

  signalRaw.forEach((sv, j) => {
    const idx = validIndices[j];
    if (sv !== null && macd[idx] !== null) {
      signal[idx] = sv;
      histogram[idx] = (macd[idx] as number) - sv;
    }
  });

  return { macd, signal, histogram };
}

export function computeBollingerBands(
  closes: number[],
  period = 20,
  stdDevMult = 2
): {
  upper: Array<number | null>;
  middle: Array<number | null>;
  lower: Array<number | null>;
} {
  const middle = computeSmaSeries(closes, period);
  const upper: Array<number | null> = new Array(closes.length).fill(null);
  const lower: Array<number | null> = new Array(closes.length).fill(null);

  for (let i = period - 1; i < closes.length; i += 1) {
    const mean = middle[i];
    if (mean === null) continue;
    let variance = 0;
    for (let j = i - period + 1; j <= i; j += 1) {
      const diff = closes[j] - mean;
      variance += diff * diff;
    }
    const sd = Math.sqrt(variance / period);
    upper[i] = mean + stdDevMult * sd;
    lower[i] = mean - stdDevMult * sd;
  }

  return { upper, middle, lower };
}

/**
 * Session-anchored UTC-day VWAP across candles using typical price * volume.
 */
export function computeVwapSeries(candles: OhlcvCandle[]): Array<number | null> {
  const result: Array<number | null> = new Array(candles.length).fill(null);
  let currentDay = -1;
  let cumPv = 0;
  let cumVol = 0;

  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    const day = Math.floor(c.openTime / 86_400_000);
    if (day !== currentDay) {
      currentDay = day;
      cumPv = 0;
      cumVol = 0;
    }
    const typical = (c.high + c.low + c.close) / 3;
    if (Number.isFinite(typical) && Number.isFinite(c.volume) && c.volume > 0) {
      cumPv += typical * c.volume;
      cumVol += c.volume;
    }
    result[i] = cumVol > 0 ? cumPv / cumVol : null;
  }

  return result;
}

/**
 * Merges historical, closed, and forming candles deterministically:
 * - Drops malformed/non-finite/invalid OHLC bars
 * - Deduplicates strictly by openTime (closed bar always wins over forming bar)
 * - Handles out-of-order incoming bars by sorting ascending
 * - Bounds total memory to MAX_CHART_CANDLES keeping newest bars
 */
export function mergeAndNormalizeCandles(
  existing: OhlcvCandle[],
  incoming: OhlcvCandle[],
  maxCandles = MAX_CHART_CANDLES
): OhlcvCandle[] {
  const byTime = new Map<number, OhlcvCandle>();

  const ingest = (c: OhlcvCandle) => {
    if (
      !c ||
      !Number.isFinite(c.openTime) ||
      !Number.isFinite(c.open) ||
      !Number.isFinite(c.high) ||
      !Number.isFinite(c.low) ||
      !Number.isFinite(c.close) ||
      !Number.isFinite(c.volume) ||
      c.open <= 0 ||
      c.high <= 0 ||
      c.low <= 0 ||
      c.close <= 0 ||
      c.volume < 0
    ) {
      return;
    }
    const prev = byTime.get(c.openTime);
    if (!prev) {
      byTime.set(c.openTime, c);
      return;
    }
    // Never overwrite a closed authoritative bar with a forming/partial bar
    if (prev.isClosed && !c.isClosed) return;
    byTime.set(c.openTime, c);
  };

  for (const c of existing) ingest(c);
  for (const c of incoming) ingest(c);

  const sorted = Array.from(byTime.values()).sort((a, b) => a.openTime - b.openTime);
  if (sorted.length > maxCandles) {
    return sorted.slice(sorted.length - maxCandles);
  }
  return sorted;
}

/**
 * Applies a live WebSocket/REST price tick to the candle timeline:
 * - Updates the active forming candle ONLY if tick falls inside that candle's UTC bucket
 * - Appends a NEW forming candle (isClosed: false) ONLY when tick enters the next interval bucket
 * - Never mutates an already-closed historical candle
 */
export function applyLiveTickToCandles(
  candles: OhlcvCandle[],
  tick: StreamTickerTick | null,
  timeframe: Timeframe,
  maxCandles = MAX_CHART_CANDLES
): { candles: OhlcvCandle[]; activeForming: OhlcvCandle | null; rolledNewBar: boolean } {
  if (!tick || tick.lastPrice === null || !Number.isFinite(tick.lastPrice) || tick.lastPrice <= 0) {
    const last = candles.length > 0 ? candles[candles.length - 1] : null;
    return {
      candles,
      activeForming: last && !last.isClosed ? last : null,
      rolledNewBar: false,
    };
  }

  const tfMs = TIMEFRAME_MS[timeframe];
  const tickTime =
    tick.exchangeTimestamp && Number.isFinite(tick.exchangeTimestamp) && tick.exchangeTimestamp > 0
      ? tick.exchangeTimestamp
      : Date.parse(tick.receivedAt);

  if (!Number.isFinite(tickTime)) {
    return { candles, activeForming: null, rolledNewBar: false };
  }

  const bucketStart = Math.floor(tickTime / tfMs) * tfMs;
  const price = tick.lastPrice;

  if (candles.length === 0) {
    const fresh: OhlcvCandle = {
      openTime: bucketStart,
      closeTime: bucketStart + tfMs,
      open: price,
      high: price,
      low: price,
      close: price,
      volume: 0,
      quoteVolume: null,
      isClosed: false,
    };
    return { candles: [fresh], activeForming: fresh, rolledNewBar: true };
  }

  const last = candles[candles.length - 1];
  // Ignore stale/out-of-order ticks older than the latest candle bucket
  if (bucketStart < last.openTime) {
    return { candles, activeForming: !last.isClosed ? last : null, rolledNewBar: false };
  }

  if (bucketStart === last.openTime) {
    // Never overwrite a closed candle
    if (last.isClosed) {
      return { candles, activeForming: null, rolledNewBar: false };
    }
    const updated: OhlcvCandle = {
      ...last,
      high: Math.max(last.high, price),
      low: Math.min(last.low, price),
      close: price,
      isClosed: false,
    };
    const next = candles.slice(0, -1);
    next.push(updated);
    return { candles: next, activeForming: updated, rolledNewBar: false };
  }

  // Tick entered a newer bucket -> append new forming candle (never silently mark old as closed without exchange confirmation; keep as-is)
  const newBar: OhlcvCandle = {
    openTime: bucketStart,
    closeTime: bucketStart + tfMs,
    open: price,
    high: price,
    low: price,
    close: price,
    volume: 0,
    quoteVolume: null,
    isClosed: false,
  };
  const next = [...candles, newBar];
  const bounded = next.length > maxCandles ? next.slice(next.length - maxCandles) : next;
  return { candles: bounded, activeForming: newBar, rolledNewBar: true };
}

export interface SignalChartConsistency {
  matchesExchange: boolean;
  matchesSymbol: boolean;
  matchesTimeframe: boolean;
  warnings: string[];
  unrealizedMovePct: number | null;
}

/**
 * Verifies exact consistency between the displayed chart context and a published signal record.
 * Never mutates or recalculates published signal entry/SL/TP levels.
 */
export function checkSignalChartConsistency(params: {
  signal: PublishedResearchSignal;
  chartExchange: ExchangeId;
  chartSymbol: string;
  chartTimeframe: Timeframe;
  livePrice: number | null;
}): SignalChartConsistency {
  const { signal, chartExchange, chartSymbol, chartTimeframe, livePrice } = params;
  const warnings: string[] = [];

  const matchesExchange = signal.preferredExchange.toLowerCase() === chartExchange.toLowerCase();
  const matchesSymbol =
    signal.preferredSymbol.toUpperCase() === chartSymbol.toUpperCase() ||
    chartSymbol.toUpperCase().startsWith(signal.canonicalAssetId.toUpperCase());
  const matchesTimeframe = signal.timeframe === chartTimeframe;

  if (!matchesExchange) {
    warnings.push(
      `Exchange mismatch: signal published on ${signal.preferredExchange.toUpperCase()} (${signal.preferredSymbol}), chart displays ${chartExchange.toUpperCase()}. Levels remain strictly from ${signal.preferredExchange.toUpperCase()}.`
    );
  }
  if (!matchesTimeframe) {
    warnings.push(
      `Timeframe differs: signal was generated on ${signal.timeframe}, chart displays ${chartTimeframe}.`
    );
  }

  let unrealizedMovePct: number | null = null;
  if (
    livePrice !== null &&
    Number.isFinite(livePrice) &&
    livePrice > 0 &&
    Number.isFinite(signal.referenceEntry) &&
    signal.referenceEntry > 0
  ) {
    const rawPct = ((livePrice - signal.referenceEntry) / signal.referenceEntry) * 100;
    unrealizedMovePct = Number((signal.direction === 'SHORT' ? -rawPct : rawPct).toFixed(2));
  }

  return {
    matchesExchange,
    matchesSymbol,
    matchesTimeframe,
    warnings,
    unrealizedMovePct,
  };
}

export interface ChartIndicatorPreferences {
  chartType: 'candles' | 'line' | 'area';
  showEma20: boolean;
  showEma50: boolean;
  showEma200: boolean;
  showVwap: boolean;
  showBb: boolean;
  showVolume: boolean;
  showRsi: boolean;
  showMacd: boolean;
  showSignals: boolean;
  showSmc: boolean;
}

export const DEFAULT_CHART_PREFERENCES: ChartIndicatorPreferences = {
  chartType: 'candles',
  showEma20: true,
  showEma50: true,
  showEma200: false,
  showVwap: false,
  showBb: false,
  showVolume: true,
  showRsi: true,
  showMacd: false,
  showSignals: true,
  showSmc: true,
};

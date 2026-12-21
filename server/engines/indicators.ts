import type {
  DirectionalBias,
  IndicatorSeriesPoint,
  OhlcvCandle,
  TechnicalAnalysisResult,
} from '../../src/types/market.ts';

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

export function computeAtrSeries(candles: OhlcvCandle[], period = 14): Array<number | null> {
  const result: Array<number | null> = new Array(candles.length).fill(null);
  if (candles.length <= period) return result;

  const tr: number[] = [candles[0].high - candles[0].low];
  for (let i = 1; i < candles.length; i += 1) {
    const prevClose = candles[i - 1].close;
    tr.push(
      Math.max(
        candles[i].high - candles[i].low,
        Math.abs(candles[i].high - prevClose),
        Math.abs(candles[i].low - prevClose)
      )
    );
  }

  let sum = 0;
  for (let i = 1; i <= period; i += 1) {
    sum += tr[i];
  }
  let atr = sum / period;
  result[period] = atr;

  for (let i = period + 1; i < candles.length; i += 1) {
    atr = (atr * (period - 1) + tr[i]) / period;
    result[i] = atr;
  }

  return result;
}

export function computeAdxSeries(
  candles: OhlcvCandle[],
  period = 14
): {
  adx: Array<number | null>;
  plusDi: Array<number | null>;
  minusDi: Array<number | null>;
} {
  const n = candles.length;
  const adx: Array<number | null> = new Array(n).fill(null);
  const plusDi: Array<number | null> = new Array(n).fill(null);
  const minusDi: Array<number | null> = new Array(n).fill(null);
  if (n < period * 2 + 1) return { adx, plusDi, minusDi };

  const tr: number[] = new Array(n).fill(0);
  const plusDm: number[] = new Array(n).fill(0);
  const minusDm: number[] = new Array(n).fill(0);

  for (let i = 1; i < n; i += 1) {
    const upMove = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;
    plusDm[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDm[i] = downMove > upMove && downMove > 0 ? downMove : 0;
    tr[i] = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low - candles[i - 1].close)
    );
  }

  let smoothTr = 0;
  let smoothPlus = 0;
  let smoothMinus = 0;
  for (let i = 1; i <= period; i += 1) {
    smoothTr += tr[i];
    smoothPlus += plusDm[i];
    smoothMinus += minusDm[i];
  }

  const dxValues: Array<number | null> = new Array(n).fill(null);
  for (let i = period; i < n; i += 1) {
    if (i > period) {
      smoothTr = smoothTr - smoothTr / period + tr[i];
      smoothPlus = smoothPlus - smoothPlus / period + plusDm[i];
      smoothMinus = smoothMinus - smoothMinus / period + minusDm[i];
    }

    const pdi = smoothTr > 0 ? (100 * smoothPlus) / smoothTr : 0;
    const mdi = smoothTr > 0 ? (100 * smoothMinus) / smoothTr : 0;
    plusDi[i] = pdi;
    minusDi[i] = mdi;

    const diSum = pdi + mdi;
    dxValues[i] = diSum > 0 ? (100 * Math.abs(pdi - mdi)) / diSum : 0;
  }

  let dxSum = 0;
  for (let i = period; i < period * 2; i += 1) {
    dxSum += dxValues[i] ?? 0;
  }
  let smoothAdx = dxSum / period;
  adx[period * 2 - 1] = smoothAdx;

  for (let i = period * 2; i < n; i += 1) {
    smoothAdx = (smoothAdx * (period - 1) + (dxValues[i] ?? 0)) / period;
    adx[i] = smoothAdx;
  }

  return { adx, plusDi, minusDi };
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

export function computeEmaDirectionalBias(
  latestClose: number,
  ema20: number | null,
  ema50: number | null,
  ema200: number | null,
  ema20SlopePct: number | null,
  options?: { requireEma200?: boolean }
): { bias: DirectionalBias; rationale: string } {
  if (ema20 === null || ema50 === null || !Number.isFinite(ema20) || !Number.isFinite(ema50)) {
    return { bias: 'BLOCKED', rationale: 'Insufficient candles to compute EMA 20 and EMA 50' };
  }

  if (ema20SlopePct === null || !Number.isFinite(ema20SlopePct)) {
    return { bias: 'BLOCKED', rationale: 'EMA 20 slope unavailable; refusing directional bias classification' };
  }

  const requireEma200 = options?.requireEma200 === true;
  const hasEma200 = ema200 !== null && Number.isFinite(ema200);
  if (requireEma200 && !hasEma200) {
    return { bias: 'BLOCKED', rationale: 'EMA 200 unavailable (< 200 valid closed candles); strict trend check blocked' };
  }

  const above200 = hasEma200 ? latestClose > ema200 : null;
  const below200 = hasEma200 ? latestClose < ema200 : null;
  const slopeUp = ema20SlopePct > 0;
  const slopeDown = ema20SlopePct < 0;

  if (latestClose > ema20 && ema20 > ema50 && (above200 === null || above200) && slopeUp) {
    return {
      bias: 'BULLISH',
      rationale: hasEma200
        ? 'Close > EMA 20 > EMA 50, price above EMA 200, positive EMA 20 slope'
        : 'Close > EMA 20 > EMA 50 with positive EMA 20 slope (EMA 200 UNAVAILABLE — < 200 candles)',
    };
  }

  if (latestClose < ema20 && ema20 < ema50 && (below200 === null || below200) && slopeDown) {
    return {
      bias: 'BEARISH',
      rationale: hasEma200
        ? 'Close < EMA 20 < EMA 50, price below EMA 200, negative EMA 20 slope'
        : 'Close < EMA 20 < EMA 50 with negative EMA 20 slope (EMA 200 UNAVAILABLE — < 200 candles)',
    };
  }

  return {
    bias: 'NEUTRAL',
    rationale: 'EMA alignment or slope is mixed across EMA 20 / EMA 50 / EMA 200',
  };
}

export function runTechnicalAnalysis(closedCandles: OhlcvCandle[]): TechnicalAnalysisResult | null {
  if (closedCandles.length < 60) return null;

  const closes = closedCandles.map((c) => c.close);
  const volumes = closedCandles.map((c) => c.volume);
  const lastIdx = closedCandles.length - 1;

  const ema20Arr = computeEmaSeries(closes, 20);
  const ema50Arr = computeEmaSeries(closes, 50);
  const ema200Arr = computeEmaSeries(closes, 200);
  const rsiArr = computeRsiSeries(closes, 14);
  const macdObj = computeMacdSeries(closes, 12, 26, 9);
  const atrArr = computeAtrSeries(closedCandles, 14);
  const adxObj = computeAdxSeries(closedCandles, 14);
  const bbObj = computeBollingerBands(closes, 20, 2);
  const volSmaArr = computeSmaSeries(volumes, 20);

  const ema20 = ema20Arr[lastIdx];
  const ema50 = ema50Arr[lastIdx];
  const ema200 = ema200Arr[lastIdx];
  const prevEma20 = lastIdx >= 3 ? ema20Arr[lastIdx - 3] : null;
  const prevEma50 = lastIdx >= 3 ? ema50Arr[lastIdx - 3] : null;

  const ema20SlopePct =
    ema20 !== null && prevEma20 !== null && prevEma20 !== 0 ? ((ema20 - prevEma20) / prevEma20) * 100 : null;
  const ema50SlopePct =
    ema50 !== null && prevEma50 !== null && prevEma50 !== 0 ? ((ema50 - prevEma50) / prevEma50) * 100 : null;

  const latestClose = closes[lastIdx];
  const biasObj = computeEmaDirectionalBias(latestClose, ema20, ema50, ema200, ema20SlopePct);

  const atr14 = atrArr[lastIdx];
  const atrRelativePct = atr14 !== null && latestClose > 0 ? (atr14 / latestClose) * 100 : null;
  const bbUpper = bbObj.upper[lastIdx];
  const bbMiddle = bbObj.middle[lastIdx];
  const bbLower = bbObj.lower[lastIdx];
  const bbWidthPct =
    bbUpper !== null && bbLower !== null && bbMiddle !== null && bbMiddle > 0
      ? ((bbUpper - bbLower) / bbMiddle) * 100
      : null;

  const lastCandle = closedCandles[lastIdx];
  const lastCandleRange = lastCandle.high - lastCandle.low;
  const lastCandleRangePct = lastCandle.close > 0 ? (lastCandleRange / lastCandle.close) * 100 : 0;

  const sma20Volume = volSmaArr[lastIdx];
  const relativeVolume =
    sma20Volume !== null && sma20Volume > 0 ? lastCandle.volume / sma20Volume : null;

  let volState: 'EXPANSION' | 'CONTRACTION' | 'NORMAL' | 'UNAVAILABLE' = 'UNAVAILABLE';
  if (relativeVolume !== null) {
    if (relativeVolume >= 1.25) volState = 'EXPANSION';
    else if (relativeVolume <= 0.75) volState = 'CONTRACTION';
    else volState = 'NORMAL';
  }

  const series: IndicatorSeriesPoint[] = closedCandles.map((c, i) => ({
    openTime: c.openTime,
    ema20: ema20Arr[i],
    ema50: ema50Arr[i],
    ema200: ema200Arr[i],
    bbUpper: bbObj.upper[i],
    bbMiddle: bbObj.middle[i],
    bbLower: bbObj.lower[i],
    rsi14: rsiArr[i],
    macd: macdObj.macd[i],
    macdSignal: macdObj.signal[i],
    macdHistogram: macdObj.histogram[i],
    atr14: atrArr[i],
  }));

  return {
    evaluatedAt: new Date().toISOString(),
    closedCandleCount: closedCandles.length,
    latestClose,
    trend: {
      ema20,
      ema50,
      ema200,
      ema20SlopePct,
      ema50SlopePct,
      directionalBias: biasObj.bias,
      rationale: biasObj.rationale,
    },
    momentum: {
      rsi14: rsiArr[lastIdx],
      macd: macdObj.macd[lastIdx],
      macdSignal: macdObj.signal[lastIdx],
      macdHistogram: macdObj.histogram[lastIdx],
      adx14: adxObj.adx[lastIdx],
      plusDi14: adxObj.plusDi[lastIdx],
      minusDi14: adxObj.minusDi[lastIdx],
    },
    volatility: {
      atr14,
      atrRelativePct,
      bbUpper,
      bbMiddle,
      bbLower,
      bbWidthPct,
      lastCandleRange,
      lastCandleRangePct,
    },
    volume: {
      lastVolume: lastCandle.volume,
      sma20Volume,
      relativeVolume,
      state: volState,
    },
    series,
  };
}

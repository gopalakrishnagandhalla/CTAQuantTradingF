import type {
  CandidateDirection,
  CheckStatus,
  DirectionalBias,
  MarketRegimeAssessment,
  MarketRegimeEvidence,
  MarketRegimeType,
  MarketStructureResult,
  OhlcvCandle,
  TechnicalAnalysisResult,
  Timeframe,
} from '../../src/types/market.ts';
import { TIMEFRAME_MS } from '../../src/types/market.ts';
import {
  computeAdxSeries,
  computeAtrSeries,
  computeBollingerBands,
  computeEmaDirectionalBias,
  computeEmaSeries,
  runTechnicalAnalysis,
} from './indicators.ts';
import { analyzeMarketStructure } from './structure.ts';

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function computePercentileRank(values: number[], target: number | null): number | null {
  if (target === null || !Number.isFinite(target) || values.length === 0) return null;
  let lessOrEqual = 0;
  for (const v of values) {
    if (v <= target) lessOrEqual += 1;
  }
  return Number(((lessOrEqual / values.length) * 100).toFixed(1));
}

function computeEfficiencyRatio(closes: number[], windowBars = 20): number | null {
  if (closes.length < windowBars + 1) return null;
  const startIdx = closes.length - 1 - windowBars;
  const endIdx = closes.length - 1;
  const netMove = Math.abs(closes[endIdx] - closes[startIdx]);
  let pathLength = 0;
  for (let i = startIdx + 1; i <= endIdx; i += 1) {
    pathLength += Math.abs(closes[i] - closes[i - 1]);
  }
  if (pathLength <= 1e-12) return 0;
  return Number((netMove / pathLength).toFixed(4));
}

export interface EvaluateMarketRegimeInput {
  closedCandles: OhlcvCandle[];
  technical?: TechnicalAnalysisResult | null;
  structure?: MarketStructureResult | null;
  timeframe?: Timeframe;
  nowMs?: number;
  enforceFreshness?: boolean;
}

export function evaluateMarketRegime(input: EvaluateMarketRegimeInput): MarketRegimeAssessment {
  const evaluatedAt = new Date(input.nowMs ?? Date.now()).toISOString();
  const nowMs = input.nowMs ?? Date.now();
  const closedCandles = input.closedCandles.filter((c) => c.isClosed);

  const latestCloseTime =
    closedCandles.length > 0 ? closedCandles[closedCandles.length - 1].closeTime : null;
  const rawAgeMs = latestCloseTime !== null ? nowMs - latestCloseTime : null;
  const tfMs = input.timeframe ? TIMEFRAME_MS[input.timeframe] : null;

  let freshnessStatus: CheckStatus = 'PASS';
  if (closedCandles.length < 60 || latestCloseTime === null) {
    freshnessStatus = 'BLOCKED';
  } else if (rawAgeMs !== null && rawAgeMs < -60_000) {
    freshnessStatus = 'BLOCKED';
  } else if (input.enforceFreshness && tfMs !== null && rawAgeMs !== null && rawAgeMs > tfMs * 3) {
    freshnessStatus = 'FAIL';
  }

  const ageMs = rawAgeMs !== null ? Math.max(0, rawAgeMs) : null;

  if (closedCandles.length < 60 || freshnessStatus === 'BLOCKED' || freshnessStatus === 'FAIL') {
    const emptyEvidence: MarketRegimeEvidence = {
      adx14: null,
      plusDi14: null,
      minusDi14: null,
      atrRelativePct: null,
      atrPercentile: null,
      bbWidthPct: null,
      bbWidthPercentile: null,
      emaAlignment: 'UNAVAILABLE',
      ema20SlopePct: null,
      ema50SlopePct: null,
      efficiencyRatio: null,
      structureBias: input.structure?.structureBias ?? 'BLOCKED',
      recentSwingCount: input.structure?.swingPoints.length ?? 0,
    };

    const reason =
      closedCandles.length < 60
        ? `Insufficient closed candles (${closedCandles.length}/60) for deterministic market regime classification.`
        : `Closed candle data failed freshness check (age=${ageMs ?? 'unknown'}ms); refusing directional regime classification.`;

    return {
      regime: 'TRANSITION_UNCERTAIN',
      confidenceScore: 0,
      directionalSuitable: false,
      allowedDirections: [],
      blocksDirectionalSignals: true,
      supportingEvidence: emptyEvidence,
      dataFreshness: {
        status: freshnessStatus,
        latestCandleCloseTime: latestCloseTime,
        ageMs,
        closedCandleCount: closedCandles.length,
      },
      reason,
      evaluatedAt,
    };
  }

  const technical = input.technical ?? runTechnicalAnalysis(closedCandles);
  const structure = input.structure ?? analyzeMarketStructure(closedCandles);

  const closes = closedCandles.map((c) => c.close);
  const lastIdx = closes.length - 1;
  const latestClose = closes[lastIdx];

  const ema20Arr = computeEmaSeries(closes, 20);
  const ema50Arr = computeEmaSeries(closes, 50);
  const ema200Arr = computeEmaSeries(closes, 200);
  const atrArr = computeAtrSeries(closedCandles, 14);
  const adxObj = computeAdxSeries(closedCandles, 14);
  const bbObj = computeBollingerBands(closes, 20, 2);

  const ema20 = technical?.trend.ema20 ?? ema20Arr[lastIdx];
  const ema50 = technical?.trend.ema50 ?? ema50Arr[lastIdx];
  const ema200 = technical?.trend.ema200 ?? ema200Arr[lastIdx];
  const prevEma20 = lastIdx >= 3 ? ema20Arr[lastIdx - 3] : null;
  const prevEma50 = lastIdx >= 3 ? ema50Arr[lastIdx - 3] : null;

  const ema20SlopePct =
    technical?.trend.ema20SlopePct ??
    (ema20 !== null && prevEma20 !== null && prevEma20 !== 0
      ? ((ema20 - prevEma20) / prevEma20) * 100
      : null);
  const ema50SlopePct =
    technical?.trend.ema50SlopePct ??
    (ema50 !== null && prevEma50 !== null && prevEma50 !== 0
      ? ((ema50 - prevEma50) / prevEma50) * 100
      : null);

  const adx14 = technical?.momentum.adx14 ?? adxObj.adx[lastIdx];
  const plusDi14 = technical?.momentum.plusDi14 ?? adxObj.plusDi[lastIdx];
  const minusDi14 = technical?.momentum.minusDi14 ?? adxObj.minusDi[lastIdx];
  const atr14 = technical?.volatility.atr14 ?? atrArr[lastIdx];
  const atrRelativePct =
    technical?.volatility.atrRelativePct ??
    (atr14 !== null && latestClose > 0 ? (atr14 / latestClose) * 100 : null);

  const bbUpper = technical?.volatility.bbUpper ?? bbObj.upper[lastIdx];
  const bbMiddle = technical?.volatility.bbMiddle ?? bbObj.middle[lastIdx];
  const bbLower = technical?.volatility.bbLower ?? bbObj.lower[lastIdx];
  const bbWidthPct =
    technical?.volatility.bbWidthPct ??
    (bbUpper !== null && bbLower !== null && bbMiddle !== null && bbMiddle > 0
      ? ((bbUpper - bbLower) / bbMiddle) * 100
      : null);

  // Rolling distribution windows (up to last 100 closed bars) for ATR% and BB width% percentiles
  const lookbackStart = Math.max(0, closedCandles.length - 100);
  const atrPctSeries: number[] = [];
  const bbWidthSeries: number[] = [];
  for (let i = lookbackStart; i < closedCandles.length; i += 1) {
    const a = atrArr[i];
    const c = closes[i];
    if (a !== null && c > 0) atrPctSeries.push((a / c) * 100);

    const bu = bbObj.upper[i];
    const bm = bbObj.middle[i];
    const bl = bbObj.lower[i];
    if (bu !== null && bl !== null && bm !== null && bm > 0) {
      bbWidthSeries.push(((bu - bl) / bm) * 100);
    }
  }

  const atrPercentile = computePercentileRank(atrPctSeries, atrRelativePct);
  const bbWidthPercentile = computePercentileRank(bbWidthSeries, bbWidthPct);
  const efficiencyRatio = computeEfficiencyRatio(closes, Math.min(20, Math.max(8, closedCandles.length - 1)));

  const emaBiasCheck = computeEmaDirectionalBias(latestClose, ema20, ema50, ema200, ema20SlopePct);
  const emaAlignment: MarketRegimeEvidence['emaAlignment'] =
    emaBiasCheck.bias === 'BULLISH'
      ? 'BULLISH'
      : emaBiasCheck.bias === 'BEARISH'
        ? 'BEARISH'
        : emaBiasCheck.bias === 'BLOCKED'
          ? 'UNAVAILABLE'
          : 'MIXED';

  const structureBias: DirectionalBias = structure.structureBias;
  const lastCandle = closedCandles[lastIdx];
  const lastRange = lastCandle.high - lastCandle.low;
  const shockCandleRatio = atr14 !== null && atr14 > 0 ? lastRange / atr14 : 0;

  const evidence: MarketRegimeEvidence = {
    adx14,
    plusDi14,
    minusDi14,
    atrRelativePct,
    atrPercentile,
    bbWidthPct,
    bbWidthPercentile,
    emaAlignment,
    ema20SlopePct,
    ema50SlopePct,
    efficiencyRatio,
    structureBias,
    recentSwingCount: structure.swingPoints.length,
  };

  // Classification priority:
  // 1. Extreme High Volatility shock / unstable expansion
  const extremeVolatilityShock =
    (atrRelativePct !== null && atrRelativePct >= 4.0 && (efficiencyRatio ?? 0) < 0.45) ||
    (shockCandleRatio >= 3.2 && (efficiencyRatio ?? 0) < 0.5) ||
    ((atrPercentile ?? 0) >= 92 &&
      (bbWidthPercentile ?? 0) >= 90 &&
      (efficiencyRatio ?? 0) < 0.36 &&
      (adx14 ?? 0) < 25);

  if (extremeVolatilityShock) {
    const conf = clampScore(
      62 +
        Math.min(20, ((atrPercentile ?? 85) - 70) * 0.6) +
        Math.min(18, shockCandleRatio * 4)
    );
    return {
      regime: 'HIGH_VOLATILITY',
      confidenceScore: conf,
      directionalSuitable: false,
      allowedDirections: [],
      blocksDirectionalSignals: true,
      supportingEvidence: evidence,
      dataFreshness: {
        status: freshnessStatus,
        latestCandleCloseTime: latestCloseTime,
        ageMs,
        closedCandleCount: closedCandles.length,
      },
      reason: `High-volatility instability detected (ATR%=${atrRelativePct?.toFixed(2) ?? 'n/a'}, ATR pct=${atrPercentile ?? 'n/a'}, shock ratio=${shockCandleRatio.toFixed(2)}x ATR, efficiency=${efficiencyRatio ?? 'n/a'}); blocking directional trend entries.`,
      evaluatedAt,
    };
  }

  // 2. Compressed Low Volatility squeeze
  const compressedVolatility =
    (bbWidthPercentile !== null &&
      bbWidthPercentile <= 15 &&
      atrPercentile !== null &&
      atrPercentile <= 22 &&
      (adx14 === null || adx14 < 20)) ||
    (bbWidthPct !== null &&
      bbWidthPct < 1.15 &&
      (adx14 === null || adx14 < 18) &&
      (efficiencyRatio === null || efficiencyRatio < 0.3));

  if (compressedVolatility) {
    const conf = clampScore(
      60 +
        Math.max(0, 20 - (bbWidthPercentile ?? 15)) +
        Math.max(0, 20 - (adx14 ?? 18))
    );
    return {
      regime: 'LOW_VOLATILITY',
      confidenceScore: conf,
      directionalSuitable: false,
      allowedDirections: [],
      blocksDirectionalSignals: true,
      supportingEvidence: evidence,
      dataFreshness: {
        status: freshnessStatus,
        latestCandleCloseTime: latestCloseTime,
        ageMs,
        closedCandleCount: closedCandles.length,
      },
      reason: `Low-volatility compression detected (BB width=${bbWidthPct?.toFixed(2) ?? 'n/a'}%, pct=${bbWidthPercentile ?? 'n/a'}, ADX=${adx14?.toFixed(1) ?? 'n/a'}); awaiting verified breakout expansion before directional signals.`,
      evaluatedAt,
    };
  }

  // 3. Strong Bullish Trend
  const adxBullTrend =
    adx14 !== null &&
    plusDi14 !== null &&
    minusDi14 !== null &&
    adx14 >= 21 &&
    plusDi14 > minusDi14;
  const strongBullStructure = structureBias === 'BULLISH' || ((efficiencyRatio ?? 0) >= 0.35 && structureBias !== 'BEARISH');
  if (
    emaAlignment === 'BULLISH' &&
    adxBullTrend &&
    (ema20SlopePct === null || ema20SlopePct > 0) &&
    strongBullStructure
  ) {
    const conf = clampScore(
      55 +
        Math.min(20, ((adx14 ?? 21) - 18) * 0.9) +
        (structureBias === 'BULLISH' ? 15 : 5) +
        Math.min(10, (efficiencyRatio ?? 0) * 20)
    );
    return {
      regime: 'STRONG_BULLISH_TREND',
      confidenceScore: conf,
      directionalSuitable: true,
      allowedDirections: ['LONG'],
      blocksDirectionalSignals: false,
      supportingEvidence: evidence,
      dataFreshness: {
        status: freshnessStatus,
        latestCandleCloseTime: latestCloseTime,
        ageMs,
        closedCandleCount: closedCandles.length,
      },
      reason: `Strong bullish trend confirmed: EMA20>EMA50 alignment with ADX=${adx14?.toFixed(1)} (+DI=${plusDi14?.toFixed(1)} > -DI=${minusDi14?.toFixed(1)}), structure=${structureBias}, efficiency=${efficiencyRatio?.toFixed(2) ?? 'n/a'}.`,
      evaluatedAt,
    };
  }

  // 4. Strong Bearish Trend
  const adxBearTrend =
    adx14 !== null &&
    plusDi14 !== null &&
    minusDi14 !== null &&
    adx14 >= 21 &&
    minusDi14 > plusDi14;
  const strongBearStructure = structureBias === 'BEARISH' || ((efficiencyRatio ?? 0) >= 0.35 && structureBias !== 'BULLISH');
  if (
    emaAlignment === 'BEARISH' &&
    adxBearTrend &&
    (ema20SlopePct === null || ema20SlopePct < 0) &&
    strongBearStructure
  ) {
    const conf = clampScore(
      55 +
        Math.min(20, ((adx14 ?? 21) - 18) * 0.9) +
        (structureBias === 'BEARISH' ? 15 : 5) +
        Math.min(10, (efficiencyRatio ?? 0) * 20)
    );
    return {
      regime: 'STRONG_BEARISH_TREND',
      confidenceScore: conf,
      directionalSuitable: true,
      allowedDirections: ['SHORT'],
      blocksDirectionalSignals: false,
      supportingEvidence: evidence,
      dataFreshness: {
        status: freshnessStatus,
        latestCandleCloseTime: latestCloseTime,
        ageMs,
        closedCandleCount: closedCandles.length,
      },
      reason: `Strong bearish trend confirmed: EMA20<EMA50 alignment with ADX=${adx14?.toFixed(1)} (-DI=${minusDi14?.toFixed(1)} > +DI=${plusDi14?.toFixed(1)}), structure=${structureBias}, efficiency=${efficiencyRatio?.toFixed(2) ?? 'n/a'}.`,
      evaluatedAt,
    };
  }

  // 5. Sideways / Range Market
  const isSideways =
    (adx14 !== null && adx14 < 20) &&
    (efficiencyRatio === null || efficiencyRatio < 0.32) &&
    (emaAlignment === 'MIXED' || Math.abs(ema20SlopePct ?? 0) < 0.12);

  if (isSideways) {
    const conf = clampScore(
      58 +
        Math.max(0, (20 - (adx14 ?? 18)) * 1.5) +
        Math.max(0, (0.35 - (efficiencyRatio ?? 0.2)) * 45)
    );
    return {
      regime: 'SIDEWAYS_RANGE',
      confidenceScore: conf,
      directionalSuitable: false,
      allowedDirections: [],
      blocksDirectionalSignals: true,
      supportingEvidence: evidence,
      dataFreshness: {
        status: freshnessStatus,
        latestCandleCloseTime: latestCloseTime,
        ageMs,
        closedCandleCount: closedCandles.length,
      },
      reason: `Sideways / range-bound regime detected (ADX=${adx14?.toFixed(1) ?? 'n/a'} < 20, efficiency=${efficiencyRatio?.toFixed(2) ?? 'n/a'}, EMA=${emaAlignment}); directional trend signals blocked.`,
      evaluatedAt,
    };
  }

  // 6. Transition / Uncertain Regime
  const regime: MarketRegimeType = 'TRANSITION_UNCERTAIN';
  return {
    regime,
    confidenceScore: clampScore(45 + Math.min(25, Math.abs((plusDi14 ?? 0) - (minusDi14 ?? 0)))),
    directionalSuitable: false,
    allowedDirections: [],
    blocksDirectionalSignals: true,
    supportingEvidence: evidence,
    dataFreshness: {
      status: freshnessStatus,
      latestCandleCloseTime: latestCloseTime,
      ageMs,
      closedCandleCount: closedCandles.length,
    },
    reason: `Market is in a transition/uncertain regime (EMA=${emaAlignment}, structure=${structureBias}, ADX=${adx14?.toFixed(1) ?? 'n/a'}, efficiency=${efficiencyRatio?.toFixed(2) ?? 'n/a'}); refusing to force directional entries.`,
    evaluatedAt,
  };
}

export function isDirectionAllowedInRegime(
  assessment: MarketRegimeAssessment,
  direction: CandidateDirection
): { allowed: boolean; reason: string } {
  if (direction === 'NONE') {
    return {
      allowed: false,
      reason: `No directional candidate selected under regime ${assessment.regime}.`,
    };
  }
  if (!assessment.directionalSuitable || assessment.blocksDirectionalSignals) {
    return {
      allowed: false,
      reason: `Market regime ${assessment.regime} is unsuitable for directional ${direction} entries: ${assessment.reason}`,
    };
  }
  if (!assessment.allowedDirections.includes(direction)) {
    return {
      allowed: false,
      reason: `Candidate direction ${direction} conflicts with market regime ${assessment.regime} (allowed: ${assessment.allowedDirections.join(', ') || 'NONE'}).`,
    };
  }
  return {
    allowed: true,
    reason: `Candidate direction ${direction} is aligned with ${assessment.regime} (confidence ${assessment.confidenceScore}/100).`,
  };
}

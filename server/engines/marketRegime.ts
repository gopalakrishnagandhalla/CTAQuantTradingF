import type {
  BtcDependencyResult,
  CandidateDirection,
  CheckStatus,
  DirectionalBias,
  EntryPrecisionResult,
  HierarchicalMarketRegimeResult,
  HierarchicalRegimeDecision,
  HierarchicalTimeframeRegimeNode,
  HigherTimeframeAlignment,
  MarketRegimeAssessment,
  MarketRegimeEvidence,
  MarketRegimeType,
  MarketStructureResult,
  OhlcvCandle,
  RegimePolicyMode,
  TechnicalAnalysisResult,
  Timeframe,
  TrendPolicyMode,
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
import {
  evaluateHierarchicalTimeframeContext,
  type HierarchicalRegimeTimeframe,
} from './mtf.ts';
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
  providerError?: string | null;
  forcedQualityStatus?: 'PASS' | 'BLOCKED' | 'FAIL';
  forcedQualityReasons?: string[];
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
  if (input.forcedQualityStatus && input.forcedQualityStatus !== 'PASS') {
    freshnessStatus = input.forcedQualityStatus;
  } else if (input.providerError) {
    freshnessStatus = 'BLOCKED';
  } else if (closedCandles.length < 60 || latestCloseTime === null) {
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
      ema20: null,
      ema50: null,
      ema200: null,
      ema200Relation: 'UNAVAILABLE',
      ema20SlopePct: null,
      ema50SlopePct: null,
      efficiencyRatio: null,
      structureBias: input.structure?.structureBias ?? 'BLOCKED',
      recentSwingCount: input.structure?.swingPoints.length ?? 0,
    };

    const reason =
      input.forcedQualityReasons && input.forcedQualityReasons.length > 0
        ? input.forcedQualityReasons[0]
        : input.providerError
          ? `Provider error (${input.providerError}); refusing directional regime classification.`
          : closedCandles.length < 60
            ? `Insufficient closed candles (${closedCandles.length}/60) for deterministic market regime classification.`
            : `Closed candle data failed freshness check (age=${ageMs ?? 'unknown'}ms); refusing directional regime classification.`;

    return {
      timeframe: input.timeframe,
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

  const ema200Relation: MarketRegimeEvidence['ema200Relation'] =
    ema200 === null
      ? 'UNAVAILABLE'
      : latestClose > ema200 * 1.0005
        ? 'ABOVE_EMA200'
        : latestClose < ema200 * 0.9995
          ? 'BELOW_EMA200'
          : 'AT_EMA200';

  const evidence: MarketRegimeEvidence = {
    adx14,
    plusDi14,
    minusDi14,
    atrRelativePct,
    atrPercentile,
    bbWidthPct,
    bbWidthPercentile,
    emaAlignment,
    ema20,
    ema50,
    ema200,
    ema200Relation,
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
      timeframe: input.timeframe,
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
      timeframe: input.timeframe,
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
      timeframe: input.timeframe,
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
      timeframe: input.timeframe,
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
      timeframe: input.timeframe,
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
    timeframe: input.timeframe,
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

export const DEFAULT_REGIME_POLICY: RegimePolicyMode = 'BALANCED';

export interface EvaluateHierarchicalRegimeInput {
  candles15m?: OhlcvCandle[] | null;
  candles1h?: OhlcvCandle[] | null;
  candles4h?: OhlcvCandle[] | null;
  error15m?: string | null;
  error1h?: string | null;
  error4h?: string | null;
  policyMode?: RegimePolicyMode;
  /** Default: PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H. LEGACY_MANDATORY_4H is opt-in strictly for historical A/B comparison. */
  trendPolicy?: TrendPolicyMode;
  enforceFreshness?: boolean;
  nowMs?: number;
}

function classifyTrendDirection(regime: MarketRegimeType): 'LONG' | 'SHORT' | 'NONE' {
  if (regime === 'STRONG_BULLISH_TREND') return 'LONG';
  if (regime === 'STRONG_BEARISH_TREND') return 'SHORT';
  return 'NONE';
}

function isNonTrendingUnsuitableState(regime: MarketRegimeType): boolean {
  return (
    regime === 'SIDEWAYS_RANGE' ||
    regime === 'HIGH_VOLATILITY' ||
    regime === 'LOW_VOLATILITY'
  );
}

function buildTimeframeAssessment(params: {
  timeframe: HierarchicalRegimeTimeframe;
  candles?: OhlcvCandle[] | null;
  providerError?: string | null;
  nowMs: number;
  enforceFreshness: boolean;
}): {
  assessment: MarketRegimeAssessment;
  blockingReasons: string[];
} {
  const ctx = evaluateHierarchicalTimeframeContext({
    timeframe: params.timeframe,
    candles: params.candles,
    providerError: params.providerError,
    nowMs: params.nowMs,
  });

  const assessment = evaluateMarketRegime({
    closedCandles: ctx.closedCandles,
    technical: ctx.technical,
    structure: ctx.structure,
    timeframe: params.timeframe,
    nowMs: params.nowMs,
    enforceFreshness: params.enforceFreshness,
    providerError: params.providerError,
    forcedQualityStatus: ctx.dataQualityStatus,
    forcedQualityReasons: ctx.blockingReasons,
  });

  const tfReasons: string[] = [];
  if (ctx.dataQualityStatus !== 'PASS' || assessment.dataFreshness.status !== 'PASS') {
    tfReasons.push(
      `${params.timeframe.toUpperCase()} data ${assessment.dataFreshness.status}: ${ctx.blockingReasons[0] ?? assessment.reason}`
    );
  }

  return { assessment, blockingReasons: tfReasons };
}

function resolveHtfAlignment(
  a1h: MarketRegimeAssessment,
  a4h: MarketRegimeAssessment
): HigherTimeframeAlignment {
  if (a1h.dataFreshness.status !== 'PASS' || a4h.dataFreshness.status !== 'PASS') {
    return 'UNAVAILABLE';
  }
  const d1 = classifyTrendDirection(a1h.regime);
  const d4 = classifyTrendDirection(a4h.regime);

  if (d1 === 'LONG' && d4 === 'LONG') return 'ALIGNED_BULLISH';
  if (d1 === 'SHORT' && d4 === 'SHORT') return 'ALIGNED_BEARISH';
  if (d1 !== 'NONE' && d4 !== 'NONE' && d1 !== d4) return 'CONFLICTING_HTF';
  if (d1 !== 'NONE' && a4h.regime === 'TRANSITION_UNCERTAIN') return 'NEUTRAL_4H';
  return 'NON_TRENDING_HTF';
}

export function evaluateHierarchicalMarketRegime(
  input: EvaluateHierarchicalRegimeInput
): HierarchicalMarketRegimeResult {
  const nowMs = input.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const policyMode: RegimePolicyMode = input.policyMode ?? DEFAULT_REGIME_POLICY;
  const trendPolicy: TrendPolicyMode = input.trendPolicy ?? 'PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H';
  const enforceFreshness = input.enforceFreshness ?? true;
  const isLegacy4hMandatory = trendPolicy === 'LEGACY_MANDATORY_4H';

  const eval15m = buildTimeframeAssessment({
    timeframe: '15m',
    candles: input.candles15m,
    providerError: input.error15m,
    nowMs,
    enforceFreshness,
  });
  const eval1h = buildTimeframeAssessment({
    timeframe: '1h',
    candles: input.candles1h,
    providerError: input.error1h,
    nowMs,
    enforceFreshness,
  });
  const eval4h = buildTimeframeAssessment({
    timeframe: '4h',
    candles: input.candles4h,
    providerError: input.error4h,
    nowMs,
    enforceFreshness,
  });

  const a15 = eval15m.assessment;
  const a1h = eval1h.assessment;
  const a4h = eval4h.assessment;
  const htfAlignment = resolveHtfAlignment(a1h, a4h);

  const evidenceSummary: string[] = [
    `1H (PRIMARY): ${a1h.regime} (conf=${a1h.confidenceScore}/100, ADX=${a1h.supportingEvidence.adx14?.toFixed(1) ?? 'n/a'}, EMA=${a1h.supportingEvidence.emaAlignment}, struct=${a1h.supportingEvidence.structureBias}, eff=${a1h.supportingEvidence.efficiencyRatio?.toFixed(2) ?? 'n/a'})`,
    `15M (CONFIRM): ${a15.regime} (conf=${a15.confidenceScore}/100, ADX=${a15.supportingEvidence.adx14?.toFixed(1) ?? 'n/a'}, EMA=${a15.supportingEvidence.emaAlignment}, struct=${a15.supportingEvidence.structureBias}, eff=${a15.supportingEvidence.efficiencyRatio?.toFixed(2) ?? 'n/a'})`,
    `4H (${isLegacy4hMandatory ? 'LEGACY MANDATORY' : 'OPTIONAL CONTEXT'}): ${a4h.dataFreshness.status === 'PASS' ? `${a4h.regime} (conf=${a4h.confidenceScore}/100, ADX=${a4h.supportingEvidence.adx14?.toFixed(1) ?? 'n/a'}, EMA=${a4h.supportingEvidence.emaAlignment}, struct=${a4h.supportingEvidence.structureBias})` : `UNAVAILABLE (${eval4h.blockingReasons[0] ?? 'missing/stale'})`}`,
    `Policy=${policyMode} · TrendPolicy=${trendPolicy} · HTF Context=${htfAlignment}`,
  ];

  const blockingReasons: string[] = [];
  // Only 1H (primary trend) and 15M (confirmation) are mandatory in PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H mode.
  const dataUnavailable =
    eval1h.blockingReasons.length > 0 ||
    eval15m.blockingReasons.length > 0 ||
    (isLegacy4hMandatory && eval4h.blockingReasons.length > 0);

  if (dataUnavailable) {
    blockingReasons.push(
      ...(isLegacy4hMandatory ? eval4h.blockingReasons : []),
      ...eval1h.blockingReasons,
      ...eval15m.blockingReasons
    );
    const makeBlockedNode = (
      timeframe: HierarchicalRegimeTimeframe,
      role: HierarchicalTimeframeRegimeNode['role'],
      item: { assessment: MarketRegimeAssessment; blockingReasons: string[] },
      isOptionalContext = false
    ): HierarchicalTimeframeRegimeNode => ({
      timeframe,
      role,
      isOptionalContext,
      assessment: item.assessment,
      alignedWithDecision: false,
      blockingReasons: isOptionalContext ? [] : [...item.blockingReasons],
    });

    const reason = `Hierarchical regime blocked due to missing or stale required timeframe data: ${blockingReasons[0]}`;
    return {
      primaryStrategyTimeframe: '15m',
      primaryTrendTimeframe: '1h',
      confirmationTimeframe: '15m',
      optionalContextTimeframe: '4h',
      policyMode,
      trendPolicy,
      decision: 'BLOCKED',
      status: 'BLOCKED',
      dataStatus: 'BLOCKED',
      effectiveAllowed: false,
      directionalSuitable: false,
      allowedDirections: [],
      strictConfirmationRequired: false,
      htfAlignment,
      tf15m: makeBlockedNode('15m', 'CONFIRMATION', eval15m),
      tf1h: makeBlockedNode('1h', 'PRIMARY_TREND', eval1h),
      tf4h: makeBlockedNode('4h', isLegacy4hMandatory ? 'MACRO_ANCHOR' : 'OPTIONAL_CONTEXT', eval4h, !isLegacy4hMandatory),
      blockingReasons,
      evidenceSummary,
      reason,
      evaluatedAt,
    };
  }

  // Deterministic hierarchical rules: 1H primary trend + 15M confirmation (+ optional 4H context in default mode)
  const d15 = classifyTrendDirection(a15.regime);
  const d1h = classifyTrendDirection(a1h.regime);
  const d4h = a4h.dataFreshness.status === 'PASS' ? classifyTrendDirection(a4h.regime) : 'NONE';

  const r15Blocks: string[] = [];
  const r1hBlocks: string[] = [];
  const r4hBlocks: string[] = [];

  // Rule A: High Volatility, Sideways Range, and Low Volatility block trend-following strategy on mandatory TFs (1H, 15M).
  // In default mode, 4H non-trending states are informational context only and NEVER block.
  const ruleATimeframes = isLegacy4hMandatory
    ? ([
        ['1H', a1h, r1hBlocks],
        ['15M', a15, r15Blocks],
        ['4H', a4h, r4hBlocks],
      ] as const)
    : ([
        ['1H', a1h, r1hBlocks],
        ['15M', a15, r15Blocks],
      ] as const);

  for (const [label, assess, tfBucket] of ruleATimeframes) {
    if (assess.regime === 'HIGH_VOLATILITY') {
      const msg = `${label} HIGH_VOLATILITY instability detected (ATR%=${assess.supportingEvidence.atrRelativePct?.toFixed(2) ?? 'n/a'}); blocking trend-following entries.`;
      blockingReasons.push(msg);
      tfBucket.push(msg);
    } else if (isNonTrendingUnsuitableState(assess.regime)) {
      const msg = `${label} is in ${assess.regime} (ADX=${assess.supportingEvidence.adx14?.toFixed(1) ?? 'n/a'}, eff=${assess.supportingEvidence.efficiencyRatio?.toFixed(2) ?? 'n/a'}); blocking trend-following strategy.`;
      blockingReasons.push(msg);
      tfBucket.push(msg);
    }
  }

  // Rule B: 1H primary trend must be clearly directional (WAIT / INSUFFICIENT CONFIRMATION if neutral)
  if (d1h === 'NONE' && !isNonTrendingUnsuitableState(a1h.regime)) {
    const msg = `1H primary trend is ${a1h.regime}; awaiting clear 1H directional trend.`;
    blockingReasons.push(msg);
    r1hBlocks.push(msg);
  }

  // Rule C: 15M confirmation must align with 1H primary trend
  if (d15 === 'NONE' && !isNonTrendingUnsuitableState(a15.regime)) {
    const msg = `15M confirmation timeframe is ${a15.regime}; awaiting clear 15M trend confirmation.`;
    blockingReasons.push(msg);
    r15Blocks.push(msg);
  } else if (d1h !== 'NONE' && d15 !== 'NONE' && d1h !== d15) {
    const msg = `1H primary trend (${a1h.regime}) conflicts with 15M confirmation (${a15.regime}) — WAIT / CONFLICT.`;
    blockingReasons.push(msg);
    r1hBlocks.push(msg);
    r15Blocks.push(msg);
  }

  // Rule D: 4H handling — strictly OPTIONAL context in default mode; mandatory ONLY in LEGACY_MANDATORY_4H
  if (isLegacy4hMandatory) {
    if (d4h !== 'NONE') {
      if (d15 !== 'NONE' && d4h !== d15) {
        const msg = `4H opposite directional trend (${a4h.regime}) blocks 15M ${d15} setup (LEGACY_MANDATORY_4H).`;
        blockingReasons.push(msg);
        r4hBlocks.push(msg);
      } else if (d1h !== 'NONE' && d4h !== d1h) {
        const msg = `4H opposite directional trend (${a4h.regime}) conflicts with 1H ${d1h} regime (LEGACY_MANDATORY_4H).`;
        blockingReasons.push(msg);
        r4hBlocks.push(msg);
      }
    } else if (a4h.regime === 'TRANSITION_UNCERTAIN' && policyMode === 'STRICT') {
      const msg = `4H macro timeframe is ${a4h.regime}; STRICT policy blocks entries without full 4H confirmation (LEGACY_MANDATORY_4H).`;
      blockingReasons.push(msg);
      r4hBlocks.push(msg);
    }
  }

  let decision: HierarchicalRegimeDecision = 'BLOCKED';
  let strictConfirmationRequired = false;

  if (blockingReasons.length === 0 && d1h !== 'NONE' && d15 === d1h) {
    const targetDirection = d1h;
    if (!isLegacy4hMandatory) {
      // Refactored 1H Primary + 15M Confirmation architecture: 4H is optional context ONLY
      if (policyMode === 'STRICT' && (a1h.confidenceScore < 60 || a15.confidenceScore < 60)) {
        const msg = `STRICT policy confidence floor not met (1H=${a1h.confidenceScore}, 15M=${a15.confidenceScore}; need >= 60 each).`;
        blockingReasons.push(msg);
        if (a1h.confidenceScore < 60) r1hBlocks.push(msg);
        if (a15.confidenceScore < 60) r15Blocks.push(msg);
      } else {
        decision = targetDirection === 'LONG' ? 'ALLOW_LONG' : 'ALLOW_SHORT';
        strictConfirmationRequired = false;
      }
    } else {
      // Controlled LEGACY_MANDATORY_4H comparison path
      const htfFullAligned = d1h === targetDirection && d4h === targetDirection;
      const htf1hOnly4hNeutral = d1h === targetDirection && a4h.regime === 'TRANSITION_UNCERTAIN';
      if (htfFullAligned) {
        if (
          policyMode === 'STRICT' &&
          (a15.confidenceScore < 60 || a1h.confidenceScore < 60 || a4h.confidenceScore < 60)
        ) {
          const msg = `STRICT policy confidence floor not met (15M=${a15.confidenceScore}, 1H=${a1h.confidenceScore}, 4H=${a4h.confidenceScore}; need >= 60 each).`;
          blockingReasons.push(msg);
        } else {
          decision = targetDirection === 'LONG' ? 'ALLOW_LONG' : 'ALLOW_SHORT';
        }
      } else if (htf1hOnly4hNeutral && policyMode === 'BALANCED') {
        strictConfirmationRequired = true;
        const adx15 = a15.supportingEvidence.adx14 ?? 0;
        const eff15 = a15.supportingEvidence.efficiencyRatio ?? 0;
        if (!(adx15 >= 24 && eff15 >= 0.35 && a15.confidenceScore >= 65)) {
          const msg = `4H is TRANSITION_UNCERTAIN under BALANCED policy (LEGACY_MANDATORY_4H) and 15M failed strict confirmation (ADX=${adx15.toFixed(1)}, eff=${eff15.toFixed(2)}, conf=${a15.confidenceScore}).`;
          blockingReasons.push(msg);
          r15Blocks.push(msg);
          r4hBlocks.push('4H neutral requires stricter 15M confirmation (LEGACY_MANDATORY_4H)');
        } else {
          decision = targetDirection === 'LONG' ? 'ALLOW_LONG' : 'ALLOW_SHORT';
        }
      } else if (htf1hOnly4hNeutral && policyMode === 'ADAPTIVE') {
        strictConfirmationRequired = true;
        const adx15 = a15.supportingEvidence.adx14 ?? 0;
        const eff15 = a15.supportingEvidence.efficiencyRatio ?? 0;
        if (!(a1h.confidenceScore >= 62 && adx15 >= 21 && eff15 >= 0.32 && a15.confidenceScore >= 60)) {
          const msg = `4H is TRANSITION_UNCERTAIN under ADAPTIVE policy (LEGACY_MANDATORY_4H) and 1H/15M failed adaptive confirmation.`;
          blockingReasons.push(msg);
          r15Blocks.push(msg);
        } else {
          decision = targetDirection === 'LONG' ? 'ALLOW_LONG' : 'ALLOW_SHORT';
        }
      } else {
        blockingReasons.push(`Higher-timeframe regimes (1H=${a1h.regime}, 4H=${a4h.regime}) do not satisfy ${policyMode} LEGACY_MANDATORY_4H policy.`);
      }
    }
  }

  const effectiveAllowed = decision === 'ALLOW_LONG' || decision === 'ALLOW_SHORT';
  const allowedDirections: Array<'LONG' | 'SHORT'> =
    decision === 'ALLOW_LONG' ? ['LONG'] : decision === 'ALLOW_SHORT' ? ['SHORT'] : [];
  const allowedDir: 'LONG' | 'SHORT' | 'NONE' = allowedDirections[0] ?? 'NONE';

  const tf15mNode: HierarchicalTimeframeRegimeNode = {
    timeframe: '15m',
    role: 'CONFIRMATION',
    isOptionalContext: false,
    assessment: a15,
    alignedWithDecision: effectiveAllowed && d15 === allowedDir,
    blockingReasons: Array.from(new Set(r15Blocks)),
  };
  const tf1hNode: HierarchicalTimeframeRegimeNode = {
    timeframe: '1h',
    role: 'PRIMARY_TREND',
    isOptionalContext: false,
    assessment: a1h,
    alignedWithDecision: effectiveAllowed && d1h === allowedDir,
    blockingReasons: Array.from(new Set(r1hBlocks)),
  };
  const tf4hNode: HierarchicalTimeframeRegimeNode = {
    timeframe: '4h',
    role: isLegacy4hMandatory ? 'MACRO_ANCHOR' : 'OPTIONAL_CONTEXT',
    isOptionalContext: !isLegacy4hMandatory,
    assessment: a4h,
    alignedWithDecision: !isLegacy4hMandatory
      ? a4h.dataFreshness.status === 'PASS' && (d4h === 'NONE' || d4h === allowedDir)
      : effectiveAllowed && d4h === allowedDir,
    blockingReasons: isLegacy4hMandatory ? Array.from(new Set(r4hBlocks)) : [],
  };

  const uniqueBlocks = Array.from(new Set(blockingReasons));
  const optional4hSummary =
    a4h.dataFreshness.status !== 'PASS'
      ? '4H=UNAVAILABLE (optional)'
      : d4h === allowedDir && effectiveAllowed
        ? `4H=${a4h.regime} (SUPPORTIVE)`
        : d4h !== 'NONE' && effectiveAllowed && d4h !== allowedDir
          ? `4H=${a4h.regime} (OPPOSING, non-blocking)`
          : `4H=${a4h.regime} (optional)`;

  const reason = effectiveAllowed
    ? isLegacy4hMandatory
      ? `Hierarchical regime ${decision} (${policyMode}, LEGACY_MANDATORY_4H): 1H=${a1h.regime}, 15M=${a15.regime}, 4H=${a4h.regime}.`
      : `Trend regime ${decision} (${policyMode}): 1H primary=${a1h.regime} confirmed by 15M=${a15.regime} · ${optional4hSummary}.`
    : `Trend regime BLOCKED (${policyMode}): ${uniqueBlocks[0] ?? '1H primary / 15M confirmation not aligned.'}`;

  return {
    primaryStrategyTimeframe: '15m',
    primaryTrendTimeframe: '1h',
    confirmationTimeframe: '15m',
    optionalContextTimeframe: '4h',
    policyMode,
    trendPolicy,
    decision,
    status: effectiveAllowed ? 'PASS' : 'FAIL',
    dataStatus: 'PASS',
    effectiveAllowed,
    directionalSuitable: effectiveAllowed,
    allowedDirections,
    strictConfirmationRequired,
    htfAlignment,
    tf15m: tf15mNode,
    tf1h: tf1hNode,
    tf4h: tf4hNode,
    blockingReasons: uniqueBlocks,
    evidenceSummary,
    reason,
    evaluatedAt,
  };
}

export function isDirectionAllowedInHierarchicalRegime(
  hierarchical: HierarchicalMarketRegimeResult,
  direction: CandidateDirection,
  options?: { entryPrecision?: EntryPrecisionResult | null }
): { allowed: boolean; status: CheckStatus; reason: string } {
  if (hierarchical.dataStatus === 'BLOCKED' || hierarchical.status === 'BLOCKED') {
    return {
      allowed: false,
      status: 'BLOCKED',
      reason: hierarchical.reason,
    };
  }
  if (direction === 'NONE') {
    return {
      allowed: false,
      status: hierarchical.effectiveAllowed ? 'UNAVAILABLE' : 'FAIL',
      reason: hierarchical.effectiveAllowed
        ? `No directional candidate selected under hierarchical regime ${hierarchical.decision}.`
        : hierarchical.reason,
    };
  }
  if (!hierarchical.effectiveAllowed || !hierarchical.allowedDirections.includes(direction)) {
    return {
      allowed: false,
      status: 'FAIL',
      reason: `Candidate direction ${direction} blocked by 1H/15M trend regime (${hierarchical.decision}): ${hierarchical.blockingReasons[0] ?? hierarchical.reason}`,
    };
  }
  if (hierarchical.strictConfirmationRequired && options?.entryPrecision) {
    const ep = options.entryPrecision;
    const strictConfirmed =
      ep.retestConfirmed || (ep.bosConfirmed && ep.momentumConfirmed && ep.volumeConfirmed);
    if (!strictConfirmed) {
      return {
        allowed: false,
        status: 'FAIL',
        reason: `Strict entry confirmation required (retest or BOS + momentum + volume); current entry precision did not satisfy strict confirmation.`,
      };
    }
  }
  return {
    allowed: true,
    status: 'PASS',
    reason: hierarchical.reason,
  };
}

export interface ComputeBtcDependencyInput {
  assetId: string;
  assetCandles: OhlcvCandle[];
  btcCandles: OhlcvCandle[];
  candidateDirection?: CandidateDirection;
  timeframe?: Timeframe;
  lookbackBars?: number;
  minOverlapBars?: number;
  nowMs?: number;
}

/**
 * Pure closed-candle BTC dependency analyzer.
 * Computes aligned log-return Pearson correlation and OLS beta (Cov(asset, BTC) / Var(BTC))
 * strictly from overlapping closed candles — zero hardcoded BTC dominance assumptions.
 */
export function computeBtcDependency(input: ComputeBtcDependencyInput): BtcDependencyResult {
  const nowMs = input.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const assetId = input.assetId.toUpperCase().trim();
  const lookbackBars = Math.max(20, Math.floor(input.lookbackBars ?? 60));
  const minOverlapBars = Math.max(15, Math.floor(input.minOverlapBars ?? 20));

  const closedAsset = input.assetCandles
    .filter((c) => c.isClosed && Number.isFinite(c.close) && c.close > 0 && Number.isFinite(c.openTime))
    .sort((a, b) => a.openTime - b.openTime)
    .slice(-(lookbackBars + 1));

  const closedBtc = input.btcCandles
    .filter((c) => c.isClosed && Number.isFinite(c.close) && c.close > 0 && Number.isFinite(c.openTime))
    .sort((a, b) => a.openTime - b.openTime)
    .slice(-(lookbackBars + 1));

  if (closedAsset.length < minOverlapBars + 1 || closedBtc.length < minOverlapBars + 1) {
    return {
      assetId,
      status: 'UNAVAILABLE',
      btcCorrelation: null,
      btcBeta: null,
      overlapBars: 0,
      lookbackBars,
      btcRegime: 'UNAVAILABLE',
      alignedWithBtcTrend: null,
      reason: `Insufficient closed candles for BTC dependency (asset=${closedAsset.length}, btc=${closedBtc.length}; need >= ${minOverlapBars + 1}).`,
      evaluatedAt,
    };
  }

  const btcReturns = new Map<number, number>();
  for (let i = 1; i < closedBtc.length; i += 1) {
    const r = Math.log(closedBtc[i].close / closedBtc[i - 1].close);
    if (Number.isFinite(r)) btcReturns.set(closedBtc[i].openTime, r);
  }

  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 1; i < closedAsset.length; i += 1) {
    const rAsset = Math.log(closedAsset[i].close / closedAsset[i - 1].close);
    const rBtc = btcReturns.get(closedAsset[i].openTime);
    if (Number.isFinite(rAsset) && rBtc !== undefined && Number.isFinite(rBtc)) {
      xs.push(rBtc);
      ys.push(rAsset);
    }
  }

  if (xs.length < minOverlapBars) {
    return {
      assetId,
      status: 'UNAVAILABLE',
      btcCorrelation: null,
      btcBeta: null,
      overlapBars: xs.length,
      lookbackBars,
      btcRegime: 'UNAVAILABLE',
      alignedWithBtcTrend: null,
      reason: `Insufficient overlapping timestamps vs BTC (${xs.length}/${minOverlapBars} required).`,
      evaluatedAt,
    };
  }

  const n = xs.length;
  const meanX = xs.reduce((s, v) => s + v, 0) / n;
  const meanY = ys.reduce((s, v) => s + v, 0) / n;
  let cov = 0;
  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    cov += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }

  if (!Number.isFinite(varX) || varX <= 1e-12 || !Number.isFinite(varY) || varY <= 1e-12) {
    return {
      assetId,
      status: 'UNAVAILABLE',
      btcCorrelation: null,
      btcBeta: null,
      overlapBars: n,
      lookbackBars,
      btcRegime: 'UNAVAILABLE',
      alignedWithBtcTrend: null,
      reason: `Zero or degenerate return variance over ${n} overlapping bars.`,
      evaluatedAt,
    };
  }

  const btcCorrelation = Number((cov / Math.sqrt(varX * varY)).toFixed(4));
  const btcBeta = Number((cov / varX).toFixed(4));

  const btcRegimeAssessment =
    closedBtc.length >= 60
      ? evaluateMarketRegime({
          closedCandles: input.btcCandles.filter((c) => c.isClosed),
          timeframe: input.timeframe,
          nowMs,
          enforceFreshness: false,
        })
      : null;

  const btcRegime = btcRegimeAssessment?.regime ?? 'UNAVAILABLE';

  let alignedWithBtcTrend: boolean | null = null;
  if (
    btcRegimeAssessment &&
    (input.candidateDirection === 'LONG' || input.candidateDirection === 'SHORT')
  ) {
    if (btcRegime === 'STRONG_BULLISH_TREND') {
      alignedWithBtcTrend = input.candidateDirection === 'LONG';
    } else if (btcRegime === 'STRONG_BEARISH_TREND') {
      alignedWithBtcTrend = input.candidateDirection === 'SHORT';
    }
  }

  const absCorr = Math.abs(btcCorrelation);
  const absBeta = Math.abs(btcBeta);
  const status: BtcDependencyResult['status'] =
    absCorr >= 0.7 || (absCorr >= 0.55 && absBeta >= 1.2)
      ? 'HIGH_BTC_DEPENDENT'
      : absCorr >= 0.4
        ? 'MODERATE_BTC_BETA'
        : 'INDEPENDENT';

  return {
    assetId,
    status,
    btcCorrelation,
    btcBeta,
    overlapBars: n,
    lookbackBars,
    btcRegime,
    alignedWithBtcTrend,
    reason: `BTC dependency ${status}: corr=${btcCorrelation}, beta=${btcBeta} over ${n} closed overlapping bars (BTC regime=${btcRegime}).`,
    evaluatedAt,
  };
}


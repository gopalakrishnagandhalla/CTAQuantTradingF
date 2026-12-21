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
    enforceFreshness: true,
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

  const eval15m = buildTimeframeAssessment({
    timeframe: '15m',
    candles: input.candles15m,
    providerError: input.error15m,
    nowMs,
  });
  const eval1h = buildTimeframeAssessment({
    timeframe: '1h',
    candles: input.candles1h,
    providerError: input.error1h,
    nowMs,
  });
  const eval4h = buildTimeframeAssessment({
    timeframe: '4h',
    candles: input.candles4h,
    providerError: input.error4h,
    nowMs,
  });

  const a15 = eval15m.assessment;
  const a1h = eval1h.assessment;
  const a4h = eval4h.assessment;
  const htfAlignment = resolveHtfAlignment(a1h, a4h);

  const evidenceSummary: string[] = [
    `15M: ${a15.regime} (conf=${a15.confidenceScore}/100, ADX=${a15.supportingEvidence.adx14?.toFixed(1) ?? 'n/a'}, EMA=${a15.supportingEvidence.emaAlignment}, struct=${a15.supportingEvidence.structureBias}, eff=${a15.supportingEvidence.efficiencyRatio?.toFixed(2) ?? 'n/a'})`,
    `1H: ${a1h.regime} (conf=${a1h.confidenceScore}/100, ADX=${a1h.supportingEvidence.adx14?.toFixed(1) ?? 'n/a'}, EMA=${a1h.supportingEvidence.emaAlignment}, struct=${a1h.supportingEvidence.structureBias}, eff=${a1h.supportingEvidence.efficiencyRatio?.toFixed(2) ?? 'n/a'})`,
    `4H: ${a4h.regime} (conf=${a4h.confidenceScore}/100, ADX=${a4h.supportingEvidence.adx14?.toFixed(1) ?? 'n/a'}, EMA=${a4h.supportingEvidence.emaAlignment}, struct=${a4h.supportingEvidence.structureBias}, eff=${a4h.supportingEvidence.efficiencyRatio?.toFixed(2) ?? 'n/a'})`,
    `Policy=${policyMode} · HTF Alignment=${htfAlignment}`,
  ];

  const blockingReasons: string[] = [];
  const dataUnavailable =
    eval15m.blockingReasons.length > 0 ||
    eval1h.blockingReasons.length > 0 ||
    eval4h.blockingReasons.length > 0;

  if (dataUnavailable) {
    blockingReasons.push(
      ...eval4h.blockingReasons,
      ...eval1h.blockingReasons,
      ...eval15m.blockingReasons
    );
    const makeBlockedNode = (
      timeframe: HierarchicalRegimeTimeframe,
      role: HierarchicalTimeframeRegimeNode['role'],
      item: { assessment: MarketRegimeAssessment; blockingReasons: string[] }
    ): HierarchicalTimeframeRegimeNode => ({
      timeframe,
      role,
      assessment: item.assessment,
      alignedWithDecision: false,
      blockingReasons: [...item.blockingReasons],
    });

    const reason = `Hierarchical regime blocked due to missing or stale timeframe data: ${blockingReasons[0]}`;
    return {
      primaryStrategyTimeframe: '15m',
      policyMode,
      decision: 'BLOCKED',
      status: 'BLOCKED',
      dataStatus: 'BLOCKED',
      effectiveAllowed: false,
      directionalSuitable: false,
      allowedDirections: [],
      strictConfirmationRequired: false,
      htfAlignment,
      tf15m: makeBlockedNode('15m', 'PRIMARY_EXECUTION', eval15m),
      tf1h: makeBlockedNode('1h', 'CONFIRMATION', eval1h),
      tf4h: makeBlockedNode('4h', 'MACRO_ANCHOR', eval4h),
      blockingReasons,
      evidenceSummary,
      reason,
      evaluatedAt,
    };
  }

  // Deterministic hierarchical rules on validated 15m / 1h / 4h closed candles
  const d15 = classifyTrendDirection(a15.regime);
  const d1h = classifyTrendDirection(a1h.regime);
  const d4h = classifyTrendDirection(a4h.regime);

  const r15Blocks: string[] = [];
  const r1hBlocks: string[] = [];
  const r4hBlocks: string[] = [];

  // Rule A: High Volatility, Sideways Range, and Low Volatility block trend-following strategy
  for (const [label, assess, tfBucket] of [
    ['15M', a15, r15Blocks],
    ['1H', a1h, r1hBlocks],
    ['4H', a4h, r4hBlocks],
  ] as const) {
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

  // Rule B: 15M primary timeframe must itself be in a clear directional trend (never force entries during 15m uncertainty)
  if (d15 === 'NONE' && !isNonTrendingUnsuitableState(a15.regime)) {
    const msg = `15M primary strategy timeframe is ${a15.regime}; cannot force directional entry even if HTF trends.`;
    blockingReasons.push(msg);
    r15Blocks.push(msg);
  }

  // Rule C: 1H alignment checks (mandatory in STRICT and BALANCED)
  const expected15Bias = d15 === 'LONG' ? 'BULLISH' : d15 === 'SHORT' ? 'BEARISH' : 'NONE';
  if (d1h !== 'NONE' && d15 !== 'NONE' && d1h !== d15) {
    const msg = `1H opposite directional trend (${a1h.regime}) blocks 15M ${d15} setup — never equate a temporary 15M reversal with a higher-timeframe trend reversal.`;
    blockingReasons.push(msg);
    r15Blocks.push(msg);
    r1hBlocks.push(msg);
  } else if (a1h.regime === 'TRANSITION_UNCERTAIN') {
    if (policyMode === 'STRICT' || policyMode === 'BALANCED') {
      const msg = `1H timeframe is ${a1h.regime}; ${policyMode} policy requires confirmed 1H directional alignment.`;
      blockingReasons.push(msg);
      r1hBlocks.push(msg);
    }
  }

  // Rule D: 4H macro trend alignment & neutral/transition policy
  if (d4h !== 'NONE') {
    if (d15 !== 'NONE' && d4h !== d15) {
      const msg = `4H opposite directional trend (${a4h.regime}) blocks 15M ${d15} setup.`;
      blockingReasons.push(msg);
      r4hBlocks.push(msg);
    } else if (d1h !== 'NONE' && d4h !== d1h) {
      const msg = `4H opposite directional trend (${a4h.regime}) conflicts with 1H ${d1h} regime.`;
      blockingReasons.push(msg);
      r4hBlocks.push(msg);
    }
  } else if (a4h.regime === 'TRANSITION_UNCERTAIN') {
    if (policyMode === 'STRICT') {
      const msg = `4H macro timeframe is ${a4h.regime}; STRICT policy blocks entries without full 4H directional trend confirmation.`;
      blockingReasons.push(msg);
      r4hBlocks.push(msg);
    }
  }

  let decision: HierarchicalRegimeDecision = 'BLOCKED';
  let strictConfirmationRequired = false;

  if (blockingReasons.length === 0 && d15 !== 'NONE') {
    const targetDirection = d15;
    const htfFullAligned = d1h === targetDirection && d4h === targetDirection;
    const htf1hOnly4hNeutral =
      d1h === targetDirection && a4h.regime === 'TRANSITION_UNCERTAIN';
    const htf4hOnly1hNeutral =
      d4h === targetDirection && a1h.regime === 'TRANSITION_UNCERTAIN';

    if (htfFullAligned) {
      if (
        policyMode === 'STRICT' &&
        (a15.confidenceScore < 60 || a1h.confidenceScore < 60 || a4h.confidenceScore < 60)
      ) {
        const msg = `STRICT policy confidence floor not met (15M=${a15.confidenceScore}, 1H=${a1h.confidenceScore}, 4H=${a4h.confidenceScore}; need >= 60 each).`;
        blockingReasons.push(msg);
      } else {
        decision = targetDirection === 'LONG' ? 'ALLOW_LONG' : 'ALLOW_SHORT';
        strictConfirmationRequired = false;
      }
    } else if (htf1hOnly4hNeutral) {
      if (policyMode === 'BALANCED') {
        strictConfirmationRequired = true;
        const adx15 = a15.supportingEvidence.adx14 ?? 0;
        const eff15 = a15.supportingEvidence.efficiencyRatio ?? 0;
        const strict15mPassed = adx15 >= 24 && eff15 >= 0.35 && a15.confidenceScore >= 65;
        if (!strict15mPassed) {
          const msg = `4H is TRANSITION_UNCERTAIN under BALANCED policy and 15M failed strict confirmation (ADX=${adx15.toFixed(1)} req>=24, eff=${eff15.toFixed(2)} req>=0.35, conf=${a15.confidenceScore} req>=65).`;
          blockingReasons.push(msg);
          r15Blocks.push(msg);
          r4hBlocks.push('4H neutral requires stricter 15M confirmation');
        } else {
          decision = targetDirection === 'LONG' ? 'ALLOW_LONG' : 'ALLOW_SHORT';
        }
      } else if (policyMode === 'ADAPTIVE') {
        strictConfirmationRequired = true;
        const adx15 = a15.supportingEvidence.adx14 ?? 0;
        const eff15 = a15.supportingEvidence.efficiencyRatio ?? 0;
        const adaptivePassed =
          a1h.confidenceScore >= 62 && adx15 >= 21 && eff15 >= 0.32 && a15.confidenceScore >= 60;
        if (!adaptivePassed) {
          const msg = `4H is TRANSITION_UNCERTAIN under ADAPTIVE policy and 1H/15M failed adaptive confirmation (1H conf=${a1h.confidenceScore}, 15M ADX=${adx15.toFixed(1)}, eff=${eff15.toFixed(2)}).`;
          blockingReasons.push(msg);
          r15Blocks.push(msg);
        } else {
          decision = targetDirection === 'LONG' ? 'ALLOW_LONG' : 'ALLOW_SHORT';
        }
      }
    } else if (htf4hOnly1hNeutral && policyMode === 'ADAPTIVE') {
      strictConfirmationRequired = true;
      const adx15 = a15.supportingEvidence.adx14 ?? 0;
      const eff15 = a15.supportingEvidence.efficiencyRatio ?? 0;
      const struct1hOpposite =
        expected15Bias !== 'NONE' &&
        a1h.supportingEvidence.structureBias !== 'NEUTRAL' &&
        a1h.supportingEvidence.structureBias !== expected15Bias;
      const adaptivePassed =
        !struct1hOpposite &&
        a4h.confidenceScore >= 70 &&
        adx15 >= 25 &&
        eff15 >= 0.38 &&
        a15.confidenceScore >= 68;
      if (!adaptivePassed) {
        const msg = `1H is TRANSITION_UNCERTAIN under ADAPTIVE policy and 4H/15M did not meet high-conviction override thresholds.`;
        blockingReasons.push(msg);
        r1hBlocks.push(msg);
      } else {
        decision = targetDirection === 'LONG' ? 'ALLOW_LONG' : 'ALLOW_SHORT';
      }
    } else {
      const msg = `Higher-timeframe regimes (1H=${a1h.regime}, 4H=${a4h.regime}) do not satisfy ${policyMode} policy alignment.`;
      blockingReasons.push(msg);
    }
  }

  const effectiveAllowed = decision === 'ALLOW_LONG' || decision === 'ALLOW_SHORT';
  const allowedDirections: Array<'LONG' | 'SHORT'> =
    decision === 'ALLOW_LONG' ? ['LONG'] : decision === 'ALLOW_SHORT' ? ['SHORT'] : [];
  const allowedDir: 'LONG' | 'SHORT' | 'NONE' = allowedDirections[0] ?? 'NONE';

  const tf15mNode: HierarchicalTimeframeRegimeNode = {
    timeframe: '15m',
    role: 'PRIMARY_EXECUTION',
    assessment: a15,
    alignedWithDecision: effectiveAllowed && d15 === allowedDir,
    blockingReasons: Array.from(new Set(r15Blocks)),
  };
  const tf1hNode: HierarchicalTimeframeRegimeNode = {
    timeframe: '1h',
    role: 'CONFIRMATION',
    assessment: a1h,
    alignedWithDecision:
      effectiveAllowed &&
      (d1h === allowedDir || (policyMode === 'ADAPTIVE' && a1h.regime === 'TRANSITION_UNCERTAIN')),
    blockingReasons: Array.from(new Set(r1hBlocks)),
  };
  const tf4hNode: HierarchicalTimeframeRegimeNode = {
    timeframe: '4h',
    role: 'MACRO_ANCHOR',
    assessment: a4h,
    alignedWithDecision: effectiveAllowed && d4h === allowedDir,
    blockingReasons: Array.from(new Set(r4hBlocks)),
  };

  const uniqueBlocks = Array.from(new Set(blockingReasons));
  const reason = effectiveAllowed
    ? strictConfirmationRequired
      ? `Hierarchical regime ${decision} (${policyMode}) with STRICTER CONFIRMATION required: 15M=${a15.regime}, 1H=${a1h.regime}, 4H=${a4h.regime}.`
      : `Hierarchical regime ${decision} (${policyMode}): full 15M/1H/4H alignment (${a15.regime} / ${a1h.regime} / ${a4h.regime}).`
    : `Hierarchical regime BLOCKED (${policyMode}): ${uniqueBlocks[0] ?? 'Unsuitable 15M/1H/4H regime state.'}`;

  return {
    primaryStrategyTimeframe: '15m',
    policyMode,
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
      reason: `Candidate direction ${direction} blocked by hierarchical 15M/1H/4H regime (${hierarchical.decision}): ${hierarchical.blockingReasons[0] ?? hierarchical.reason}`,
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
        reason: `4H neutral/transitional requires stricter 15M entry confirmation (retest or BOS + momentum + volume); current entry precision did not satisfy strict confirmation.`,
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


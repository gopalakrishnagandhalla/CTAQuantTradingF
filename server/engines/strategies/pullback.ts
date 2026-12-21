import type {
  MarketRegimeAssessment,
  MarketStructureResult,
  ModularStrategyEvaluation,
  MtfConfirmationResult,
  OhlcvCandle,
  SnapshotDataCompleteness,
  TechnicalAnalysisResult,
} from '../../../src/types/market.ts';

function roundPrice(v: number): number {
  return Number(v.toFixed(6));
}

/**
 * Strategy C — Pullback (Countertrend Retracement inside an Established Trend).
 *
 * This strategy EXPLICITLY OWNS the pullback RSI thresholds previously applied
 * universally in signalStrategy.ts (LONG: RSI < 45, SHORT: RSI > 55 by default).
 * - Preserves configured RSI thresholds without loosening them.
 * - Requires established trend direction, EMA value-area retracement, RSI pullback,
 *   stabilization / rejection candle, structure integrity, and HTF alignment when available.
 */
export function evaluatePullbackStrategy(input: {
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  marketRegime: MarketRegimeAssessment | null;
  mtf?: MtfConfirmationResult | null;
  rsiLongMaxExclusive?: number;
  rsiShortMinExclusive?: number;
  minRiskReward?: number;
  dataCompleteness?: SnapshotDataCompleteness;
}): ModularStrategyEvaluation {
  const { closedCandles, technical, structure, marketRegime, mtf } = input;
  const rsiLongMax = input.rsiLongMaxExclusive ?? 45;
  const rsiShortMin = input.rsiShortMinExclusive ?? 55;
  const minRr = input.minRiskReward ?? 2.0;
  const latestBarTime = closedCandles.length > 0 ? closedCandles[closedCandles.length - 1].closeTime : null;
  const htfBarTime: number | null = null;
  const dataCompleteness: SnapshotDataCompleteness =
    input.dataCompleteness ?? (mtf ? 'PARTIAL_OHLCV_PLUS_HTF' : 'PARTIAL_OHLCV_ONLY');

  const suitableRegimes: MarketRegimeAssessment['regime'][] = [
    'STRONG_BULLISH_TREND',
    'STRONG_BEARISH_TREND',
  ];

  const base = {
    strategyId: 'PULLBACK' as const,
    strategyFamily: 'PULLBACK' as const,
    label: 'Trend Pullback (RSI Value-Area Retracement)',
    suitableRegimes,
    evidenceTimestamps: { latestClosedBarTime: latestBarTime, htfClosedBarTime: htfBarTime },
    dataCompleteness,
    rsiPolicy: {
      mode: 'PULLBACK_COUNTERTREND' as const,
      threshold: `LONG < ${rsiLongMax} | SHORT > ${rsiShortMin}`,
      observedRsi: technical?.momentum.rsi14 ?? null,
    },
    signal_approved: false as const,
    execution_enabled: false as const,
  };

  const passedConditions: string[] = [];
  const failedConditions: string[] = [];
  const blockedConditions: string[] = [];

  if (!technical || !structure || !marketRegime || closedCandles.length < 30) {
    blockedConditions.push('Insufficient closed candles, indicators, structure, or regime assessment');
    return {
      ...base,
      triggered: false,
      direction: 'NONE',
      referenceEntry: null,
      stopLossReference: null,
      targetPrice: null,
      targetCandidates: [],
      riskRewardRatio: null,
      regimeSuitable: false,
      reasons: passedConditions,
      blockingReasons: blockedConditions,
      passedConditions,
      failedConditions,
      blockedConditions,
      invalidationCondition: null,
      explanation: blockedConditions[0],
    };
  }

  const regimeSuitable = suitableRegimes.includes(marketRegime.regime);
  if (!regimeSuitable) {
    failedConditions.push(`Regime ${marketRegime.regime} is not an established directional trend for pullback entries`);
  } else {
    passedConditions.push(`Established trend regime: ${marketRegime.regime}`);
  }

  const ema20 = technical.trend.ema20;
  const ema50 = technical.trend.ema50;
  const rsi = technical.momentum.rsi14;
  if (ema20 === null || ema50 === null) {
    blockedConditions.push('EMA20 or EMA50 unavailable for pullback value area');
  }
  if (rsi === null || !Number.isFinite(rsi)) {
    blockedConditions.push('RSI 14 unavailable for pullback evaluation');
  }

  if (!regimeSuitable || blockedConditions.length > 0 || ema20 === null || ema50 === null || rsi === null) {
    const allReasons = [...blockedConditions, ...failedConditions];
    return {
      ...base,
      triggered: false,
      direction: 'NONE',
      referenceEntry: null,
      stopLossReference: null,
      targetPrice: null,
      targetCandidates: [],
      riskRewardRatio: null,
      regimeSuitable,
      reasons: passedConditions,
      blockingReasons: allReasons,
      passedConditions,
      failedConditions,
      blockedConditions,
      invalidationCondition: null,
      explanation: allReasons[0] ?? 'Pullback preconditions unavailable',
    };
  }

  const last = closedCandles[closedCandles.length - 1];
  const prev = closedCandles[closedCandles.length - 2];
  const atr = technical.volatility.atr14 ?? Math.max(last.high - last.low, last.close * 0.005);
  const isLong = marketRegime.regime === 'STRONG_BULLISH_TREND';
  const dir: 'LONG' | 'SHORT' = isLong ? 'LONG' : 'SHORT';

  // 1. Existing higher trend structure intact (EMA20 vs EMA50)
  const emaTrendIntact = isLong ? ema20 > ema50 : ema20 < ema50;
  if (!emaTrendIntact) {
    failedConditions.push(`EMA20/EMA50 trend structure not intact for ${dir} pullback`);
  } else {
    passedConditions.push(`EMA20 (${roundPrice(ema20)}) / EMA50 (${roundPrice(ema50)}) trend intact for ${dir}`);
  }

  // 2. RSI pullback threshold (owned exclusively by Strategy C)
  const rsiPullbackOk = isLong ? rsi < rsiLongMax : rsi > rsiShortMin;
  if (!rsiPullbackOk) {
    failedConditions.push(
      isLong
        ? `RSI 14 (${rsi.toFixed(2)}) failed LONG pullback condition (required RSI < ${rsiLongMax})`
        : `RSI 14 (${rsi.toFixed(2)}) failed SHORT pullback condition (required RSI > ${rsiShortMin})`
    );
  } else {
    passedConditions.push(
      isLong
        ? `RSI 14 (${rsi.toFixed(2)}) confirmed LONG pullback (< ${rsiLongMax})`
        : `RSI 14 (${rsi.toFixed(2)}) confirmed SHORT pullback (> ${rsiShortMin})`
    );
  }

  // 3. Pullback depth into EMA20-EMA50 value area (must not break deep past EMA50 invalidation)
  const inValueArea = isLong
    ? last.low <= ema20 * 1.005 && last.close >= ema50 * 0.992
    : last.high >= ema20 * 0.995 && last.close <= ema50 * 1.008;
  if (!inValueArea) {
    failedConditions.push(`Price did not hold inside EMA20–EMA50 value area for ${dir} pullback`);
  } else {
    passedConditions.push('Price retraced cleanly into EMA20–EMA50 value area without structural breakdown');
  }

  // 4. Stabilization / reversal candle (not a runaway countertrend impulse bar)
  const stabilized = isLong
    ? last.close >= last.open || last.close > prev.low
    : last.close <= last.open || last.close < prev.high;
  if (!stabilized) {
    failedConditions.push(`No stabilization/reversal close observed for ${dir} pullback`);
  } else {
    passedConditions.push(`Completed candle showed momentum stabilization for ${dir}`);
  }

  // 5. Higher-timeframe trend alignment when available
  if (mtf) {
    if (mtf.status === 'NOT_ALIGNED') {
      failedConditions.push(`Higher-timeframe trend conflicts with ${dir} pullback`);
    } else if (mtf.status === 'ALIGNED') {
      passedConditions.push(`Higher-timeframe aligned with ${dir}`);
    }
  }

  const allReasons = [...blockedConditions, ...failedConditions];
  if (allReasons.length > 0) {
    return {
      ...base,
      triggered: false,
      direction: 'NONE',
      referenceEntry: null,
      stopLossReference: null,
      targetPrice: null,
      targetCandidates: [],
      riskRewardRatio: null,
      regimeSuitable,
      reasons: passedConditions,
      blockingReasons: allReasons,
      passedConditions,
      failedConditions,
      blockedConditions,
      invalidationCondition: null,
      explanation: allReasons[0],
    };
  }

  const entry = last.close;
  const swingAnchor = isLong ? structure.recentSwingLow?.price : structure.recentSwingHigh?.price;
  const stop = isLong
    ? Math.min(swingAnchor ?? ema50 - atr * 0.5, last.low - atr * 0.5)
    : Math.max(swingAnchor ?? ema50 + atr * 0.5, last.high + atr * 0.5);
  const risk = Math.abs(entry - stop);
  const target1 = isLong ? entry + risk * 1.0 : entry - risk * 1.0;
  const target2 = isLong ? entry + risk * (minRr * 0.75) : entry - risk * (minRr * 0.75);
  const target = isLong ? entry + risk * minRr : entry - risk * minRr;

  return {
    ...base,
    triggered: risk > 0 && stop > 0 && target > 0,
    direction: dir,
    referenceEntry: roundPrice(entry),
    stopLossReference: roundPrice(stop),
    targetPrice: roundPrice(target),
    targetCandidates: [roundPrice(target1), roundPrice(target2), roundPrice(target)],
    riskRewardRatio: risk > 0 ? Number((Math.abs(target - entry) / risk).toFixed(2)) : null,
    regimeSuitable,
    reasons: passedConditions,
    blockingReasons: [],
    passedConditions,
    failedConditions: [],
    blockedConditions: [],
    invalidationCondition: `${dir} close beyond EMA50 / swing invalidation ${roundPrice(stop)}`,
    explanation: `Pullback ${dir} qualified: established trend + RSI (${rsi.toFixed(1)}) pullback + EMA value-area hold.`,
  };
}

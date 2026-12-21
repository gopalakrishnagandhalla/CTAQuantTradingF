import type {
  LiquidityIntelligenceResult,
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

function emaSeries(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i += 1) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

/**
 * Strategy A — Trend Continuation.
 *
 * Philosophy: Continuation inside an established directional trend.
 * - Uses directional market regime, EMA20/50/(200 when available), EMA slope,
 *   ADX/DI, value-zone pullback near EMA20, directional structure (does NOT
 *   require a brand-new BOS/CHOCH on the exact bar when trend is established),
 *   completed-candle continuation/rejection, and HTF compatibility.
 * - Explicitly does NOT apply Strategy C's countertrend pullback RSI gate.
 */
export function evaluateTrendContinuationStrategy(input: {
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  marketRegime: MarketRegimeAssessment | null;
  liquidityIntelligence?: LiquidityIntelligenceResult | null;
  mtf?: MtfConfirmationResult | null;
  minRiskReward?: number;
  minAdx?: number;
  requireEmaSlope?: boolean;
  dataCompleteness?: SnapshotDataCompleteness;
}): ModularStrategyEvaluation {
  const { closedCandles, technical, structure, marketRegime, mtf } = input;
  const minRr = input.minRiskReward ?? 2.0;
  const minAdx = input.minAdx ?? 18;
  const requireSlope = input.requireEmaSlope ?? true;
  const latestBarTime = closedCandles.length > 0 ? closedCandles[closedCandles.length - 1].closeTime : null;
  const htfBarTime: number | null = null;
  const dataCompleteness: SnapshotDataCompleteness =
    input.dataCompleteness ?? (mtf ? 'PARTIAL_OHLCV_PLUS_HTF' : 'PARTIAL_OHLCV_ONLY');

  const suitableRegimes: MarketRegimeAssessment['regime'][] = [
    'STRONG_BULLISH_TREND',
    'STRONG_BEARISH_TREND',
  ];

  const base = {
    strategyId: 'TREND_CONTINUATION' as const,
    strategyFamily: 'CONTINUATION' as const,
    label: 'Trend Continuation Pullback',
    suitableRegimes,
    evidenceTimestamps: { latestClosedBarTime: latestBarTime, htfClosedBarTime: htfBarTime },
    dataCompleteness,
    rsiPolicy: {
      mode: 'NOT_REQUIRED' as const,
      threshold: 'No countertrend pullback RSI gate (owned exclusively by PULLBACK strategy)',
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
    failedConditions.push(`Regime ${marketRegime.regime} is not a directional trend regime`);
  } else {
    passedConditions.push(`Directional regime confirmed: ${marketRegime.regime}`);
  }

  const last = closedCandles[closedCandles.length - 1];
  const ema20 = technical.trend.ema20;
  const ema50 = technical.trend.ema50;
  const ema200 = technical.trend.ema200;
  const atr = technical.volatility.atr14 ?? Math.max(last.high - last.low, last.close * 0.005);
  const adx = technical.momentum.adx14 ?? null;

  if (ema20 === null || ema50 === null) {
    blockedConditions.push('EMA20 or EMA50 unavailable');
  }
  if (adx === null) {
    blockedConditions.push('ADX unavailable');
  } else if (adx < minAdx) {
    failedConditions.push(`ADX (${adx.toFixed(1)}) below minimum trend strength (${minAdx})`);
  } else {
    passedConditions.push(`ADX (${adx.toFixed(1)}) >= ${minAdx}`);
  }

  if (!regimeSuitable || blockedConditions.length > 0 || ema20 === null || ema50 === null || adx === null) {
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
      explanation: allReasons[0] ?? 'Trend continuation preconditions not met',
    };
  }

  const isLong = marketRegime.regime === 'STRONG_BULLISH_TREND';
  const dir: 'LONG' | 'SHORT' = isLong ? 'LONG' : 'SHORT';

  // EMA20/50 ordering + optional EMA200 macro filter when sufficient history exists
  const ema20_50Aligned = isLong ? ema20 > ema50 && last.close >= ema20 : ema20 < ema50 && last.close <= ema20;
  const ema200Aligned = ema200 === null ? true : isLong ? ema50 >= ema200 : ema50 <= ema200;
  if (!ema20_50Aligned) {
    failedConditions.push(`Price/EMA20/EMA50 not aligned for ${dir} continuation`);
  } else {
    passedConditions.push(`EMA20 (${roundPrice(ema20)}) and EMA50 (${roundPrice(ema50)}) aligned with ${dir}`);
  }
  if (ema200 !== null) {
    if (!ema200Aligned) {
      failedConditions.push(`EMA50 conflicts with macro EMA200 (${roundPrice(ema200)}) for ${dir}`);
    } else {
      passedConditions.push(`EMA200 (${roundPrice(ema200)}) macro slope compatible with ${dir}`);
    }
  }

  // EMA20 slope check (causal lookback of 3 closed bars)
  if (requireSlope && closedCandles.length >= 24) {
    const closes = closedCandles.map((c) => c.close);
    const prevEma20 = emaSeries(closes.slice(0, closes.length - 3), 20);
    if (prevEma20 !== null) {
      const slopeOk = isLong ? ema20 > prevEma20 : ema20 < prevEma20;
      if (!slopeOk) {
        failedConditions.push(`EMA20 slope is not rising/falling in ${dir} trend direction`);
      } else {
        passedConditions.push(`EMA20 slope aligned with ${dir} trend`);
      }
    }
  }

  // Pullback toward EMA20 value zone
  const pullbackTouched = isLong ? last.low <= ema20 * 1.003 : last.high >= ema20 * 0.997;
  if (!pullbackTouched) {
    failedConditions.push('Completed candle did not pull back near EMA20 value zone');
  } else {
    passedConditions.push('Pullback tested EMA20 value zone on completed candle');
  }

  // Directional continuation candle close (does NOT require brand-new BOS/CHOCH on the exact bar)
  const continuationClose = isLong ? last.close >= last.open : last.close <= last.open;
  if (!continuationClose) {
    failedConditions.push(`Completed candle close did not confirm ${dir} rejection/continuation`);
  } else {
    passedConditions.push(`Completed candle closed in ${dir} continuation direction`);
  }

  // Established directional structure compatibility (neutral OK inside strong trend; oppose blocks)
  const opposingStructure = isLong
    ? structure.structureBias === 'BEARISH'
    : structure.structureBias === 'BULLISH';
  if (opposingStructure) {
    failedConditions.push(`Market structure bias (${structure.structureBias}) opposes ${dir} continuation`);
  } else {
    passedConditions.push(`Established structure (${structure.structureBias}) compatible with ${dir}`);
  }

  // HTF compatibility (when HTF data was supplied; missing HTF is marked rather than fabricated)
  if (mtf) {
    if (mtf.status === 'NOT_ALIGNED') {
      failedConditions.push(`Higher-timeframe context (${mtf.higher.bias}) opposes ${dir}`);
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
    ? Math.min(swingAnchor ?? entry - atr * 1.5, entry - atr * 1.0)
    : Math.max(swingAnchor ?? entry + atr * 1.5, entry + atr * 1.0);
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
    invalidationCondition: `${dir} close beyond structural swing/ATR stop ${roundPrice(stop)}`,
    explanation: `Trend continuation ${dir} confirmed (EMA/ADX/value-zone pullback without unrelated RSI pullback gate).`,
  };
}

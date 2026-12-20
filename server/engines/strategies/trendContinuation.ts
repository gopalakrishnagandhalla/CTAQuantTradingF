import type {
  LiquidityIntelligenceResult,
  MarketRegimeAssessment,
  MarketStructureResult,
  ModularStrategyEvaluation,
  OhlcvCandle,
  TechnicalAnalysisResult,
} from '../../../src/types/market.ts';

function roundPrice(v: number): number {
  return Number(v.toFixed(6));
}

export function evaluateTrendContinuationStrategy(input: {
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  marketRegime: MarketRegimeAssessment | null;
  liquidityIntelligence?: LiquidityIntelligenceResult | null;
  minRiskReward?: number;
}): ModularStrategyEvaluation {
  const { closedCandles, technical, structure, marketRegime } = input;
  const minRr = input.minRiskReward ?? 2.0;
  const reasons: string[] = [];
  const blockingReasons: string[] = [];
  const base = {
    strategyId: 'TREND_CONTINUATION' as const,
    label: 'Trend Continuation Pullback',
    suitableRegimes: ['STRONG_BULLISH_TREND', 'STRONG_BEARISH_TREND'] as MarketRegimeAssessment['regime'][],
    signal_approved: false as const,
    execution_enabled: false as const,
  };

  if (!technical || !structure || !marketRegime || closedCandles.length < 30) {
    return {
      ...base,
      triggered: false,
      direction: 'NONE',
      referenceEntry: null,
      stopLossReference: null,
      targetPrice: null,
      riskRewardRatio: null,
      reasons,
      blockingReasons: ['Insufficient closed candles, indicators, structure, or regime assessment'],
    };
  }

  const last = closedCandles[closedCandles.length - 1];
  const ema20 = technical.trend.ema20;
  const ema50 = technical.trend.ema50;
  const atr = technical.volatility.atr14 ?? Math.max(last.high - last.low, last.close * 0.005);
  const adx = technical.momentum.adx14 ?? 0;

  if (marketRegime.regime !== 'STRONG_BULLISH_TREND' && marketRegime.regime !== 'STRONG_BEARISH_TREND') {
    blockingReasons.push(`Regime ${marketRegime.regime} is not a directional trend regime`);
  }
  if (adx < 18) {
    blockingReasons.push(`ADX (${adx.toFixed(1)}) below minimum trend strength (18)`);
  }
  if (ema20 === null || ema50 === null) {
    blockingReasons.push('EMA20 or EMA50 unavailable');
  }

  if (blockingReasons.length > 0 || ema20 === null || ema50 === null) {
    return {
      ...base,
      triggered: false,
      direction: 'NONE',
      referenceEntry: null,
      stopLossReference: null,
      targetPrice: null,
      riskRewardRatio: null,
      reasons,
      blockingReasons,
    };
  }

  const isLong = marketRegime.regime === 'STRONG_BULLISH_TREND';
  const emaAligned = isLong ? ema20 > ema50 && last.close >= ema20 : ema20 < ema50 && last.close <= ema20;
  const pullbackTouched = isLong ? last.low <= ema20 * 1.003 : last.high >= ema20 * 0.997;

  if (!emaAligned) {
    blockingReasons.push(`Price/EMA20/EMA50 not aligned for ${isLong ? 'LONG' : 'SHORT'} continuation`);
  } else {
    reasons.push(`EMA20 (${roundPrice(ema20)}) and EMA50 (${roundPrice(ema50)}) aligned with ${marketRegime.regime}`);
  }
  if (!pullbackTouched) {
    blockingReasons.push('Completed candle did not pull back near EMA20 value zone');
  } else {
    reasons.push('Pullback tested EMA20 value zone on completed candle');
  }

  if (blockingReasons.length > 0) {
    return {
      ...base,
      triggered: false,
      direction: 'NONE',
      referenceEntry: null,
      stopLossReference: null,
      targetPrice: null,
      riskRewardRatio: null,
      reasons,
      blockingReasons,
    };
  }

  const entry = last.close;
  const swingAnchor = isLong ? structure.recentSwingLow?.price : structure.recentSwingHigh?.price;
  const stop = isLong
    ? Math.min(swingAnchor ?? entry - atr * 1.5, entry - atr * 1.0)
    : Math.max(swingAnchor ?? entry + atr * 1.5, entry + atr * 1.0);
  const risk = Math.abs(entry - stop);
  const target = isLong ? entry + risk * minRr : entry - risk * minRr;

  return {
    ...base,
    triggered: risk > 0 && stop > 0 && target > 0,
    direction: isLong ? 'LONG' : 'SHORT',
    referenceEntry: roundPrice(entry),
    stopLossReference: roundPrice(stop),
    targetPrice: roundPrice(target),
    riskRewardRatio: risk > 0 ? Number((Math.abs(target - entry) / risk).toFixed(2)) : null,
    reasons,
    blockingReasons,
  };
}

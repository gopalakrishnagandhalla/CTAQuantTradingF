import type {
  MarketRegimeAssessment,
  ModularStrategyEvaluation,
  OhlcvCandle,
  TechnicalAnalysisResult,
} from '../../../src/types/market.ts';

function roundPrice(v: number): number {
  return Number(v.toFixed(6));
}

export function evaluateMeanReversionStrategy(input: {
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  marketRegime: MarketRegimeAssessment | null;
  minRiskReward?: number;
}): ModularStrategyEvaluation {
  const { closedCandles, technical, marketRegime } = input;
  const minRr = input.minRiskReward ?? 1.5;
  const reasons: string[] = [];
  const blockingReasons: string[] = [];
  const base = {
    strategyId: 'MEAN_REVERSION' as const,
    label: 'Range Mean Reversion (Band Fade)',
    suitableRegimes: ['SIDEWAYS_RANGE', 'LOW_VOLATILITY'] as MarketRegimeAssessment['regime'][],
    signal_approved: false as const,
    execution_enabled: false as const,
  };

  if (!technical || !marketRegime || closedCandles.length < 25) {
    return {
      ...base,
      triggered: false,
      direction: 'NONE',
      referenceEntry: null,
      stopLossReference: null,
      targetPrice: null,
      riskRewardRatio: null,
      reasons,
      blockingReasons: ['Insufficient closed candles, indicators, or regime assessment'],
    };
  }

  if (marketRegime.regime !== 'SIDEWAYS_RANGE' && marketRegime.regime !== 'LOW_VOLATILITY') {
    blockingReasons.push(`Mean reversion disabled in regime ${marketRegime.regime}`);
  }

  const last = closedCandles[closedCandles.length - 1];
  const rsi = technical.momentum.rsi14;
  const bbUpper = technical.volatility.bbUpper;
  const bbMiddle = technical.volatility.bbMiddle;
  const bbLower = technical.volatility.bbLower;
  const atr = technical.volatility.atr14 ?? Math.max(last.high - last.low, last.close * 0.005);

  if (rsi === null || bbUpper === null || bbLower === null || bbMiddle === null) {
    blockingReasons.push('RSI or Bollinger Band values unavailable');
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

  const isLong = last.low <= bbLower && last.close > bbLower && rsi <= 35;
  const isShort = last.high >= bbUpper && last.close < bbUpper && rsi >= 65;

  if (!isLong && !isShort) {
    blockingReasons.push('Price and RSI did not show Bollinger extreme rejection back inside range');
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
  const stop = isLong ? last.low - atr * 0.5 : last.high + atr * 0.5;
  const meanTarget = bbMiddle;
  const risk = Math.abs(entry - stop);
  const reward = Math.abs(meanTarget - entry);
  const rr = risk > 0 ? reward / risk : 0;

  if (rr < minRr) {
    return {
      ...base,
      triggered: false,
      direction: 'NONE',
      referenceEntry: roundPrice(entry),
      stopLossReference: roundPrice(stop),
      targetPrice: roundPrice(meanTarget),
      riskRewardRatio: Number(rr.toFixed(2)),
      reasons,
      blockingReasons: [`Reward-to-risk to Bollinger midline (${rr.toFixed(2)}R) below minimum (${minRr}R)`],
    };
  }

  reasons.push(
    isLong
      ? `Rejected lower Bollinger band (${roundPrice(bbLower)}) with RSI=${rsi.toFixed(1)}`
      : `Rejected upper Bollinger band (${roundPrice(bbUpper)}) with RSI=${rsi.toFixed(1)}`
  );

  return {
    ...base,
    triggered: true,
    direction: isLong ? 'LONG' : 'SHORT',
    referenceEntry: roundPrice(entry),
    stopLossReference: roundPrice(stop),
    targetPrice: roundPrice(meanTarget),
    riskRewardRatio: Number(rr.toFixed(2)),
    reasons,
    blockingReasons,
  };
}

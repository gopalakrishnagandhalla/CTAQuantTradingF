import type {
  MarketRegimeAssessment,
  ModularStrategyEvaluation,
  OhlcvCandle,
  SnapshotDataCompleteness,
  TechnicalAnalysisResult,
} from '../../../src/types/market.ts';

function roundPrice(v: number): number {
  return Number(v.toFixed(6));
}

/**
 * Strategy E — Mean Reversion (Range Band Fade).
 *
 * Strictly gated to range/low-volatility regimes (`SIDEWAYS_RANGE`, `LOW_VOLATILITY`).
 * Never forced during strong directional trends.
 */
export function evaluateMeanReversionStrategy(input: {
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  marketRegime: MarketRegimeAssessment | null;
  minRiskReward?: number;
  rsiOversold?: number;
  rsiOverbought?: number;
  dataCompleteness?: SnapshotDataCompleteness;
}): ModularStrategyEvaluation {
  const { closedCandles, technical, marketRegime } = input;
  const minRr = input.minRiskReward ?? 1.5;
  const rsiOversold = input.rsiOversold ?? 35;
  const rsiOverbought = input.rsiOverbought ?? 65;
  const latestBarTime = closedCandles.length > 0 ? closedCandles[closedCandles.length - 1].closeTime : null;
  const dataCompleteness: SnapshotDataCompleteness = input.dataCompleteness ?? 'PARTIAL_OHLCV_ONLY';

  const suitableRegimes: MarketRegimeAssessment['regime'][] = ['SIDEWAYS_RANGE', 'LOW_VOLATILITY'];

  const base = {
    strategyId: 'MEAN_REVERSION' as const,
    strategyFamily: 'MEAN_REVERSION' as const,
    label: 'Range Mean Reversion (Band Fade)',
    suitableRegimes,
    evidenceTimestamps: { latestClosedBarTime: latestBarTime },
    dataCompleteness,
    rsiPolicy: {
      mode: 'EXTREME_REVERSION' as const,
      threshold: `LONG <= ${rsiOversold} | SHORT >= ${rsiOverbought} at Bollinger extremes`,
      observedRsi: technical?.momentum.rsi14 ?? null,
    },
    signal_approved: false as const,
    execution_enabled: false as const,
  };

  const passedConditions: string[] = [];
  const failedConditions: string[] = [];
  const blockedConditions: string[] = [];

  if (!technical || !marketRegime || closedCandles.length < 25) {
    blockedConditions.push('Insufficient closed candles, indicators, or regime assessment');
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
    failedConditions.push(`Mean reversion disabled in regime ${marketRegime.regime}`);
  } else {
    passedConditions.push(`Range regime confirmed: ${marketRegime.regime}`);
  }

  const last = closedCandles[closedCandles.length - 1];
  const rsi = technical.momentum.rsi14;
  const bbUpper = technical.volatility.bbUpper;
  const bbMiddle = technical.volatility.bbMiddle;
  const bbLower = technical.volatility.bbLower;
  const atr = technical.volatility.atr14 ?? Math.max(last.high - last.low, last.close * 0.005);

  if (rsi === null || bbUpper === null || bbLower === null || bbMiddle === null) {
    blockedConditions.push('RSI or Bollinger Band values unavailable');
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
      blockingReasons: [...blockedConditions, ...failedConditions],
      passedConditions,
      failedConditions,
      blockedConditions,
      invalidationCondition: null,
      explanation: blockedConditions[0],
    };
  }

  const isLong = last.low <= bbLower && last.close > bbLower && rsi <= rsiOversold;
  const isShort = last.high >= bbUpper && last.close < bbUpper && rsi >= rsiOverbought;

  if (!isLong && !isShort) {
    failedConditions.push('Price and RSI did not show Bollinger extreme rejection back inside range');
  } else {
    passedConditions.push(
      isLong
        ? `Rejected lower Bollinger band (${roundPrice(bbLower)}) with RSI=${rsi.toFixed(1)} <= ${rsiOversold}`
        : `Rejected upper Bollinger band (${roundPrice(bbUpper)}) with RSI=${rsi.toFixed(1)} >= ${rsiOverbought}`
    );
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
  const stop = isLong ? last.low - atr * 0.5 : last.high + atr * 0.5;
  const meanTarget = bbMiddle;
  const risk = Math.abs(entry - stop);
  const reward = Math.abs(meanTarget - entry);
  const rr = risk > 0 ? reward / risk : 0;

  if (rr < minRr) {
    const reason = `Reward-to-risk to Bollinger midline (${rr.toFixed(2)}R) below minimum (${minRr}R)`;
    failedConditions.push(reason);
    return {
      ...base,
      triggered: false,
      direction: 'NONE',
      referenceEntry: roundPrice(entry),
      stopLossReference: roundPrice(stop),
      targetPrice: roundPrice(meanTarget),
      targetCandidates: [roundPrice(meanTarget)],
      riskRewardRatio: Number(rr.toFixed(2)),
      regimeSuitable,
      reasons: passedConditions,
      blockingReasons: failedConditions,
      passedConditions,
      failedConditions,
      blockedConditions,
      invalidationCondition: null,
      explanation: reason,
    };
  }

  const dir: 'LONG' | 'SHORT' = isLong ? 'LONG' : 'SHORT';
  return {
    ...base,
    triggered: true,
    direction: dir,
    referenceEntry: roundPrice(entry),
    stopLossReference: roundPrice(stop),
    targetPrice: roundPrice(meanTarget),
    targetCandidates: [roundPrice(meanTarget), roundPrice(isLong ? bbUpper : bbLower)],
    riskRewardRatio: Number(rr.toFixed(2)),
    regimeSuitable,
    reasons: passedConditions,
    blockingReasons: [],
    passedConditions,
    failedConditions: [],
    blockedConditions: [],
    invalidationCondition: `${dir} range break beyond ${roundPrice(stop)}`,
    explanation: `Range mean reversion ${dir} triggered at Bollinger extreme with RSI=${rsi.toFixed(1)} targeting midline ${roundPrice(meanTarget)}.`,
  };
}

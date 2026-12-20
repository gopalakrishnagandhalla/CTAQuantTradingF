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

/**
 * Liquidity Sweep Reversal Strategy.
 * Strict rule: A sweep ALONE never triggers — requires reclaim/rejection close AND
 * confirming momentum/structure cue on completed candles.
 */
export function evaluateLiquiditySweepReversalStrategy(input: {
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  marketRegime: MarketRegimeAssessment | null;
  liquidityIntelligence: LiquidityIntelligenceResult | null;
  minRiskReward?: number;
}): ModularStrategyEvaluation {
  const { closedCandles, technical, structure, liquidityIntelligence } = input;
  const minRr = input.minRiskReward ?? 2.0;
  const reasons: string[] = [];
  const blockingReasons: string[] = [];
  const base = {
    strategyId: 'LIQUIDITY_SWEEP_REVERSAL' as const,
    label: 'Liquidity Sweep Reversal (with Reclaim)',
    suitableRegimes: ['SIDEWAYS_RANGE', 'TRANSITIONAL', 'HIGH_VOLATILITY'] as MarketRegimeAssessment['regime'][],
    signal_approved: false as const,
    execution_enabled: false as const,
  };

  if (!technical || !structure || !liquidityIntelligence || closedCandles.length < 20) {
    return {
      ...base,
      triggered: false,
      direction: 'NONE',
      referenceEntry: null,
      stopLossReference: null,
      targetPrice: null,
      riskRewardRatio: null,
      reasons,
      blockingReasons: ['Missing closed candles, indicators, structure, or liquidity intelligence'],
    };
  }

  const last = closedCandles[closedCandles.length - 1];
  const atr = technical.volatility.atr14 ?? Math.max(last.high - last.low, last.close * 0.005);
  const sweeps = liquidityIntelligence.sweeps ?? [];
  const recentSweep = sweeps[sweeps.length - 1];

  if (!recentSweep) {
    return {
      ...base,
      triggered: false,
      direction: 'NONE',
      referenceEntry: null,
      stopLossReference: null,
      targetPrice: null,
      riskRewardRatio: null,
      reasons,
      blockingReasons: ['No confirmed liquidity sweep event on completed candles'],
    };
  }

  const isLong = recentSweep.side === 'SELL_SIDE';
  const bodySize = Math.abs(last.close - last.open);
  const candleRange = Math.max(last.high - last.low, 1e-9);
  const lowerWick = Math.min(last.open, last.close) - last.low;
  const upperWick = last.high - Math.max(last.open, last.close);
  const hasReclaimWick = isLong
    ? recentSweep.reclaimed && last.close > recentSweep.sweptLevel && lowerWick > bodySize * 0.8 && lowerWick / candleRange >= 0.35
    : recentSweep.reclaimed && last.close < recentSweep.sweptLevel && upperWick > bodySize * 0.8 && upperWick / candleRange >= 0.35;

  if (!hasReclaimWick) {
    blockingReasons.push('Liquidity sweep detected without confirming reclaim close and rejection wick');
  } else {
    reasons.push(`Swept ${recentSweep.side} liquidity at ${roundPrice(recentSweep.sweptLevel)} with rejection reclaim`);
  }

  const hasChoch = structure.events.some(
    (e) =>
      e.type === 'CHOCH' &&
      ((isLong && e.direction === 'BULLISH') || (!isLong && e.direction === 'BEARISH'))
  );
  if (!hasChoch) {
    blockingReasons.push('Sweep alone does not trigger reversal; awaiting aligned CHOCH confirmation');
  } else {
    reasons.push('Aligned CHOCH structure confirmation observed');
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
  const stop = isLong
    ? Math.min(last.low, recentSweep.wickExtreme) - atr * 0.25
    : Math.max(last.high, recentSweep.wickExtreme) + atr * 0.25;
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

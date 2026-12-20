import type {
  MarketRegimeAssessment,
  MarketStructureResult,
  ModularStrategyEvaluation,
  OhlcvCandle,
  TechnicalAnalysisResult,
} from '../../../src/types/market.ts';

function roundPrice(v: number): number {
  return Number(v.toFixed(6));
}

export function evaluateBreakoutRetestStrategy(input: {
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  marketRegime: MarketRegimeAssessment | null;
  minRiskReward?: number;
}): ModularStrategyEvaluation {
  const { closedCandles, technical, structure } = input;
  const minRr = input.minRiskReward ?? 2.0;
  const reasons: string[] = [];
  const blockingReasons: string[] = [];
  const base = {
    strategyId: 'BREAKOUT_RETEST' as const,
    label: 'Structure Breakout & Retest',
    suitableRegimes: ['STRONG_BULLISH_TREND', 'STRONG_BEARISH_TREND', 'HIGH_VOLATILITY'] as MarketRegimeAssessment['regime'][],
    signal_approved: false as const,
    execution_enabled: false as const,
  };

  if (!technical || !structure || closedCandles.length < 30) {
    return {
      ...base,
      triggered: false,
      direction: 'NONE',
      referenceEntry: null,
      stopLossReference: null,
      targetPrice: null,
      riskRewardRatio: null,
      reasons,
      blockingReasons: ['Insufficient closed candles, indicators, or structure result'],
    };
  }

  const last = closedCandles[closedCandles.length - 1];
  const prev = closedCandles[closedCandles.length - 2];
  const atr = technical.volatility.atr14 ?? Math.max(last.high - last.low, last.close * 0.005);
  const relVol = technical.volume.relativeVolume ?? 0;
  const swingHigh = structure.recentSwingHigh?.price ?? null;
  const swingLow = structure.recentSwingLow?.price ?? null;

  const hasBos = structure.events.some((e) => e.type === 'BOS');
  if (!hasBos) {
    blockingReasons.push('No confirmed Break of Structure (BOS) on completed candles');
  }

  const longRetest =
    structure.structureBias === 'BULLISH' &&
    swingHigh !== null &&
    prev.close > swingHigh &&
    last.low <= swingHigh * 1.004 &&
    last.close > swingHigh;

  const shortRetest =
    structure.structureBias === 'BEARISH' &&
    swingLow !== null &&
    prev.close < swingLow &&
    last.high >= swingLow * 0.996 &&
    last.close < swingLow;

  if (!longRetest && !shortRetest) {
    blockingReasons.push('Completed candle did not confirm retest hold of broken structure level');
  } else {
    reasons.push(`BOS + completed-candle retest hold confirmed (${longRetest ? 'LONG' : 'SHORT'})`);
  }

  if (relVol < 1.0) {
    blockingReasons.push(`Relative volume (${relVol.toFixed(2)}x) below breakout minimum (1.0x)`);
  } else {
    reasons.push(`Confirming relative volume ${relVol.toFixed(2)}x`);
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

  const isLong = longRetest;
  const entry = last.close;
  const level = isLong ? (swingHigh as number) : (swingLow as number);
  const stop = isLong ? Math.min(last.low, level - atr * 0.75) : Math.max(last.high, level + atr * 0.75);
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

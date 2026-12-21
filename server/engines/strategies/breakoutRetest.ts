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
 * Strategy B — Breakout & Retest.
 *
 * Philosophy: Confirmed structural break (candle CLOSE beyond level — wick alone
 * never qualifies) followed by a successful retest hold and relative volume.
 * - Explicitly does NOT apply Strategy C's countertrend pullback RSI gate.
 */
export function evaluateBreakoutRetestStrategy(input: {
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  marketRegime: MarketRegimeAssessment | null;
  mtf?: MtfConfirmationResult | null;
  minRiskReward?: number;
  minRelativeVolume?: number;
  dataCompleteness?: SnapshotDataCompleteness;
}): ModularStrategyEvaluation {
  const { closedCandles, technical, structure, marketRegime, mtf } = input;
  const minRr = input.minRiskReward ?? 2.0;
  const minRelVol = input.minRelativeVolume ?? 1.0;
  const latestBarTime = closedCandles.length > 0 ? closedCandles[closedCandles.length - 1].closeTime : null;
  const htfBarTime: number | null = null;
  const dataCompleteness: SnapshotDataCompleteness =
    input.dataCompleteness ?? (mtf ? 'PARTIAL_OHLCV_PLUS_HTF' : 'PARTIAL_OHLCV_ONLY');

  const suitableRegimes: MarketRegimeAssessment['regime'][] = [
    'STRONG_BULLISH_TREND',
    'STRONG_BEARISH_TREND',
    'HIGH_VOLATILITY',
    'TRANSITION_UNCERTAIN',
  ];

  const base = {
    strategyId: 'BREAKOUT_RETEST' as const,
    strategyFamily: 'BREAKOUT' as const,
    label: 'Structure Breakout & Retest',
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

  if (!technical || !structure || closedCandles.length < 30) {
    blockedConditions.push('Insufficient closed candles, indicators, or structure result');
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

  const regimeSuitable = marketRegime ? suitableRegimes.includes(marketRegime.regime) : true;
  if (marketRegime && !regimeSuitable) {
    failedConditions.push(`Regime ${marketRegime.regime} is not suitable for breakout/retest continuation`);
  } else if (marketRegime) {
    passedConditions.push(`Regime ${marketRegime.regime} compatible with breakout/retest`);
  }

  const last = closedCandles[closedCandles.length - 1];
  const prev = closedCandles[closedCandles.length - 2];
  const atr = technical.volatility.atr14 ?? Math.max(last.high - last.low, last.close * 0.005);
  const relVol = technical.volume.relativeVolume ?? 0;
  const swingHigh = structure.recentSwingHigh?.price ?? null;
  const swingLow = structure.recentSwingLow?.price ?? null;
  const hasBos = structure.events.some((e) => e.type === 'BOS');

  if (!hasBos) {
    failedConditions.push('No confirmed Break of Structure (BOS) on completed candles');
  } else {
    passedConditions.push('Confirmed Break of Structure (BOS) detected');
  }

  // Strictly requires CLOSED candle beyond level (prev.close) + retest hold (last.close) — wick-only never qualifies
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
    failedConditions.push('Completed candle did not confirm retest hold of broken structure level (close beyond level required)');
  } else {
    passedConditions.push(`BOS + completed-candle retest hold confirmed (${longRetest ? 'LONG' : 'SHORT'})`);
  }

  // Candle directional evidence
  if (longRetest && last.close < last.open) {
    failedConditions.push('Retest candle closed bearish instead of holding bullish reclaim');
  } else if (shortRetest && last.close > last.open) {
    failedConditions.push('Retest candle closed bullish instead of confirming bearish rejection');
  } else if (longRetest || shortRetest) {
    passedConditions.push('Retest candle directional close confirms breakout hold');
  }

  if (relVol < minRelVol) {
    failedConditions.push(`Relative volume (${relVol.toFixed(2)}x) below breakout minimum (${minRelVol.toFixed(2)}x)`);
  } else {
    passedConditions.push(`Confirming relative volume ${relVol.toFixed(2)}x`);
  }

  // Momentum alignment check (MACD histogram supports direction, NOT pullback RSI!)
  const macdHist = technical.momentum.macdHistogram ?? null;
  if (macdHist !== null && (longRetest || shortRetest)) {
    const macdAligned = longRetest ? macdHist >= 0 : macdHist <= 0;
    if (!macdAligned) {
      failedConditions.push(`MACD histogram (${macdHist.toFixed(4)}) opposes ${longRetest ? 'LONG' : 'SHORT'} breakout`);
    } else {
      passedConditions.push(`MACD histogram (${macdHist.toFixed(4)}) supports breakout momentum`);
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

  const isLong = longRetest;
  const dir: 'LONG' | 'SHORT' = isLong ? 'LONG' : 'SHORT';
  const entry = last.close;
  const level = isLong ? (swingHigh as number) : (swingLow as number);
  const stop = isLong ? Math.min(last.low, level - atr * 0.75) : Math.max(last.high, level + atr * 0.75);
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
    invalidationCondition: `${dir} close back inside broken structural level ${roundPrice(level)} / stop ${roundPrice(stop)}`,
    explanation: `Breakout & retest ${dir} confirmed on closed candle with volume and momentum alignment (no pullback RSI gate).`,
  };
}

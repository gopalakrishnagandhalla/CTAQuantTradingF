import type {
  LiquidityIntelligenceResult,
  MarketRegimeAssessment,
  MarketStructureResult,
  ModularStrategyEvaluation,
  OhlcvCandle,
  ReversalIntelligenceResult,
  SnapshotDataCompleteness,
  TechnicalAnalysisResult,
} from '../../../src/types/market.ts';

function roundPrice(v: number): number {
  return Number(v.toFixed(6));
}

/**
 * Strategy D — Liquidity Sweep Reversal.
 *
 * Strict rule: A sweep ALONE never triggers — requires reclaim/rejection close,
 * aligned CHOCH/BOS confirmation, and (when provided) respects the 3-stage
 * reversal intelligence lifecycle:
 *   REVERSAL_WARNING -> REVERSAL_CONFIRMED -> REVERSAL_ENTRY_QUALIFIED
 */
export function evaluateLiquiditySweepReversalStrategy(input: {
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  marketRegime: MarketRegimeAssessment | null;
  liquidityIntelligence: LiquidityIntelligenceResult | null;
  reversalIntelligence?: ReversalIntelligenceResult | null;
  requireEntryQualifiedStage?: boolean;
  minRiskReward?: number;
  dataCompleteness?: SnapshotDataCompleteness;
}): ModularStrategyEvaluation {
  const { closedCandles, technical, structure, marketRegime, liquidityIntelligence, reversalIntelligence } = input;
  const minRr = input.minRiskReward ?? 2.0;
  const latestBarTime = closedCandles.length > 0 ? closedCandles[closedCandles.length - 1].closeTime : null;
  const dataCompleteness: SnapshotDataCompleteness = input.dataCompleteness ?? 'PARTIAL_OHLCV_ONLY';

  const suitableRegimes: MarketRegimeAssessment['regime'][] = [
    'SIDEWAYS_RANGE',
    'TRANSITION_UNCERTAIN',
    'HIGH_VOLATILITY',
  ];

  const base = {
    strategyId: 'LIQUIDITY_SWEEP_REVERSAL' as const,
    strategyFamily: 'REVERSAL' as const,
    label: 'Liquidity Sweep Reversal (with Reclaim)',
    suitableRegimes,
    evidenceTimestamps: { latestClosedBarTime: latestBarTime },
    dataCompleteness,
    rsiPolicy: {
      mode: 'EXHAUSTION_CONFIRM' as const,
      threshold: 'Uses sweep/reclaim/CHOCH & 3-stage reversal evidence (not trend pullback RSI)',
      observedRsi: technical?.momentum.rsi14 ?? null,
    },
    reversalStage: reversalIntelligence?.stage ?? ('NONE' as const),
    signal_approved: false as const,
    execution_enabled: false as const,
  };

  const passedConditions: string[] = [];
  const failedConditions: string[] = [];
  const blockedConditions: string[] = [];

  if (!technical || !structure || !liquidityIntelligence || closedCandles.length < 20) {
    blockedConditions.push('Missing closed candles, indicators, structure, or liquidity intelligence');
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
  if (marketRegime) {
    if (regimeSuitable) {
      passedConditions.push(`Regime ${marketRegime.regime} compatible with sweep reversal`);
    } else {
      passedConditions.push(`Regime ${marketRegime.regime} evaluated cautiously for liquidity sweep reversal`);
    }
  }

  const last = closedCandles[closedCandles.length - 1];
  const atr = technical.volatility.atr14 ?? Math.max(last.high - last.low, last.close * 0.005);
  const sweeps = liquidityIntelligence.sweeps ?? [];
  const recentSweep = sweeps[sweeps.length - 1];

  if (!recentSweep) {
    failedConditions.push('No confirmed liquidity sweep event on completed candles');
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
      blockingReasons: failedConditions,
      passedConditions,
      failedConditions,
      blockedConditions,
      invalidationCondition: null,
      explanation: failedConditions[0],
    };
  }

  const isLong = recentSweep.side === 'SELL_SIDE';
  const dir: 'LONG' | 'SHORT' = isLong ? 'LONG' : 'SHORT';
  const bodySize = Math.abs(last.close - last.open);
  const candleRange = Math.max(last.high - last.low, 1e-9);
  const lowerWick = Math.min(last.open, last.close) - last.low;
  const upperWick = last.high - Math.max(last.open, last.close);
  const hasReclaimWick = isLong
    ? recentSweep.reclaimed && last.close > recentSweep.sweptLevel && lowerWick > bodySize * 0.8 && lowerWick / candleRange >= 0.35
    : recentSweep.reclaimed && last.close < recentSweep.sweptLevel && upperWick > bodySize * 0.8 && upperWick / candleRange >= 0.35;

  if (!hasReclaimWick) {
    failedConditions.push('Liquidity sweep detected without confirming reclaim close and rejection wick');
  } else {
    passedConditions.push(`Swept ${recentSweep.side} liquidity at ${roundPrice(recentSweep.sweptLevel)} with rejection reclaim`);
  }

  const hasChoch = structure.events.some(
    (e) =>
      (e.type === 'CHOCH' || e.type === 'BOS') &&
      ((isLong && e.direction === 'BULLISH') || (!isLong && e.direction === 'BEARISH'))
  );
  if (!hasChoch) {
    failedConditions.push('Sweep alone does not trigger reversal; awaiting aligned CHOCH/BOS confirmation');
  } else {
    passedConditions.push('Aligned CHOCH/BOS structure confirmation observed');
  }

  // Enforce 3-stage reversal intelligence when supplied
  if (reversalIntelligence && input.requireEntryQualifiedStage) {
    const stageOk =
      reversalIntelligence.stage === 'REVERSAL_ENTRY_QUALIFIED' &&
      reversalIntelligence.direction === dir;
    if (!stageOk) {
      failedConditions.push(
        `3-stage reversal intelligence at ${reversalIntelligence.stage} (${reversalIntelligence.direction}); requires REVERSAL_ENTRY_QUALIFIED for ${dir}`
      );
    } else {
      passedConditions.push(`3-stage reversal intelligence reached REVERSAL_ENTRY_QUALIFIED (${dir})`);
    }
  } else if (reversalIntelligence && reversalIntelligence.stage === 'REVERSAL_WARNING') {
    failedConditions.push('Reversal is only at REVERSAL_WARNING (Stage 1); awaiting REVERSAL_CONFIRMED / ENTRY_QUALIFIED');
  } else if (reversalIntelligence && reversalIntelligence.stage === 'REVERSAL_ENTRY_QUALIFIED') {
    passedConditions.push(`Reversal intelligence stage: ${reversalIntelligence.stage}`);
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
  const stop = isLong
    ? Math.min(last.low, recentSweep.wickExtreme) - atr * 0.25
    : Math.max(last.high, recentSweep.wickExtreme) + atr * 0.25;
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
    invalidationCondition: `${dir} wick/close beyond swept extreme ${roundPrice(stop)}`,
    explanation: `Liquidity sweep reversal ${dir} confirmed with reclaim, CHOCH/BOS, and reversal stage ${reversalIntelligence?.stage ?? 'NOT_PROVIDED'}.`,
  };
}

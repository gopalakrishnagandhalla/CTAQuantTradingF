import type {
  MarketRegimeType,
  MetaStrategySelectionResult,
  ModularStrategyEvaluation,
  StrategyOosPerformanceRecord,
} from '../../../src/types/market.ts';

/**
 * Regime-Based Meta-Strategy Selector (Phase 6).
 *
 * Strictly evidence-driven: selects among triggered modular strategies EXCLUSIVELY
 * using historical out-of-sample (OOS) expectancy and minimum sample-size gates.
 * Never fabricates AI confidence scores or selects an unvalidated strategy.
 */
export function selectMetaStrategy(params: {
  regime: MarketRegimeType;
  evaluations: ModularStrategyEvaluation[];
  oosRecords: StrategyOosPerformanceRecord[];
  minRequiredOosTrades?: number;
}): MetaStrategySelectionResult {
  const minRequiredOosTrades = Math.max(5, Math.round(params.minRequiredOosTrades ?? 20));
  const rationale: string[] = [];

  const lookupOos = (strategyId: ModularStrategyEvaluation['strategyId']): StrategyOosPerformanceRecord | null => {
    const exact = params.oosRecords.find((r) => r.strategyId === strategyId && r.regime === params.regime);
    if (exact && exact.oosTradeCount >= minRequiredOosTrades) return exact;
    const all = params.oosRecords.find((r) => r.strategyId === strategyId && r.regime === 'ALL');
    return exact ?? all ?? null;
  };

  let bestEval: ModularStrategyEvaluation | null = null;
  let bestMetrics: StrategyOosPerformanceRecord | null = null;

  const candidatesEvaluated = params.evaluations.map((ev) => {
    const eligibleByRegime = ev.suitableRegimes.includes(params.regime);
    const oos = lookupOos(ev.strategyId);
    const oosTradeCount = oos?.oosTradeCount ?? 0;
    const oosNetExpectancyR = oos?.oosNetExpectancyR ?? null;
    const eligibleByOosSample = oosTradeCount >= minRequiredOosTrades;

    let rejectionReason: string | null = null;
    if (!eligibleByRegime) {
      rejectionReason = `Strategy ${ev.strategyId} not suited for regime ${params.regime}`;
    } else if (!ev.triggered) {
      rejectionReason = ev.blockingReasons[0] ?? 'Strategy trigger conditions not met';
    } else if (!eligibleByOosSample) {
      rejectionReason = `Insufficient OOS sample (${oosTradeCount}/${minRequiredOosTrades} trades required)`;
    } else if (oosNetExpectancyR === null || !Number.isFinite(oosNetExpectancyR) || oosNetExpectancyR <= 0) {
      rejectionReason = `Non-positive or non-finite historical OOS net expectancy (${oosNetExpectancyR ?? 'N/A'}R)`;
    } else if (oos) {
      if (!bestMetrics || oosNetExpectancyR > (bestMetrics.oosNetExpectancyR ?? -Infinity)) {
        bestEval = ev;
        bestMetrics = oos;
      }
    }

    return {
      strategyId: ev.strategyId,
      triggered: ev.triggered,
      direction: ev.direction,
      eligibleByRegime,
      eligibleByOosSample,
      oosTradeCount,
      oosNetExpectancyR,
      rejectionReason,
    };
  });

  const selectedEval = bestEval as ModularStrategyEvaluation | null;
  const selectedMetrics = bestMetrics as StrategyOosPerformanceRecord | null;
  if (selectedEval && selectedMetrics) {
    rationale.push(
      `Selected ${selectedEval.strategyId} for ${params.regime} based strictly on positive historical OOS expectancy (${selectedMetrics.oosNetExpectancyR}R across ${selectedMetrics.oosTradeCount} OOS trades).`
    );
    return {
      selectedStrategyId: selectedEval.strategyId,
      regime: params.regime,
      selectionBasis: 'OOS_EXPECTANCY',
      minRequiredOosTrades,
      selectedMetrics,
      candidatesEvaluated,
      rationale,
      signal_approved: false,
      execution_enabled: false,
    };
  }

  rationale.push(
    `No strategy satisfied regime compatibility, trigger confirmation, minimum OOS sample (${minRequiredOosTrades} trades), and positive OOS expectancy for ${params.regime}.`
  );
  return {
    selectedStrategyId: null,
    regime: params.regime,
    selectionBasis: 'NO_ELIGIBLE_STRATEGY',
    minRequiredOosTrades,
    selectedMetrics: null,
    candidatesEvaluated,
    rationale,
    signal_approved: false,
    execution_enabled: false,
  };
}

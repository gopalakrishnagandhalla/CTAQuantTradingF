import type {
  LiquidityIntelligenceResult,
  MarketRegimeAssessment,
  MarketStructureResult,
  ModularStrategyEvaluation,
  ModularStrategyId,
  MtfConfirmationResult,
  OhlcvCandle,
  ReversalIntelligenceResult,
  SnapshotDataCompleteness,
  StrategyCoordinationResult,
  StrategyOosPerformanceRecord,
  TechnicalAnalysisResult,
} from '../../../src/types/market.ts';
import { evaluateBreakoutRetestStrategy } from './breakoutRetest.ts';
import { evaluateLiquiditySweepReversalStrategy } from './liquiditySweepReversal.ts';
import { evaluateMeanReversionStrategy } from './meanReversion.ts';
import { selectMetaStrategy } from './metaStrategySelector.ts';
import { evaluatePullbackStrategy } from './pullback.ts';
import { evaluateTrendContinuationStrategy } from './trendContinuation.ts';

/**
 * @deprecated Phase 4 audit: this hard-coded ranking has no validated OOS
 * statistical basis (e.g. LIQUIDITY_SWEEP_REVERSAL underperformed
 * TREND_CONTINUATION in Phase 3B historical tests). Retained ONLY for explicit
 * opt-in `selectionPolicy: 'DOCUMENTED_PRIORITY'`. The default policy is
 * `FAIL_CLOSED_WITHOUT_OOS`.
 */
export const STRATEGY_SELECTION_PRIORITY: Record<ModularStrategyId, number> = {
  LIQUIDITY_SWEEP_REVERSAL: 1,
  BREAKOUT_RETEST: 2,
  PULLBACK: 3,
  TREND_CONTINUATION: 4,
  MEAN_REVERSION: 5,
};

export interface StrategyCoordinatorInput {
  assetId?: string;
  timeframe?: string;
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  marketRegime: MarketRegimeAssessment | null;
  liquidityIntelligence?: LiquidityIntelligenceResult | null;
  reversalIntelligence?: ReversalIntelligenceResult | null;
  mtf?: MtfConfirmationResult | null;
  oosRecords?: StrategyOosPerformanceRecord[];
  minRequiredOosTrades?: number;
  minRiskReward?: number;
  meanReversionMinRr?: number;
  minAdx?: number;
  minRelativeVolume?: number;
  requireEmaSlope?: boolean;
  rsiLongMaxExclusive?: number;
  rsiShortMinExclusive?: number;
  enabledStrategies?: ModularStrategyId[];
  recentEventKeys?: Set<string>;
  dataCompleteness?: SnapshotDataCompleteness;
  /**
   * How to arbitrate when 2+ same-direction strategies qualify without sufficient OOS records.
   * Defaults to 'FAIL_CLOSED_WITHOUT_OOS' (Phase 4 safety default).
   */
  selectionPolicy?: 'FAIL_CLOSED_WITHOUT_OOS' | 'DOCUMENTED_PRIORITY';
}

/**
 * Central Strategy Coordinator (Phase 3B).
 *
 * Evaluates each strategy independently against its own coherent philosophy,
 * applies regime compatibility, fails closed on conflicting LONG vs SHORT
 * signals, suppresses duplicate event keys, and selects at most one winning
 * strategy using documented deterministic rules (never summed scores).
 */
export function coordinateStrategies(input: StrategyCoordinatorInput): StrategyCoordinationResult {
  const enabled = new Set<ModularStrategyId>(
    input.enabledStrategies ?? [
      'TREND_CONTINUATION',
      'BREAKOUT_RETEST',
      'PULLBACK',
      'LIQUIDITY_SWEEP_REVERSAL',
      'MEAN_REVERSION',
    ]
  );

  const evaluations: ModularStrategyEvaluation[] = [];

  if (enabled.has('TREND_CONTINUATION')) {
    evaluations.push(
      evaluateTrendContinuationStrategy({
        closedCandles: input.closedCandles,
        technical: input.technical,
        structure: input.structure,
        marketRegime: input.marketRegime,
        liquidityIntelligence: input.liquidityIntelligence,
        mtf: input.mtf,
        minRiskReward: input.minRiskReward,
        minAdx: input.minAdx,
        requireEmaSlope: input.requireEmaSlope,
        dataCompleteness: input.dataCompleteness,
      })
    );
  }

  if (enabled.has('BREAKOUT_RETEST')) {
    evaluations.push(
      evaluateBreakoutRetestStrategy({
        closedCandles: input.closedCandles,
        technical: input.technical,
        structure: input.structure,
        marketRegime: input.marketRegime,
        mtf: input.mtf,
        minRiskReward: input.minRiskReward,
        minRelativeVolume: input.minRelativeVolume,
        dataCompleteness: input.dataCompleteness,
      })
    );
  }

  if (enabled.has('PULLBACK')) {
    evaluations.push(
      evaluatePullbackStrategy({
        closedCandles: input.closedCandles,
        technical: input.technical,
        structure: input.structure,
        marketRegime: input.marketRegime,
        mtf: input.mtf,
        rsiLongMaxExclusive: input.rsiLongMaxExclusive,
        rsiShortMinExclusive: input.rsiShortMinExclusive,
        minRiskReward: input.minRiskReward,
        dataCompleteness: input.dataCompleteness,
      })
    );
  }

  if (enabled.has('LIQUIDITY_SWEEP_REVERSAL')) {
    evaluations.push(
      evaluateLiquiditySweepReversalStrategy({
        closedCandles: input.closedCandles,
        technical: input.technical,
        structure: input.structure,
        marketRegime: input.marketRegime,
        liquidityIntelligence: input.liquidityIntelligence ?? null,
        reversalIntelligence: input.reversalIntelligence ?? null,
        dataCompleteness: input.dataCompleteness,
        minRiskReward: input.minRiskReward,
      })
    );
  }

  if (enabled.has('MEAN_REVERSION')) {
    evaluations.push(
      evaluateMeanReversionStrategy({
        closedCandles: input.closedCandles,
        technical: input.technical,
        marketRegime: input.marketRegime,
        minRiskReward: input.meanReversionMinRr ?? 1.5,
        dataCompleteness: input.dataCompleteness,
      })
    );
  }

  const eligible = evaluations.filter(
    (e) =>
      e.triggered &&
      (e.direction === 'LONG' || e.direction === 'SHORT') &&
      (e.regimeSuitable !== false)
  );

  if (eligible.length === 0) {
    return {
      status: 'NO_VALID_SIGNAL',
      selectedStrategyId: null,
      selectedEvaluation: null,
      candidateDirection: 'NONE',
      alternativeEligibleStrategies: [],
      selectionBasis: 'NONE',
      conflictingDirections: false,
      duplicateSuppressed: false,
      eventDedupeKey: null,
      evaluations,
      rationale: ['No independent strategy satisfied its own entry and regime criteria.'],
      signal_approved: false,
      execution_enabled: false,
    };
  }

  const hasLong = eligible.some((e) => e.direction === 'LONG');
  const hasShort = eligible.some((e) => e.direction === 'SHORT');

  if (hasLong && hasShort) {
    const longIds = eligible.filter((e) => e.direction === 'LONG').map((e) => e.strategyId);
    const shortIds = eligible.filter((e) => e.direction === 'SHORT').map((e) => e.strategyId);
    return {
      status: 'AMBIGUOUS_CONFLICT',
      selectedStrategyId: null,
      selectedEvaluation: null,
      candidateDirection: 'NONE',
      alternativeEligibleStrategies: eligible.map((e) => e.strategyId),
      selectionBasis: 'CONFLICT_FAIL_CLOSED',
      conflictingDirections: true,
      duplicateSuppressed: false,
      eventDedupeKey: null,
      evaluations,
      rationale: [
        `Conflicting directional strategies qualified simultaneously (LONG: ${longIds.join(', ')} vs SHORT: ${shortIds.join(', ')}) — failed closed as AMBIGUOUS_CONFLICT.`,
      ],
      signal_approved: false,
      execution_enabled: false,
    };
  }

  const latestBarTime =
    input.closedCandles.length > 0 ? input.closedCandles[input.closedCandles.length - 1].closeTime : 0;
  const direction = eligible[0].direction as 'LONG' | 'SHORT';
  const eventDedupeKey = `${input.assetId ?? 'UNKNOWN'}:${input.timeframe ?? 'TF'}:${direction}:${latestBarTime}`;

  if (input.recentEventKeys && input.recentEventKeys.has(eventDedupeKey)) {
    return {
      status: 'UNCONFIRMED',
      selectedStrategyId: null,
      selectedEvaluation: null,
      candidateDirection: 'NONE',
      alternativeEligibleStrategies: eligible.map((e) => e.strategyId),
      selectionBasis: 'NONE',
      conflictingDirections: false,
      duplicateSuppressed: true,
      eventDedupeKey,
      evaluations,
      rationale: [`Duplicate event suppressed for key ${eventDedupeKey}.`],
      signal_approved: false,
      execution_enabled: false,
    };
  }

  let selected: ModularStrategyEvaluation;
  let selectionBasis: StrategyCoordinationResult['selectionBasis'];
  const rationale: string[] = [];

  if (eligible.length === 1) {
    selected = eligible[0];
    selectionBasis = 'SINGLE_ELIGIBLE';
    rationale.push(`Single eligible strategy selected: ${selected.strategyId} (${direction}).`);
  } else {
    // Attempt OOS-expectancy selection first when real OOS records are supplied
    let oosSelected: ModularStrategyEvaluation | null = null;
    if (input.oosRecords && input.oosRecords.length > 0 && input.marketRegime) {
      const meta = selectMetaStrategy({
        regime: input.marketRegime.regime,
        evaluations: eligible,
        oosRecords: input.oosRecords,
        minRequiredOosTrades: input.minRequiredOosTrades,
      });
      if (meta.selectedStrategyId) {
        oosSelected = eligible.find((e) => e.strategyId === meta.selectedStrategyId) ?? null;
      }
    }

    if (oosSelected) {
      selected = oosSelected;
      selectionBasis = 'OOS_EXPECTANCY';
      rationale.push(`Selected ${selected.strategyId} among ${eligible.length} eligible strategies using OOS expectancy.`);
    } else if ((input.selectionPolicy ?? 'FAIL_CLOSED_WITHOUT_OOS') === 'FAIL_CLOSED_WITHOUT_OOS') {
      return {
        status: 'UNCONFIRMED',
        selectedStrategyId: null,
        selectedEvaluation: null,
        candidateDirection: 'NONE',
        alternativeEligibleStrategies: eligible.map((e) => e.strategyId),
        selectionBasis: 'AMBIGUOUS_MULTI_STRATEGY_NO_OOS',
        conflictingDirections: false,
        duplicateSuppressed: false,
        eventDedupeKey,
        evaluations,
        rationale: [
          `Multiple same-direction strategies qualified (${eligible.map((e) => e.strategyId).join(', ')}) for ${direction} with insufficient OOS expectancy evidence — failed closed as AMBIGUOUS_MULTI_STRATEGY_NO_OOS.`,
        ],
        signal_approved: false,
        execution_enabled: false,
      };
    } else {
      const ranked = [...eligible].sort((a, b) => {
        const pa = STRATEGY_SELECTION_PRIORITY[a.strategyId] ?? 99;
        const pb = STRATEGY_SELECTION_PRIORITY[b.strategyId] ?? 99;
        if (pa !== pb) return pa - pb;
        const ra = a.riskRewardRatio ?? 0;
        const rb = b.riskRewardRatio ?? 0;
        if (rb !== ra) return rb - ra;
        return a.strategyId.localeCompare(b.strategyId);
      });
      selected = ranked[0];
      selectionBasis = 'DETERMINISTIC_PRIORITY_AND_RR';
      rationale.push(
        `Selected ${selected.strategyId} via explicit opt-in deprecated priority fallback (${eligible.length} strategies qualified for ${direction}; no validated OOS winner).`
      );
    }
  }

  const alternativeEligibleStrategies = eligible
    .filter((e) => e.strategyId !== selected.strategyId)
    .map((e) => e.strategyId);

  return {
    status: 'SELECTED',
    selectedStrategyId: selected.strategyId,
    selectedEvaluation: selected,
    candidateDirection: direction,
    alternativeEligibleStrategies,
    selectionBasis,
    conflictingDirections: false,
    duplicateSuppressed: false,
    eventDedupeKey,
    evaluations,
    rationale,
    signal_approved: false,
    execution_enabled: false,
  };
}

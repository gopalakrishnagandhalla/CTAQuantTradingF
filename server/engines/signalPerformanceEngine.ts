import type {
  AutomatedSignalPerformanceReport,
  AutomatedSignalPerformanceSummary,
  CandidateProfileTag,
  ExchangeId,
  PrimaryTimeframe,
  PublishedResearchSignal,
  SignalLifecycleState,
  SignalPerformanceGroupRow,
} from '../../src/types/market.ts';
import {
  isActiveSignalState,
  listPublishedSignals,
  PRE_ENTRY_SIGNAL_STATES,
} from '../storage/signalPublicationStore.ts';

export interface SignalPerformanceFilters {
  profile?: CandidateProfileTag;
  direction?: 'LONG' | 'SHORT';
  timeframe?: PrimaryTimeframe;
  exchange?: ExchangeId;
}

const ALL_LIFECYCLE_STATES: SignalLifecycleState[] = [
  'PUBLISHED',
  'PENDING_ENTRY',
  'ACTIVE_MONITORING',
  'TARGET_1_OBSERVED',
  'TARGET_2_OBSERVED',
  'TARGET_3_OBSERVED',
  'STOP_LOSS_OBSERVED',
  'INVALIDATED',
  'EXPIRED',
  'AMBIGUOUS',
  'CLOSED',
];

const METHODOLOGY_NOTE =
  'Computed strictly from persisted Automated Research Signals (data/published-signals.json). Never blended with manual scanner counts, paper-trading ledger P&L, or historical backtests. Pre-entry EXPIRED/INVALIDATED, same-candle AMBIGUOUS, and MANUAL_CLOSED signals are tracked separately and excluded from decisive target-vs-stop resolution rates. Conservative R-multiples use deterministic equal-thirds target scaling (1/3 T1, 1/3 T2, 1/3 T3, -1R on stopped portions) for research benchmarking only.';

function round2(v: number): number {
  return Number(v.toFixed(2));
}

function meanOrNull(values: number[]): number | null {
  if (values.length === 0) return null;
  const sum = values.reduce((acc, n) => acc + n, 0);
  return round2(sum / values.length);
}

function isSignalTriggered(sig: PublishedResearchSignal): boolean {
  if (sig.entryObservedAt) return true;
  if (
    sig.state === 'ACTIVE_MONITORING' ||
    sig.state === 'TARGET_1_OBSERVED' ||
    sig.state === 'TARGET_2_OBSERVED' ||
    sig.state === 'TARGET_3_OBSERVED' ||
    sig.state === 'STOP_LOSS_OBSERVED'
  ) {
    return true;
  }
  return sig.stateHistory.some(
    (h) =>
      h.toState === 'ACTIVE_MONITORING' ||
      h.toState === 'TARGET_1_OBSERVED' ||
      h.toState === 'TARGET_2_OBSERVED' ||
      h.toState === 'TARGET_3_OBSERVED' ||
      h.toState === 'STOP_LOSS_OBSERVED'
  );
}

function getTargetsObserved(sig: PublishedResearchSignal): Set<'T1' | 'T2' | 'T3'> {
  const set = new Set<'T1' | 'T2' | 'T3'>(sig.targetsObserved ?? []);
  if (sig.state === 'TARGET_1_OBSERVED' || sig.resolvedOutcome === 'TARGET_1_PARTIAL_STOP') {
    set.add('T1');
  } else if (sig.state === 'TARGET_2_OBSERVED' || sig.resolvedOutcome === 'TARGET_2_PARTIAL_STOP') {
    set.add('T1');
    set.add('T2');
  } else if (sig.state === 'TARGET_3_OBSERVED' || sig.resolvedOutcome === 'TARGET_3') {
    set.add('T1');
    set.add('T2');
    set.add('T3');
  }
  return set;
}

function resolveEffectiveOutcome(sig: PublishedResearchSignal): PublishedResearchSignal['resolvedOutcome'] {
  if (sig.resolvedOutcome) return sig.resolvedOutcome;
  if (sig.state === 'TARGET_3_OBSERVED') return 'TARGET_3';
  if (sig.state === 'STOP_LOSS_OBSERVED') {
    const obs = getTargetsObserved(sig);
    if (obs.has('T2')) return 'TARGET_2_PARTIAL_STOP';
    if (obs.has('T1')) return 'TARGET_1_PARTIAL_STOP';
    return 'STOP_LOSS';
  }
  if (sig.state === 'INVALIDATED') return 'INVALIDATED';
  if (sig.state === 'EXPIRED') return 'EXPIRED';
  if (sig.state === 'AMBIGUOUS') return 'AMBIGUOUS';
  if (sig.state === 'CLOSED') return 'MANUAL_CLOSED';
  return null;
}

/**
 * Computes conservative equal-thirds research R-multiple for cleanly resolved decisive outcomes.
 * Returns null for active, pre-entry (EXPIRED/INVALIDATED), AMBIGUOUS, or MANUAL_CLOSED signals.
 */
export function computeConservativeOutcomeR(sig: PublishedResearchSignal): number | null {
  const outcome = resolveEffectiveOutcome(sig);
  if (
    outcome !== 'TARGET_3' &&
    outcome !== 'TARGET_2_PARTIAL_STOP' &&
    outcome !== 'TARGET_1_PARTIAL_STOP' &&
    outcome !== 'STOP_LOSS'
  ) {
    return null;
  }

  if (outcome === 'STOP_LOSS') return -1.0;

  const r1 = sig.targets.find((t) => t.level === 'T1')?.rrMultiple ?? 1.0;
  const r2 = sig.targets.find((t) => t.level === 'T2')?.rrMultiple ?? 2.0;
  const r3 = sig.targets.find((t) => t.level === 'T3')?.rrMultiple ?? Math.max(sig.riskRewardRatio, 2.0);

  if (outcome === 'TARGET_3') {
    return round2((r1 + r2 + r3) / 3);
  }
  if (outcome === 'TARGET_2_PARTIAL_STOP') {
    return round2((r1 + r2 - 1.0) / 3);
  }
  // TARGET_1_PARTIAL_STOP: 1/3 booked at T1, 2/3 stopped at -1R
  return round2((r1 - 2.0) / 3);
}

/**
 * Computes Maximum Favorable Excursion (MFE) and Maximum Adverse Excursion (MAE) in R-multiples
 * for triggered signals with observed high/low prices.
 */
export function computeSignalExcursionR(
  sig: PublishedResearchSignal
): { mfeR: number | null; maeR: number | null } {
  if (!isSignalTriggered(sig)) return { mfeR: null, maeR: null };
  const entry = sig.entryObservedPrice ?? sig.referenceEntry;
  const risk = Math.abs(entry - sig.stopLossReference);
  if (!Number.isFinite(entry) || !Number.isFinite(risk) || risk <= 0) {
    return { mfeR: null, maeR: null };
  }

  const high = sig.highestObservedPrice;
  const low = sig.lowestObservedPrice;
  if (sig.direction === 'LONG') {
    const mfeR = typeof high === 'number' && Number.isFinite(high) ? round2(Math.max(0, (high - entry) / risk)) : null;
    const maeR = typeof low === 'number' && Number.isFinite(low) ? round2(Math.max(0, (entry - low) / risk)) : null;
    return { mfeR, maeR };
  }

  const mfeR = typeof low === 'number' && Number.isFinite(low) ? round2(Math.max(0, (entry - low) / risk)) : null;
  const maeR = typeof high === 'number' && Number.isFinite(high) ? round2(Math.max(0, (high - entry) / risk)) : null;
  return { mfeR, maeR };
}

function summarizeGroup(key: string, signals: PublishedResearchSignal[]): SignalPerformanceGroupRow {
  let triggeredCount = 0;
  let activeCount = 0;
  let target3Count = 0;
  let target2PartialStopCount = 0;
  let target1PartialStopCount = 0;
  let pureStopLossCount = 0;
  let ambiguousCount = 0;
  let expiredCount = 0;
  let invalidatedCount = 0;
  let manualClosedCount = 0;
  let t1ObservedCount = 0;
  let t2ObservedCount = 0;
  let t3ObservedCount = 0;

  const conservativeRValues: number[] = [];
  const mfeValues: number[] = [];
  const maeValues: number[] = [];

  for (const sig of signals) {
    if (isActiveSignalState(sig.state)) activeCount += 1;
    const triggered = isSignalTriggered(sig);
    if (triggered) triggeredCount += 1;

    const obs = getTargetsObserved(sig);
    if (obs.has('T1')) t1ObservedCount += 1;
    if (obs.has('T2')) t2ObservedCount += 1;
    if (obs.has('T3')) t3ObservedCount += 1;

    const outcome = resolveEffectiveOutcome(sig);
    if (outcome === 'TARGET_3') target3Count += 1;
    else if (outcome === 'TARGET_2_PARTIAL_STOP') target2PartialStopCount += 1;
    else if (outcome === 'TARGET_1_PARTIAL_STOP') target1PartialStopCount += 1;
    else if (outcome === 'STOP_LOSS') pureStopLossCount += 1;
    else if (outcome === 'AMBIGUOUS') ambiguousCount += 1;
    else if (outcome === 'EXPIRED') expiredCount += 1;
    else if (outcome === 'INVALIDATED') invalidatedCount += 1;
    else if (outcome === 'MANUAL_CLOSED') manualClosedCount += 1;

    const r = computeConservativeOutcomeR(sig);
    if (r !== null) conservativeRValues.push(r);

    const exc = computeSignalExcursionR(sig);
    if (exc.mfeR !== null) mfeValues.push(exc.mfeR);
    if (exc.maeR !== null) maeValues.push(exc.maeR);
  }

  const resolvedDecisiveCount =
    target3Count + target2PartialStopCount + target1PartialStopCount + pureStopLossCount;
  const positiveTargetResolutions =
    target3Count + target2PartialStopCount + target1PartialStopCount;

  return {
    key,
    totalPublished: signals.length,
    triggeredCount,
    activeCount,
    resolvedDecisiveCount,
    target3Count,
    target2PartialStopCount,
    target1PartialStopCount,
    pureStopLossCount,
    ambiguousCount,
    expiredCount,
    invalidatedCount,
    manualClosedCount,
    t1ObservedCount,
    t2ObservedCount,
    t3ObservedCount,
    targetReachedBeforeStopPct:
      resolvedDecisiveCount > 0 ? round2((positiveTargetResolutions / resolvedDecisiveCount) * 100) : null,
    avgConservativeR: meanOrNull(conservativeRValues),
    avgMfeR: meanOrNull(mfeValues),
    avgMaeR: meanOrNull(maeValues),
  };
}

function groupByKey(
  signals: PublishedResearchSignal[],
  extractKeys: (sig: PublishedResearchSignal) => string[]
): SignalPerformanceGroupRow[] {
  const buckets = new Map<string, PublishedResearchSignal[]>();
  for (const sig of signals) {
    const keys = extractKeys(sig);
    for (const k of keys) {
      const list = buckets.get(k) ?? [];
      list.push(sig);
      buckets.set(k, list);
    }
  }
  return Array.from(buckets.entries())
    .map(([key, list]) => summarizeGroup(key, list))
    .sort((a, b) => b.totalPublished - a.totalPublished || a.key.localeCompare(b.key));
}

/**
 * Pure deterministic performance calculator over a list of PublishedResearchSignal records.
 * Strictly segregated from scanner, paper-trading, and backtesting analytics.
 */
export function computeAutomatedSignalPerformance(
  allSignals: PublishedResearchSignal[],
  filters?: SignalPerformanceFilters,
  nowMs = Date.now()
): AutomatedSignalPerformanceReport {
  const filtered = allSignals.filter((sig) => {
    if (filters?.profile && !sig.profiles.includes(filters.profile)) return false;
    if (filters?.direction && sig.direction !== filters.direction) return false;
    if (filters?.timeframe && sig.timeframe !== filters.timeframe) return false;
    if (filters?.exchange && sig.preferredExchange !== filters.exchange) return false;
    return true;
  });

  const byState = Object.fromEntries(
    ALL_LIFECYCLE_STATES.map((st) => [st, 0])
  ) as Record<SignalLifecycleState, number>;

  let preEntryWaitingCount = 0;
  const conservativeRValues: number[] = [];
  const plannedRRValues: number[] = [];
  const spreadValues: number[] = [];
  const slippageValues: number[] = [];
  const fundingValues: number[] = [];

  for (const sig of filtered) {
    if (byState[sig.state] !== undefined) byState[sig.state] += 1;
    if (PRE_ENTRY_SIGNAL_STATES.has(sig.state)) preEntryWaitingCount += 1;

    const r = computeConservativeOutcomeR(sig);
    if (r !== null) conservativeRValues.push(r);

    if (Number.isFinite(sig.riskRewardRatio)) plannedRRValues.push(sig.riskRewardRatio);
    if (typeof sig.spreadBps === 'number' && Number.isFinite(sig.spreadBps)) {
      spreadValues.push(sig.spreadBps);
    }
    if (typeof sig.estimatedSlippageBps === 'number' && Number.isFinite(sig.estimatedSlippageBps)) {
      slippageValues.push(sig.estimatedSlippageBps);
    }
    if (typeof sig.adverseFundingCostBps === 'number' && Number.isFinite(sig.adverseFundingCostBps)) {
      fundingValues.push(sig.adverseFundingCostBps);
    }
  }

  const root = summarizeGroup('ALL', filtered);
  const grossPosR = conservativeRValues.filter((v) => v > 0).reduce((s, v) => s + v, 0);
  const grossNegR = Math.abs(conservativeRValues.filter((v) => v < 0).reduce((s, v) => s + v, 0));

  const summary: AutomatedSignalPerformanceSummary = {
    totalPublished: root.totalPublished,
    activeCount: root.activeCount,
    preEntryWaitingCount,
    triggeredCount: root.triggeredCount,
    entryTriggerRatePct:
      root.totalPublished > 0 ? round2((root.triggeredCount / root.totalPublished) * 100) : null,
    resolvedDecisiveCount: root.resolvedDecisiveCount,
    target3Count: root.target3Count,
    target2PartialStopCount: root.target2PartialStopCount,
    target1PartialStopCount: root.target1PartialStopCount,
    pureStopLossCount: root.pureStopLossCount,
    ambiguousCount: root.ambiguousCount,
    expiredCount: root.expiredCount,
    invalidatedCount: root.invalidatedCount,
    manualClosedCount: root.manualClosedCount,
    t1ObservedCount: root.t1ObservedCount,
    t2ObservedCount: root.t2ObservedCount,
    t3ObservedCount: root.t3ObservedCount,
    t1HitRateOfTriggeredPct:
      root.triggeredCount > 0 ? round2((root.t1ObservedCount / root.triggeredCount) * 100) : null,
    t2HitRateOfTriggeredPct:
      root.triggeredCount > 0 ? round2((root.t2ObservedCount / root.triggeredCount) * 100) : null,
    t3HitRateOfTriggeredPct:
      root.triggeredCount > 0 ? round2((root.t3ObservedCount / root.triggeredCount) * 100) : null,
    targetReachedBeforeStopPct: root.targetReachedBeforeStopPct,
    pureStopLossRatePct:
      root.resolvedDecisiveCount > 0
        ? round2((root.pureStopLossCount / root.resolvedDecisiveCount) * 100)
        : null,
    ambiguousRateOfTriggeredPct:
      root.triggeredCount > 0 ? round2((root.ambiguousCount / root.triggeredCount) * 100) : null,
    totalConservativeR:
      conservativeRValues.length > 0
        ? round2(conservativeRValues.reduce((s, v) => s + v, 0))
        : null,
    avgConservativeR: root.avgConservativeR,
    profitFactorR: grossNegR > 0 ? round2(grossPosR / grossNegR) : null,
    avgPlannedRR: meanOrNull(plannedRRValues),
    avgMfeR: root.avgMfeR,
    avgMaeR: root.avgMaeR,
    avgSpreadBps: meanOrNull(spreadValues),
    avgSlippageBps: meanOrNull(slippageValues),
    avgAdverseFundingBps: meanOrNull(fundingValues),
  };

  return {
    datasetType: 'AUTOMATED_RESEARCH_SIGNALS_ONLY',
    segregatedFromPaperAndBacktest: true,
    methodologyNote: METHODOLOGY_NOTE,
    computedAt: new Date(nowMs).toISOString(),
    filtersApplied: {
      profile: filters?.profile ?? null,
      direction: filters?.direction ?? null,
      timeframe: filters?.timeframe ?? null,
      exchange: filters?.exchange ?? null,
    },
    summary,
    byState,
    byDirection: groupByKey(filtered, (s) => [s.direction]),
    byExchange: groupByKey(filtered, (s) => [s.preferredExchange.toUpperCase()]),
    byTimeframe: groupByKey(filtered, (s) => [s.timeframe]),
    byProfile: groupByKey(filtered, (s) => (s.profiles.length > 0 ? s.profiles : ['UNASSIGNED'])),
    signal_approved: false,
    execution_enabled: false,
  };
}

/**
 * Loads all persisted published signals (up to store cap) and computes segregated performance metrics.
 */
export function computeStoredSignalPerformance(
  filters?: SignalPerformanceFilters,
  nowMs = Date.now()
): AutomatedSignalPerformanceReport {
  const listed = listPublishedSignals({ limit: 200, nowMs });
  return computeAutomatedSignalPerformance(listed.signals, filters, nowMs);
}

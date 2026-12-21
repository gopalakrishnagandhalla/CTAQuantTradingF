import type {
  AutomatedSignalPerformanceReport,
  AutomatedSignalPerformanceSummary,
  CandidateProfileTag,
  ConditionPerformanceInsight,
  ExchangeId,
  PrimaryTimeframe,
  PublishedResearchSignal,
  SignalLifecycleState,
  SignalNotificationRecord,
  SignalPerformanceGroupRow,
  TelegramScorecardClosedEntry,
  TelegramScorecardEquityPoint,
  TelegramScorecardScope,
  TelegramSignalScorecardReport,
} from '../../src/types/market.ts';
import {
  isActiveSignalState,
  listPublishedSignals,
  PRE_ENTRY_SIGNAL_STATES,
} from '../storage/signalPublicationStore.ts';
import { isTelegramConfigured, resolveTelegramTarget } from './alerts.ts';
import { listSignalNotifications } from './signalNotifier.ts';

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

export const MIN_PERFORMANCE_SAMPLE_SIZE = 10;

const METHODOLOGY_NOTE =
  'Computed strictly from persisted Automated Research Signals (data/published-signals.json). Never blended with manual scanner counts, paper-trading ledger P&L, or historical backtests. Pre-entry EXPIRED/INVALIDATED, same-candle AMBIGUOUS, and MANUAL_CLOSED signals are tracked separately and excluded from decisive target-vs-stop resolution rates. Conservative R-multiples use deterministic equal-thirds target scaling (1/3 T1, 1/3 T2, 1/3 T3, -1R on stopped portions) for research benchmarking only. Cohorts with fewer than 10 decisive resolved signals are explicitly tagged INSUFFICIENT_SAMPLE.';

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
    sampleSufficiency:
      resolvedDecisiveCount >= MIN_PERFORMANCE_SAMPLE_SIZE ? 'SUFFICIENT' : 'INSUFFICIENT_SAMPLE',
    minRecommendedSample: MIN_PERFORMANCE_SAMPLE_SIZE,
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

  const byDirection = groupByKey(filtered, (s) => [s.direction]);
  const byExchange = groupByKey(filtered, (s) => [s.preferredExchange.toUpperCase()]);
  const byTimeframe = groupByKey(filtered, (s) => [s.timeframe]);
  const byProfile = groupByKey(filtered, (s) => (s.profiles.length > 0 ? s.profiles : ['UNASSIGNED']));
  const byRegime = groupByKey(filtered, (s) => [s.researchMeta?.marketRegime ?? 'UNCLASSIFIED']);
  const byHierarchicalRegime = groupByKey(filtered, (s) => [
    s.researchMeta?.hierarchicalRegimeDecision ??
      (s.researchMeta?.marketRegime ? `LEGACY_${s.researchMeta.marketRegime}` : 'UNCLASSIFIED'),
  ]);
  const byRegimePolicy = groupByKey(filtered, (s) => [
    s.researchMeta?.hierarchicalRegimePolicy ?? 'UNSPECIFIED',
  ]);
  const byHigherTimeframeAlignment = groupByKey(filtered, (s) => [
    s.researchMeta?.htfAlignment ?? 'UNCLASSIFIED',
  ]);
  const byEntryStrategy = groupByKey(filtered, (s) => [
    s.researchMeta?.entryStrategy ??
      (s.retestObserved ? 'BREAKOUT_RETEST' : 'STRUCTURE_CONTINUATION'),
  ]);
  const byCoinCapTier = groupByKey(filtered, (s) => {
    const tiers = s.profiles.filter(
      (p): p is CandidateProfileTag =>
        p === 'MAJOR_COINS' || p === 'MID_CAP' || p === 'MICRO_CAP' || p === 'SMALL_CAP_FUTURES'
    );
    return tiers.length > 0 ? tiers : ['UNCLASSIFIED'];
  });

  const allCandidates: Array<Omit<ConditionPerformanceInsight, 'rating'> & { score: number }> = [];
  const collectInsights = (
    dimension: ConditionPerformanceInsight['dimension'],
    rows: SignalPerformanceGroupRow[]
  ) => {
    for (const row of rows) {
      if (row.resolvedDecisiveCount < 1) continue;
      const avgR = row.avgConservativeR ?? 0;
      const hitPct = row.targetReachedBeforeStopPct ?? 0;
      const score = avgR * 100 + hitPct * 0.25;
      allCandidates.push({
        dimension,
        key: row.key,
        resolvedDecisiveCount: row.resolvedDecisiveCount,
        avgConservativeR: row.avgConservativeR,
        targetReachedBeforeStopPct: row.targetReachedBeforeStopPct,
        sampleSufficiency:
          row.resolvedDecisiveCount >= MIN_PERFORMANCE_SAMPLE_SIZE ? 'SUFFICIENT' : 'INSUFFICIENT_SAMPLE',
        minRecommendedSample: MIN_PERFORMANCE_SAMPLE_SIZE,
        score,
      });
    }
  };

  collectInsights('REGIME', byRegime);
  collectInsights('HTF_ALIGNMENT', byHigherTimeframeAlignment);
  collectInsights('REGIME_POLICY', byRegimePolicy);
  collectInsights('STRATEGY', byEntryStrategy);
  collectInsights('EXCHANGE', byExchange);
  collectInsights('TIMEFRAME', byTimeframe);
  collectInsights('DIRECTION', byDirection);
  collectInsights('COIN_TIER', byCoinCapTier);

  const strongestConditions: ConditionPerformanceInsight[] = [...allCandidates]
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.resolvedDecisiveCount - a.resolvedDecisiveCount ||
        a.key.localeCompare(b.key)
    )
    .slice(0, 5)
    .map(({ score: _s, ...item }) => ({ ...item, rating: 'STRONGEST' as const }));

  const weakestConditions: ConditionPerformanceInsight[] = [...allCandidates]
    .sort(
      (a, b) =>
        a.score - b.score ||
        b.resolvedDecisiveCount - a.resolvedDecisiveCount ||
        a.key.localeCompare(b.key)
    )
    .slice(0, 5)
    .map(({ score: _s, ...item }) => ({ ...item, rating: 'WEAKEST' as const }));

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
    byDirection,
    byExchange,
    byTimeframe,
    byProfile,
    byRegime,
    byHierarchicalRegime,
    byRegimePolicy,
    byHigherTimeframeAlignment,
    byEntryStrategy,
    byCoinCapTier,
    strongestConditions,
    weakestConditions,
    datasetIsolation: {
      optimizationScope: 'HISTORICAL_IN_SAMPLE_ONLY',
      validationScope: 'LIVE_PUBLISHED_AUTOMATED_SIGNALS_ONLY',
      sharedDatasetOptimizationBlocked: true,
      notes:
        'Live automated signal performance is computed strictly out-of-sample on persisted signals and is never recycled to optimize parameters on the same validation cohort.',
    },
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
  const listed = listPublishedSignals({ limit: 2000, nowMs });
  return computeAutomatedSignalPerformance(listed.signals, filters, nowMs);
}

export interface TelegramScorecardOptions extends SignalPerformanceFilters {
  scope?: TelegramScorecardScope;
  riskPerSignalUsdt?: number;
  nowMs?: number;
}

const SCORECARD_METHODOLOGY_NOTE =
  'Tracks cleanly closed decisive automated research targets (T3 full target, T2/T1 partial-target stops, and Stop-Loss) strictly isolated from paper trading and backtests. Pre-entry EXPIRED/INVALIDATED, same-candle AMBIGUOUS, and MANUAL_CLOSED records are excluded from Hit Rate, Avg Achieved R:R, and Total PnL. Realized R uses conservative equal-thirds scaling (1/3 T1, 1/3 T2, 1/3 T3, -1R on stopped portions); 1x PnL % equals Realized R × Stop Distance %; Benchmark USDT reflects a simulated fixed 1R risk unit for research comparison only (no live execution).';

/**
 * Pure deterministic Telegram Signal Performance Scorecard calculator.
 * Computes Hit Rate, Average Risk-to-Reward Achieved, Total PnL (R, 1x %, & simulated 1R benchmark USDT),
 * cumulative equity curve, and recent closed automated target ledger.
 */
export function computeTelegramSignalScorecard(
  allSignals: PublishedResearchSignal[],
  notifications: SignalNotificationRecord[],
  options?: TelegramScorecardOptions
): TelegramSignalScorecardReport {
  const nowMs = options?.nowMs ?? Date.now();
  const scope: TelegramScorecardScope = options?.scope ?? 'ALL_AUTOMATED';
  const rawRiskUnit = Number(options?.riskPerSignalUsdt ?? 100);
  const riskPerSignalUsdt =
    Number.isFinite(rawRiskUnit) && rawRiskUnit >= 10 && rawRiskUnit <= 100_000
      ? round2(rawRiskUnit)
      : 100;

  // Build set of signalIds that received a confirmed Telegram broadcast delivery
  const telegramDeliveredSignalIds = new Set<string>();
  for (const n of notifications) {
    if (
      n.signalId &&
      !n.isTest &&
      n.deliveryChannel === 'TELEGRAM' &&
      n.deliveryStatus === 'DELIVERED' &&
      (n.eventType === 'NEW_LONG_SIGNAL' || n.eventType === 'NEW_SHORT_SIGNAL')
    ) {
      telegramDeliveredSignalIds.add(n.signalId);
    }
  }

  const baseFiltered = allSignals.filter((sig) => {
    if (options?.profile && !sig.profiles.includes(options.profile)) return false;
    if (options?.direction && sig.direction !== options.direction) return false;
    if (options?.timeframe && sig.timeframe !== options.timeframe) return false;
    if (options?.exchange && sig.preferredExchange !== options.exchange) return false;
    return true;
  });

  const scopedSignals =
    scope === 'TELEGRAM_DELIVERED'
      ? baseFiltered.filter((sig) => telegramDeliveredSignalIds.has(sig.signalId))
      : baseFiltered;

  let activeSignals = 0;
  let target3Hits = 0;
  let target2PartialHits = 0;
  let target1PartialHits = 0;
  let pureStopLosses = 0;
  let ambiguous = 0;
  let expired = 0;
  let invalidated = 0;
  let manualClosed = 0;
  let telegramDeliveredSignalsCount = 0;
  let telegramDeliveredClosedCount = 0;

  const closedEntries: TelegramScorecardClosedEntry[] = [];

  for (const sig of scopedSignals) {
    const isTgDelivered = telegramDeliveredSignalIds.has(sig.signalId);
    if (isTgDelivered) telegramDeliveredSignalsCount += 1;
    if (isActiveSignalState(sig.state)) activeSignals += 1;

    const outcome = resolveEffectiveOutcome(sig);
    if (outcome === 'AMBIGUOUS') {
      ambiguous += 1;
      continue;
    }
    if (outcome === 'EXPIRED') {
      expired += 1;
      continue;
    }
    if (outcome === 'INVALIDATED') {
      invalidated += 1;
      continue;
    }
    if (outcome === 'MANUAL_CLOSED') {
      manualClosed += 1;
      continue;
    }
    if (
      outcome !== 'TARGET_3' &&
      outcome !== 'TARGET_2_PARTIAL_STOP' &&
      outcome !== 'TARGET_1_PARTIAL_STOP' &&
      outcome !== 'STOP_LOSS'
    ) {
      continue;
    }

    const realizedR = computeConservativeOutcomeR(sig);
    if (realizedR === null) continue;

    if (isTgDelivered) telegramDeliveredClosedCount += 1;

    const r1 = sig.targets.find((t) => t.level === 'T1')?.rrMultiple ?? 1.0;
    const r2 = sig.targets.find((t) => t.level === 'T2')?.rrMultiple ?? 2.0;
    const r3 = sig.targets.find((t) => t.level === 'T3')?.rrMultiple ?? Math.max(sig.riskRewardRatio, 2.0);

    let highestTargetHit: 'T3' | 'T2' | 'T1' | 'NONE' = 'NONE';
    let achievedTargetRR = 0;
    if (outcome === 'TARGET_3') {
      target3Hits += 1;
      highestTargetHit = 'T3';
      achievedTargetRR = round2(r3);
    } else if (outcome === 'TARGET_2_PARTIAL_STOP') {
      target2PartialHits += 1;
      highestTargetHit = 'T2';
      achievedTargetRR = round2(r2);
    } else if (outcome === 'TARGET_1_PARTIAL_STOP') {
      target1PartialHits += 1;
      highestTargetHit = 'T1';
      achievedTargetRR = round2(r1);
    } else {
      pureStopLosses += 1;
      highestTargetHit = 'NONE';
      achievedTargetRR = 0;
    }

    const stopPct = Number.isFinite(sig.stopDistancePct) && sig.stopDistancePct > 0 ? sig.stopDistancePct : 0;
    const realizedPnlPct = round2(realizedR * stopPct);
    const benchmarkPnlUsdt = round2(realizedR * riskPerSignalUsdt);
    const closedAt = sig.updatedAt ?? sig.lastMonitoredAt ?? sig.publishedAt;

    closedEntries.push({
      signalId: sig.signalId,
      canonicalAssetId: sig.canonicalAssetId,
      direction: sig.direction,
      timeframe: sig.timeframe,
      preferredExchange: sig.preferredExchange,
      preferredSymbol: sig.preferredSymbol,
      outcome,
      highestTargetHit,
      plannedRR: round2(sig.riskRewardRatio),
      achievedTargetRR,
      realizedR,
      realizedPnlPct,
      benchmarkPnlUsdt,
      stopDistancePct: round2(stopPct),
      telegramDelivered: isTgDelivered,
      publishedAt: sig.publishedAt,
      closedAt,
    });
  }

  // Chronological order (oldest -> newest) for cumulative equity curve
  const chronologicalClosed = [...closedEntries].sort(
    (a, b) => Date.parse(a.closedAt) - Date.parse(b.closedAt) || a.signalId.localeCompare(b.signalId)
  );

  let cumR = 0;
  let cumPct = 0;
  const equityCurve: TelegramScorecardEquityPoint[] = chronologicalClosed.map((entry, idx) => {
    cumR = round2(cumR + entry.realizedR);
    cumPct = round2(cumPct + entry.realizedPnlPct);
    return {
      index: idx + 1,
      signalId: entry.signalId,
      asset: entry.canonicalAssetId,
      closedAt: entry.closedAt,
      signalR: entry.realizedR,
      cumulativeR: cumR,
      cumulativePnlPct: cumPct,
      cumulativeBenchmarkUsdt: round2(cumR * riskPerSignalUsdt),
    };
  });

  const closedDecisiveTotal = closedEntries.length;
  const targetHitTotal = target3Hits + target2PartialHits + target1PartialHits;
  const netPositiveTotal = closedEntries.filter((e) => e.realizedR > 0).length;

  const realizedRValues = closedEntries.map((e) => e.realizedR);
  const targetHitAchievedRRValues = closedEntries
    .filter((e) => e.highestTargetHit !== 'NONE')
    .map((e) => e.achievedTargetRR);
  const plannedRRValues = closedEntries.map((e) => e.plannedRR);

  const grossProfitR =
    closedDecisiveTotal > 0
      ? round2(realizedRValues.filter((v) => v > 0).reduce((s, v) => s + v, 0))
      : null;
  const grossLossR =
    closedDecisiveTotal > 0
      ? round2(Math.abs(realizedRValues.filter((v) => v < 0).reduce((s, v) => s + v, 0)))
      : null;
  const totalPnlR =
    closedDecisiveTotal > 0
      ? round2(realizedRValues.reduce((s, v) => s + v, 0))
      : null;
  const totalPnlPct =
    closedDecisiveTotal > 0
      ? round2(closedEntries.reduce((s, e) => s + e.realizedPnlPct, 0))
      : null;
  const totalBenchmarkPnlUsdt =
    totalPnlR !== null ? round2(totalPnlR * riskPerSignalUsdt) : null;

  const tgTarget = resolveTelegramTarget();

  return {
    datasetType: 'TELEGRAM_AUTOMATED_SIGNAL_SCORECARD',
    segregatedFromPaperAndBacktest: true,
    scope,
    riskPerSignalUsdt,
    computedAt: new Date(nowMs).toISOString(),
    filtersApplied: {
      profile: options?.profile ?? null,
      direction: options?.direction ?? null,
      timeframe: options?.timeframe ?? null,
      exchange: options?.exchange ?? null,
    },
    telegramCoverage: {
      totalPublishedInScope: scopedSignals.length,
      telegramDeliveredSignalsCount,
      telegramDeliveredClosedCount,
      channelConfigured: isTelegramConfigured(),
      targetKind: tgTarget.kind,
    },
    headline: {
      hitRatePct:
        closedDecisiveTotal > 0 ? round2((targetHitTotal / closedDecisiveTotal) * 100) : null,
      netPositiveRatePct:
        closedDecisiveTotal > 0 ? round2((netPositiveTotal / closedDecisiveTotal) * 100) : null,
      fullT3RatePct:
        closedDecisiveTotal > 0 ? round2((target3Hits / closedDecisiveTotal) * 100) : null,
      stopLossRatePct:
        closedDecisiveTotal > 0 ? round2((pureStopLosses / closedDecisiveTotal) * 100) : null,
      avgAchievedTargetRR: meanOrNull(targetHitAchievedRRValues),
      avgRealizedR: meanOrNull(realizedRValues),
      avgPlannedRR: meanOrNull(plannedRRValues),
      totalPnlR,
      totalPnlPct,
      totalBenchmarkPnlUsdt,
      grossProfitR,
      grossLossR,
      profitFactorR:
        grossProfitR !== null && grossLossR !== null && grossLossR > 0
          ? round2(grossProfitR / grossLossR)
          : null,
      bestSignalR: realizedRValues.length > 0 ? round2(Math.max(...realizedRValues)) : null,
      worstSignalR: realizedRValues.length > 0 ? round2(Math.min(...realizedRValues)) : null,
    },
    counts: {
      totalSignals: scopedSignals.length,
      activeSignals,
      closedDecisiveTotal,
      targetHitTotal,
      target3Hits,
      target2PartialHits,
      target1PartialHits,
      pureStopLosses,
      excludedNonDecisive: ambiguous + expired + invalidated + manualClosed,
      ambiguous,
      expired,
      invalidated,
      manualClosed,
    },
    equityCurve,
    recentClosedSignals: [...chronologicalClosed].reverse().slice(0, 10),
    methodologyNote: SCORECARD_METHODOLOGY_NOTE,
    signal_approved: false,
    execution_enabled: false,
  };
}

/**
 * Loads persisted published signals + Telegram notification history and computes the live Scorecard.
 */
export function computeStoredTelegramSignalScorecard(
  options?: TelegramScorecardOptions
): TelegramSignalScorecardReport {
  const nowMs = options?.nowMs ?? Date.now();
  const listed = listPublishedSignals({ limit: 2000, nowMs });
  const notifRes = listSignalNotifications({ limit: 1000 });
  return computeTelegramSignalScorecard(listed.signals, notifRes.notifications, options);
}


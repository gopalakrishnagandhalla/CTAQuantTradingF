import type {
  CandidateProfileTag,
  ExchangeId,
  LossCauseBreakdownRow,
  PrimaryTimeframe,
  PublishedResearchSignal,
  SignalAuditDatasetValidationInfo,
  SignalAuditEntryTriggerStatus,
  SignalAuditOutcomeBucket,
  SignalAuditRecord,
  SignalLossCauseEvidence,
  SignalLossCauseLabel,
  SignalQualityAuditReport,
  SignalResolvedOutcome,
} from '../../src/types/market.ts';
import { loadAutoSignalConfig } from '../storage/signalConfigStore.ts';
import { listPublishedSignals, PRE_ENTRY_SIGNAL_STATES } from '../storage/signalPublicationStore.ts';
import {
  computeAutomatedSignalPerformance,
  computeConservativeOutcomeR,
  computeSignalExcursionR,
} from './signalPerformanceEngine.ts';

export const ALL_SIGNAL_LOSS_CAUSES: SignalLossCauseLabel[] = [
  'HIGHER_TIMEFRAME_CONFLICT',
  'REGIME_TRANSITION',
  'LATE_ENTRY',
  'FAILED_BREAKOUT',
  'FAILED_RETEST',
  'LIQUIDITY_REVERSAL',
  'HIGH_VOLATILITY',
  'POOR_LIQUIDITY',
  'EXCESSIVE_SLIPPAGE',
  'ADVERSE_FUNDING',
  'STRUCTURAL_INVALIDATION',
  'UNCLASSIFIED',
];

export interface SignalAuditThresholds {
  maxEntryDeviationPct: number;
  maxSpreadBps: number;
  maxSlippageBps: number;
  maxAdverseFundingBps: number;
  minVisibleDepthUsdt: number;
  highVolatilityAtrPct: number;
  highVolatilityBbWidthPct: number;
  highVolatilityStopDistancePct: number;
}

export const DEFAULT_AUDIT_THRESHOLDS: SignalAuditThresholds = {
  maxEntryDeviationPct: 0.75,
  maxSpreadBps: 8,
  maxSlippageBps: 10,
  maxAdverseFundingBps: 5,
  minVisibleDepthUsdt: 5000,
  highVolatilityAtrPct: 2.5,
  highVolatilityBbWidthPct: 8.5,
  highVolatilityStopDistancePct: 5.0,
};

export interface SignalAuditQueryOptions {
  outcomeBucket?: SignalAuditOutcomeBucket;
  lossCause?: SignalLossCauseLabel;
  profile?: CandidateProfileTag;
  direction?: 'LONG' | 'SHORT';
  timeframe?: PrimaryTimeframe;
  exchange?: ExchangeId;
  search?: string;
  limit?: number;
  /** Signal IDs used for in-sample optimization/tuning; strictly excluded from validation metrics. */
  optimizationSignalIds?: string[];
  /** Optional cutoff timestamp (ms): signals before this timestamp are treated as in-sample and excluded from validation. */
  holdoutAfterTimestampMs?: number;
  thresholds?: Partial<SignalAuditThresholds>;
  nowMs?: number;
}

const LOSS_CAUSE_CRITERIA: Record<SignalLossCauseLabel, string> = {
  HIGHER_TIMEFRAME_CONFLICT:
    'MTF status marked NOT_ALIGNED/BLOCKED, HTF alignment CONFLICTING_HTF, hierarchical regime BLOCKED, or 1H/4H directional trend opposes signal side.',
  REGIME_TRANSITION:
    '15m/1H/4H regime at generation was TRANSITION_UNCERTAIN or SIDEWAYS_RANGE, HTF was NEUTRAL_4H/NON_TRENDING_HTF, or state history recorded regime shift.',
  LATE_ENTRY:
    'Late-entry detector flagged, or planned/outside-zone entry deviation exceeded configured max entry deviation threshold.',
  FAILED_BREAKOUT:
    'Explicit failed-breakout telemetry or BOS/breakout setup without retest collapsing rapidly before meaningful favorable excursion.',
  FAILED_RETEST:
    'Explicit failed-retest telemetry, retest setup invalidated post-retest, or immediate collapse inside retest zone with minimal favorable excursion.',
  LIQUIDITY_REVERSAL:
    'Stop-hunt reversal pattern detected, or liquidity sweep + adverse order-book imbalance / rapid adverse reversal (<0.5R MFE).',
  HIGH_VOLATILITY:
    'Regime classified HIGH_VOLATILITY at generation, ATR%/BB-width exceeded volatility threshold, or stop distance exceeded 5% volatility cap.',
  POOR_LIQUIDITY:
    'Observed spread exceeded max spread limit, visible orderbook depth fell below minimum threshold, or liquidity breach logged.',
  EXCESSIVE_SLIPPAGE:
    'Estimated slippage exceeded max slippage bps threshold or actual fill occurred strictly outside entry zone beyond slippage limit.',
  ADVERSE_FUNDING:
    'Adverse perpetual funding cost exceeded configured max funding bps threshold.',
  STRUCTURAL_INVALIDATION:
    'Signal explicitly transitioned to INVALIDATED, opposing CHOCH detected, or structural invalidation recorded in telemetry/state history.',
  UNCLASSIFIED:
    'Insufficient pre-Phase-1/2 causal telemetry or clean microstructure/regime checks; cause is not inferred merely from hitting Stop-Loss.',
};

const AUDIT_METHODOLOGY_NOTE =
  'Phase 3 Historical Signal Quality Audit evaluates persisted Automated Research Signals (data/published-signals.json) strictly on out-of-sample / validation observations — any IDs flagged as optimization-set observations are excluded before scoring. Loss causes are multi-label and strictly evidence-based: hitting Stop-Loss alone never implies a structural or liquidity failure; legacy records lacking causal regime/SMC metadata and passing microstructure thresholds remain UNCLASSIFIED.';

function round2(v: number): number {
  return Number(v.toFixed(2));
}

function round3(v: number): number {
  return Number(v.toFixed(3));
}

function meanOrNull(values: number[]): number | null {
  if (values.length === 0) return null;
  const sum = values.reduce((acc, n) => acc + n, 0);
  return round2(sum / values.length);
}

function timeframeMs(tf: PrimaryTimeframe): number {
  if (tf === '5m') return 5 * 60_000;
  if (tf === '15m') return 15 * 60_000;
  if (tf === '1h') return 60 * 60_000;
  return 4 * 60 * 60_000;
}

function resolveEffectiveOutcome(sig: PublishedResearchSignal): SignalResolvedOutcome | null {
  if (sig.resolvedOutcome) return sig.resolvedOutcome;
  if (sig.state === 'TARGET_3_OBSERVED') return 'TARGET_3';
  if (sig.state === 'STOP_LOSS_OBSERVED') {
    const obs = new Set<'T1' | 'T2' | 'T3'>(sig.targetsObserved ?? []);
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

function resolveOutcomeBucket(
  sig: PublishedResearchSignal,
  outcome: SignalResolvedOutcome | null
): Exclude<SignalAuditOutcomeBucket, 'ALL'> {
  if (outcome === 'INVALIDATED' || sig.state === 'INVALIDATED') return 'INVALIDATED';
  if (outcome === 'EXPIRED' || sig.state === 'EXPIRED') return 'EXPIRED';
  if (outcome === 'AMBIGUOUS' || sig.state === 'AMBIGUOUS') return 'AMBIGUOUS';
  if (
    outcome === 'TARGET_3' ||
    outcome === 'TARGET_2_PARTIAL_STOP' ||
    outcome === 'TARGET_1_PARTIAL_STOP' ||
    sig.state === 'TARGET_3_OBSERVED'
  ) {
    return 'WINNING_TARGETS';
  }
  if (outcome === 'STOP_LOSS' || sig.state === 'STOP_LOSS_OBSERVED') {
    return 'STOP_LOSS';
  }
  return 'ACTIVE_OR_OTHER';
}

function resolveEntryTriggerStatus(sig: PublishedResearchSignal): SignalAuditEntryTriggerStatus {
  if (sig.entryObservedAt) return 'TRIGGERED';
  if (
    sig.state === 'ACTIVE_MONITORING' ||
    sig.state === 'TARGET_1_OBSERVED' ||
    sig.state === 'TARGET_2_OBSERVED' ||
    sig.state === 'TARGET_3_OBSERVED' ||
    sig.state === 'STOP_LOSS_OBSERVED'
  ) {
    return 'TRIGGERED';
  }
  const triggeredInHistory = sig.stateHistory.some(
    (h) =>
      h.toState === 'ACTIVE_MONITORING' ||
      h.toState === 'TARGET_1_OBSERVED' ||
      h.toState === 'TARGET_2_OBSERVED' ||
      h.toState === 'TARGET_3_OBSERVED' ||
      h.toState === 'STOP_LOSS_OBSERVED'
  );
  if (triggeredInHistory) return 'TRIGGERED';
  if (sig.state === 'EXPIRED') return 'EXPIRED_UNTRIGGERED';
  if (sig.state === 'INVALIDATED') return 'INVALIDATED_PRE_ENTRY';
  if (PRE_ENTRY_SIGNAL_STATES.has(sig.state)) return 'PENDING_TRIGGER';
  return 'PENDING_TRIGGER';
}

function parseEntryDeviationFromRationale(sig: PublishedResearchSignal): number | null {
  if (typeof sig.researchMeta?.entryDeviationPct === 'number' && Number.isFinite(sig.researchMeta.entryDeviationPct)) {
    return round3(sig.researchMeta.entryDeviationPct);
  }
  for (const line of sig.rationale) {
    const match = line.match(/Entry deviation\s+([0-9]+(?:\.[0-9]+)?)%/i);
    if (match) {
      const val = Number(match[1]);
      if (Number.isFinite(val)) return round3(val);
    }
  }
  return null;
}

function parseBosChochState(sig: PublishedResearchSignal): string {
  const meta = sig.researchMeta;
  const parts: string[] = [];
  if (meta?.bosConfirmed) parts.push('BOS_CONFIRMED');
  if (meta?.chochConfirmed) parts.push('CHOCH_CONFIRMED');
  if (meta?.earlySetupState) parts.push(`EARLY:${meta.earlySetupState}`);
  if (parts.length > 0) return parts.join(' | ');

  const text = `${sig.entryTrigger} ${sig.rationale.join(' ')}`;
  const hasBos = /\bBOS\b/i.test(text);
  const hasChoch = /\bCHOCH\b/i.test(text);
  if (hasBos && hasChoch) return 'BOS + CHOCH';
  if (hasBos) return `BOS (${sig.retestObserved ? 'RETEST_OK' : 'NO_RETEST'})`;
  if (hasChoch) return `CHOCH (${sig.retestObserved ? 'RETEST_OK' : 'NO_RETEST'})`;
  return 'UNRECORDED';
}

function resolveAchievedTargetRR(
  sig: PublishedResearchSignal,
  targetsObserved: Array<'T1' | 'T2' | 'T3'>
): number | null {
  if (targetsObserved.includes('T3')) {
    return sig.targets.find((t) => t.level === 'T3')?.rrMultiple ?? sig.riskRewardRatio;
  }
  if (targetsObserved.includes('T2')) {
    return sig.targets.find((t) => t.level === 'T2')?.rrMultiple ?? null;
  }
  if (targetsObserved.includes('T1')) {
    return sig.targets.find((t) => t.level === 'T1')?.rrMultiple ?? null;
  }
  return null;
}

function findExitTransition(sig: PublishedResearchSignal): {
  exitObservedAt: string | null;
  exitObservedPrice: number | null;
} {
  for (let i = sig.stateHistory.length - 1; i >= 0; i -= 1) {
    const h = sig.stateHistory[i];
    if (
      h.toState === 'STOP_LOSS_OBSERVED' ||
      h.toState === 'TARGET_3_OBSERVED' ||
      h.toState === 'INVALIDATED' ||
      h.toState === 'EXPIRED' ||
      h.toState === 'AMBIGUOUS' ||
      h.toState === 'CLOSED'
    ) {
      return {
        exitObservedAt: h.at ?? sig.updatedAt,
        exitObservedPrice: typeof h.observedPrice === 'number' ? h.observedPrice : null,
      };
    }
  }
  return { exitObservedAt: null, exitObservedPrice: null };
}

function computeObservedFillDeviationPct(sig: PublishedResearchSignal): number | null {
  if (typeof sig.entryObservedPrice !== 'number' || !Number.isFinite(sig.entryObservedPrice) || sig.referenceEntry <= 0) {
    return null;
  }
  return round3((Math.abs(sig.entryObservedPrice - sig.referenceEntry) / sig.referenceEntry) * 100);
}

function computeAdverseFillOutsideZoneBps(sig: PublishedResearchSignal): number | null {
  if (typeof sig.entryObservedPrice !== 'number' || !Number.isFinite(sig.entryObservedPrice)) {
    return null;
  }
  const low = Math.min(sig.entryZoneLow, sig.entryZoneHigh);
  const high = Math.max(sig.entryZoneLow, sig.entryZoneHigh);
  if (sig.entryObservedPrice >= low && sig.entryObservedPrice <= high) {
    return 0;
  }
  const ref = sig.entryObservedPrice < low ? low : high;
  if (ref <= 0) return null;
  return round2((Math.abs(sig.entryObservedPrice - ref) / ref) * 10_000);
}

function computeHoldingBars(sig: PublishedResearchSignal, exitObservedAt: string | null): number | null {
  if (!sig.entryObservedAt || !exitObservedAt) return null;
  const start = Date.parse(sig.entryObservedAt);
  const end = Date.parse(exitObservedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return round2((end - start) / timeframeMs(sig.timeframe));
}

function isLossOrInvalidationOutcome(
  sig: PublishedResearchSignal,
  outcome: SignalResolvedOutcome | null
): boolean {
  return (
    outcome === 'STOP_LOSS' ||
    outcome === 'TARGET_1_PARTIAL_STOP' ||
    outcome === 'TARGET_2_PARTIAL_STOP' ||
    outcome === 'INVALIDATED' ||
    sig.state === 'STOP_LOSS_OBSERVED' ||
    sig.state === 'INVALIDATED'
  );
}

/**
 * Deterministic multi-label cause classification grounded strictly in recorded signal telemetry.
 * Never infers a cause solely from reaching stop-loss; emits ['UNCLASSIFIED'] when evidence is insufficient.
 */
export function classifySignalLossCauses(
  sig: PublishedResearchSignal,
  thresholds: SignalAuditThresholds = DEFAULT_AUDIT_THRESHOLDS,
  computed?: {
    mfeR: number | null;
    maeR: number | null;
    plannedEntryDeviationPct: number | null;
    observedFillDeviationPct: number | null;
    exitObservedAt: string | null;
    bosChochState: string;
  }
): {
  lossCauses: SignalLossCauseLabel[];
  lossCauseEvidence: SignalLossCauseEvidence[];
  auditNotes: string[];
} {
  const outcome = resolveEffectiveOutcome(sig);
  const meta = sig.researchMeta;
  const auditNotes: string[] = [];

  if (!meta) {
    auditNotes.push(
      'Legacy signal record without Phase 1/2 researchMeta snapshot (15M/1H/4H regimes, liquidity sweeps, orderbook depth, and early-setup telemetry unavailable).'
    );
  }

  const exitInfo = computed ? { exitObservedAt: computed.exitObservedAt } : findExitTransition(sig);
  const exc = computed ? { mfeR: computed.mfeR, maeR: computed.maeR } : computeSignalExcursionR(sig);
  const plannedDev = computed?.plannedEntryDeviationPct ?? parseEntryDeviationFromRationale(sig);
  const observedDev = computed?.observedFillDeviationPct ?? computeObservedFillDeviationPct(sig);
  const bosChoch = computed?.bosChochState ?? parseBosChochState(sig);
  const holdingBars = computeHoldingBars(sig, exitInfo.exitObservedAt);
  const historyText = sig.stateHistory.map((h) => `${h.toState ?? ''}:${h.reason}`).join(' | ');
  const rationaleText = `${sig.entryTrigger} | ${sig.rationale.join(' | ')} | ${sig.invalidationConditions.join(' | ')}`;

  // Near-threshold diagnostic notes (informational only; not causal failures)
  if (typeof sig.spreadBps === 'number' && sig.spreadBps >= thresholds.maxSpreadBps * 0.85 && sig.spreadBps <= thresholds.maxSpreadBps) {
    auditNotes.push(`Spread ${sig.spreadBps.toFixed(2)} bps was elevated near the ${thresholds.maxSpreadBps} bps ceiling.`);
  }
  if (
    typeof sig.estimatedSlippageBps === 'number' &&
    sig.estimatedSlippageBps >= thresholds.maxSlippageBps * 0.8 &&
    sig.estimatedSlippageBps <= thresholds.maxSlippageBps
  ) {
    auditNotes.push(
      `Estimated slippage ${sig.estimatedSlippageBps.toFixed(2)} bps was elevated near the ${thresholds.maxSlippageBps} bps ceiling.`
    );
  }

  if (!isLossOrInvalidationOutcome(sig, outcome)) {
    return {
      lossCauses: [],
      lossCauseEvidence: [],
      auditNotes,
    };
  }

  const evidenceList: SignalLossCauseEvidence[] = [];

  // 1. HIGHER_TIMEFRAME_CONFLICT
  const htfReasons: string[] = [];
  if (sig.mtfStatus === 'NOT_ALIGNED' || sig.mtfStatus === 'BLOCKED') {
    htfReasons.push(`mtfStatus=${sig.mtfStatus}`);
  }
  if (meta?.htfAlignment === 'CONFLICTING_HTF') {
    htfReasons.push('htfAlignment=CONFLICTING_HTF');
  }
  if (meta?.hierarchicalRegimeDecision === 'BLOCKED') {
    htfReasons.push('hierarchicalRegimeDecision=BLOCKED');
  }
  if (
    sig.direction === 'LONG' &&
    (meta?.regime4h === 'STRONG_BEARISH_TREND' || meta?.regime1h === 'STRONG_BEARISH_TREND')
  ) {
    htfReasons.push(`LONG signal against HTF bearish trend (1H=${meta?.regime1h ?? 'UNAVAILABLE'}, 4H=${meta?.regime4h ?? 'UNAVAILABLE'})`);
  }
  if (
    sig.direction === 'SHORT' &&
    (meta?.regime4h === 'STRONG_BULLISH_TREND' || meta?.regime1h === 'STRONG_BULLISH_TREND')
  ) {
    htfReasons.push(`SHORT signal against HTF bullish trend (1H=${meta?.regime1h ?? 'UNAVAILABLE'}, 4H=${meta?.regime4h ?? 'UNAVAILABLE'})`);
  }
  if (htfReasons.length > 0) {
    evidenceList.push({
      cause: 'HIGHER_TIMEFRAME_CONFLICT',
      summary: 'Higher-timeframe trend/MTF alignment conflicted with signal direction.',
      evidence: htfReasons,
    });
  }

  // 2. REGIME_TRANSITION
  const regimeReasons: string[] = [];
  if (meta?.marketRegime === 'TRANSITION_UNCERTAIN' || meta?.marketRegime === 'SIDEWAYS_RANGE') {
    regimeReasons.push(`marketRegime=${meta.marketRegime}`);
  }
  if (meta?.regime15m === 'TRANSITION_UNCERTAIN' || meta?.regime15m === 'SIDEWAYS_RANGE') {
    regimeReasons.push(`regime15m=${meta.regime15m}`);
  }
  if (meta?.regime1h === 'TRANSITION_UNCERTAIN' || meta?.regime4h === 'TRANSITION_UNCERTAIN') {
    regimeReasons.push(`HTF transitional (1H=${meta?.regime1h ?? 'N/A'}, 4H=${meta?.regime4h ?? 'N/A'})`);
  }
  if (meta?.htfAlignment === 'NEUTRAL_4H' || meta?.htfAlignment === 'NON_TRENDING_HTF') {
    regimeReasons.push(`htfAlignment=${meta.htfAlignment}`);
  }
  if (/regime\s*(transition|shift|flip|uncertain)/i.test(historyText)) {
    regimeReasons.push('State history documented market regime transition.');
  }
  if (regimeReasons.length > 0) {
    evidenceList.push({
      cause: 'REGIME_TRANSITION',
      summary: 'Market regime was transitional, range-bound, or non-trending at or after generation.',
      evidence: regimeReasons,
    });
  }

  // 3. LATE_ENTRY
  const lateReasons: string[] = [];
  if (meta?.lateEntryDetected === true) {
    lateReasons.push('researchMeta.lateEntryDetected=true');
  }
  if (plannedDev !== null && plannedDev > thresholds.maxEntryDeviationPct) {
    lateReasons.push(`Planned entry deviation ${plannedDev.toFixed(3)}% > ${thresholds.maxEntryDeviationPct}%`);
  }
  const outsideBps = computeAdverseFillOutsideZoneBps(sig);
  if (outsideBps !== null && outsideBps > thresholds.maxEntryDeviationPct * 100 && observedDev !== null) {
    lateReasons.push(
      `Observed fill deviated outside zone by ${(outsideBps / 100).toFixed(3)}% (ref dev ${observedDev.toFixed(3)}%)`
    );
  }
  if (/late\s*entry|chased\s*entry|price\s*moved\s*too\s*far/i.test(`${historyText} ${rationaleText}`)) {
    lateReasons.push('Telemetry explicitly recorded late-entry chase.');
  }
  if (lateReasons.length > 0) {
    evidenceList.push({
      cause: 'LATE_ENTRY',
      summary: 'Entry occurred after price had already extended beyond allowable deviation.',
      evidence: lateReasons,
    });
  }

  // 4. FAILED_BREAKOUT
  const failedBreakoutReasons: string[] = [];
  if (meta?.failedBreakoutDetected === true) {
    failedBreakoutReasons.push('researchMeta.failedBreakoutDetected=true');
  }
  if (
    meta?.earlySetupState === 'BREAKOUT_CONFIRMED' &&
    exc.mfeR !== null &&
    exc.mfeR < 0.35 &&
    holdingBars !== null &&
    holdingBars <= 4
  ) {
    failedBreakoutReasons.push(
      `BREAKOUT_CONFIRMED collapsed in ${holdingBars} bars with only ${exc.mfeR}R MFE.`
    );
  } else if (
    (meta?.bosConfirmed === true || /\bBOS\b|breakout/i.test(bosChoch)) &&
    !sig.retestObserved &&
    exc.mfeR !== null &&
    exc.mfeR < 0.25 &&
    holdingBars !== null &&
    holdingBars <= 3
  ) {
    failedBreakoutReasons.push(
      `Un-retested BOS/breakout rejected within ${holdingBars} bars (MFE ${exc.mfeR}R).`
    );
  }
  if (/failed\s*breakout|false\s*breakout/i.test(historyText)) {
    failedBreakoutReasons.push('State history recorded failed/false breakout.');
  }
  if (failedBreakoutReasons.length > 0) {
    evidenceList.push({
      cause: 'FAILED_BREAKOUT',
      summary: 'Breakout failed to achieve follow-through and quickly snapped back into range.',
      evidence: failedBreakoutReasons,
    });
  }

  // 5. FAILED_RETEST
  const failedRetestReasons: string[] = [];
  if (meta?.failedRetestDetected === true) {
    failedRetestReasons.push('researchMeta.failedRetestDetected=true');
  }
  if (
    meta?.earlySetupState === 'RETEST_CONFIRMED' &&
    exc.mfeR !== null &&
    exc.mfeR < 0.35 &&
    holdingBars !== null &&
    holdingBars <= 4
  ) {
    failedRetestReasons.push(
      `RETEST_CONFIRMED failed within ${holdingBars} bars with only ${exc.mfeR}R MFE.`
    );
  }
  if (/failed\s*retest|retest\s*failure|retest\s*broken/i.test(historyText)) {
    failedRetestReasons.push('State history recorded failed structural retest.');
  }
  if (failedRetestReasons.length > 0) {
    evidenceList.push({
      cause: 'FAILED_RETEST',
      summary: 'Price broke back through the retested structural zone without holding continuation.',
      evidence: failedRetestReasons,
    });
  }

  // 6. LIQUIDITY_REVERSAL
  const liquidityReversalReasons: string[] = [];
  if (meta?.stopHuntDetected === true) {
    liquidityReversalReasons.push('researchMeta.stopHuntDetected=true');
  }
  if (
    meta?.liquiditySweepDetected === true &&
    ((sig.direction === 'LONG' && meta.orderBookBias === 'ASK_DOMINANT') ||
      (sig.direction === 'SHORT' && meta.orderBookBias === 'BID_DOMINANT'))
  ) {
    liquidityReversalReasons.push(
      `Liquidity sweep paired with opposing orderbook bias (${meta.orderBookBias}) against ${sig.direction}.`
    );
  } else if (meta?.liquiditySweepDetected === true && exc.mfeR !== null && exc.mfeR < 0.35) {
    liquidityReversalReasons.push(
      `Liquidity sweep recorded before adverse stop-out with low MFE (${exc.mfeR}R).`
    );
  }
  if (/stop\s*hunt|liquidity\s*(sweep|reversal|grab)/i.test(historyText)) {
    liquidityReversalReasons.push('State history recorded stop-hunt / liquidity reversal event.');
  }
  if (liquidityReversalReasons.length > 0) {
    evidenceList.push({
      cause: 'LIQUIDITY_REVERSAL',
      summary: 'Stop-hunt sweep or adverse liquidity absorption reversed price into stop-loss.',
      evidence: liquidityReversalReasons,
    });
  }

  // 7. HIGH_VOLATILITY
  const volReasons: string[] = [];
  if (
    meta?.marketRegime === 'HIGH_VOLATILITY' ||
    meta?.regime15m === 'HIGH_VOLATILITY' ||
    meta?.regime1h === 'HIGH_VOLATILITY' ||
    meta?.regime4h === 'HIGH_VOLATILITY'
  ) {
    volReasons.push(
      `HIGH_VOLATILITY regime observed (base=${meta?.marketRegime ?? 'N/A'}, 15m=${meta?.regime15m ?? 'N/A'}, 1H=${meta?.regime1h ?? 'N/A'}, 4H=${meta?.regime4h ?? 'N/A'}).`
    );
  }
  if (typeof meta?.atrPct === 'number' && meta.atrPct >= thresholds.highVolatilityAtrPct) {
    volReasons.push(`ATR% ${meta.atrPct.toFixed(2)}% >= ${thresholds.highVolatilityAtrPct}%`);
  }
  if (typeof meta?.bbWidthPct === 'number' && meta.bbWidthPct >= thresholds.highVolatilityBbWidthPct) {
    volReasons.push(`BB Width ${meta.bbWidthPct.toFixed(2)}% >= ${thresholds.highVolatilityBbWidthPct}%`);
  }
  if (sig.stopDistancePct > thresholds.highVolatilityStopDistancePct) {
    volReasons.push(
      `Stop distance ${sig.stopDistancePct.toFixed(2)}% exceeded ${thresholds.highVolatilityStopDistancePct}% volatility ceiling`
    );
  }
  if (/volatility\s*spike|high\s*volatility/i.test(historyText)) {
    volReasons.push('State history cited extreme volatility spike.');
  }
  if (volReasons.length > 0) {
    evidenceList.push({
      cause: 'HIGH_VOLATILITY',
      summary: 'Elevated volatility regime or abnormal ATR/stop-width destabilized setup containment.',
      evidence: volReasons,
    });
  }

  // 8. POOR_LIQUIDITY
  const poorLiqReasons: string[] = [];
  if (typeof sig.spreadBps === 'number' && sig.spreadBps > thresholds.maxSpreadBps) {
    poorLiqReasons.push(`Spread ${sig.spreadBps.toFixed(2)} bps > ${thresholds.maxSpreadBps} bps max`);
  }
  if (
    typeof meta?.visibleDepthUsdt === 'number' &&
    Number.isFinite(meta.visibleDepthUsdt) &&
    meta.visibleDepthUsdt < thresholds.minVisibleDepthUsdt
  ) {
    poorLiqReasons.push(
      `Visible depth $${meta.visibleDepthUsdt.toFixed(0)} < $${thresholds.minVisibleDepthUsdt} min`
    );
  }
  if (/poor\s*liquidity|thin\s*book|spread\s*breach/i.test(historyText)) {
    poorLiqReasons.push('State history recorded thin orderbook / wide spread condition.');
  }
  if (poorLiqReasons.length > 0) {
    evidenceList.push({
      cause: 'POOR_LIQUIDITY',
      summary: 'Orderbook spread or visible depth degraded beyond execution-quality limits.',
      evidence: poorLiqReasons,
    });
  }

  // 9. EXCESSIVE_SLIPPAGE
  const slipReasons: string[] = [];
  if (typeof sig.estimatedSlippageBps === 'number' && sig.estimatedSlippageBps > thresholds.maxSlippageBps) {
    slipReasons.push(
      `Estimated slippage ${sig.estimatedSlippageBps.toFixed(2)} bps > ${thresholds.maxSlippageBps} bps max`
    );
  }
  if (outsideBps !== null && outsideBps > thresholds.maxSlippageBps) {
    slipReasons.push(
      `Observed entry filled ${outsideBps.toFixed(1)} bps outside planned entry zone (>${thresholds.maxSlippageBps} bps)`
    );
  }
  if (/excessive\s*slippage|slippage\s*breach/i.test(historyText)) {
    slipReasons.push('State history recorded slippage breach.');
  }
  if (slipReasons.length > 0) {
    evidenceList.push({
      cause: 'EXCESSIVE_SLIPPAGE',
      summary: 'Estimated or out-of-zone fill slippage degraded trade expectancy.',
      evidence: slipReasons,
    });
  }

  // 10. ADVERSE_FUNDING
  const fundingReasons: string[] = [];
  if (
    typeof sig.adverseFundingCostBps === 'number' &&
    sig.adverseFundingCostBps > thresholds.maxAdverseFundingBps
  ) {
    fundingReasons.push(
      `Adverse funding cost ${sig.adverseFundingCostBps.toFixed(2)} bps > ${thresholds.maxAdverseFundingBps} bps max`
    );
  }
  if (/adverse\s*funding|funding\s*breach/i.test(historyText)) {
    fundingReasons.push('State history recorded adverse funding breach.');
  }
  if (fundingReasons.length > 0) {
    evidenceList.push({
      cause: 'ADVERSE_FUNDING',
      summary: 'Perpetual funding cost penalized the position direction beyond risk limit.',
      evidence: fundingReasons,
    });
  }

  // 11. STRUCTURAL_INVALIDATION (strictly non-tautological — never inferred from SL alone)
  const structReasons: string[] = [];
  if (sig.state === 'INVALIDATED' || outcome === 'INVALIDATED') {
    structReasons.push(`Lifecycle reached INVALIDATED (pre/post-entry structural invalidation).`);
  }
  if (meta?.structuralInvalidated === true) {
    structReasons.push('researchMeta.structuralInvalidated=true');
  }
  if (meta?.opposingChochDetected === true) {
    structReasons.push('researchMeta.opposingChochDetected=true (opposing Change of Character)');
  }
  if (meta?.entryPrecisionState === 'INVALIDATED' || meta?.earlySetupState === 'INVALIDATED') {
    structReasons.push(
      `Setup telemetry state invalidated (${meta?.earlySetupState ?? meta?.entryPrecisionState}).`
    );
  }
  if (/opposing\s*choch|structural\s*invalidation|structure\s*(broken|invalidated)/i.test(historyText)) {
    structReasons.push('State history documented explicit opposing structural break / CHOCH.');
  }
  if (structReasons.length > 0) {
    evidenceList.push({
      cause: 'STRUCTURAL_INVALIDATION',
      summary: 'Confirmed opposing market structure shift (CHOCH/invalidation) voided the thesis.',
      evidence: structReasons,
    });
  }

  // 12. Fallback to UNCLASSIFIED when insufficient objective evidence exists
  if (evidenceList.length === 0) {
    evidenceList.push({
      cause: 'UNCLASSIFIED',
      summary:
        'All recorded microstructure checks passed and no multi-timeframe/SMC failure telemetry is stored; cause cannot be assumed solely from the stop-loss hit.',
      evidence: [
        `outcome=${outcome ?? sig.state}`,
        `mtfStatus=${sig.mtfStatus}`,
        `spreadBps=${sig.spreadBps ?? 'N/A'}, slippageBps=${sig.estimatedSlippageBps ?? 'N/A'}, fundingBps=${sig.adverseFundingCostBps ?? 'N/A'}`,
        meta ? 'researchMeta present without explicit breach' : 'researchMeta absent (legacy record)',
      ],
    });
  }

  return {
    lossCauses: evidenceList.map((e) => e.cause),
    lossCauseEvidence: evidenceList,
    auditNotes,
  };
}

export function auditSinglePublishedSignal(
  sig: PublishedResearchSignal,
  thresholds: SignalAuditThresholds = DEFAULT_AUDIT_THRESHOLDS
): SignalAuditRecord {
  const outcome = resolveEffectiveOutcome(sig);
  const outcomeBucket = resolveOutcomeBucket(sig, outcome);
  const entryTriggerStatus = resolveEntryTriggerStatus(sig);
  const targetsObserved = Array.from(new Set<'T1' | 'T2' | 'T3'>(sig.targetsObserved ?? []));
  const realizedR = computeConservativeOutcomeR(sig);
  const achievedTargetRR = resolveAchievedTargetRR(sig, targetsObserved);
  const { maeR, mfeR } = computeSignalExcursionR(sig);
  const plannedEntryDeviationPct = parseEntryDeviationFromRationale(sig);
  const observedFillDeviationPct = computeObservedFillDeviationPct(sig);
  const bosChochState = parseBosChochState(sig);
  const { exitObservedAt, exitObservedPrice } = findExitTransition(sig);

  const meta = sig.researchMeta;
  const liquiditySweepStatus: SignalAuditRecord['liquiditySweepStatus'] = !meta
    ? 'UNAVAILABLE'
    : meta.stopHuntDetected
      ? 'STOP_HUNT_DETECTED'
      : meta.liquiditySweepDetected
        ? 'DETECTED'
        : 'NONE_DETECTED';

  const { lossCauses, lossCauseEvidence, auditNotes } = classifySignalLossCauses(sig, thresholds, {
    mfeR,
    maeR,
    plannedEntryDeviationPct,
    observedFillDeviationPct,
    exitObservedAt,
    bosChochState,
  });

  const hasFullPhaseRegime = Boolean(meta?.regime15m && meta?.regime1h && meta?.regime4h);
  const evidenceCompleteness: SignalAuditRecord['evidenceCompleteness'] = hasFullPhaseRegime
    ? 'FULL_TELEMETRY'
    : meta
      ? 'PARTIAL_TELEMETRY'
      : 'LEGACY_MINIMAL';

  const strategyKey =
    meta?.entryStrategy ?? (sig.retestObserved ? 'BREAKOUT_RETEST' : 'STRUCTURE_CONTINUATION');
  const regimeKey = meta?.marketRegime ?? 'UNCLASSIFIED';

  return {
    signalId: sig.signalId,
    pipelineRunId: sig.pipelineRunId,
    generationTimestamp: sig.publishedAt,
    exchange: sig.preferredExchange,
    symbol: sig.preferredSymbol,
    canonicalAssetId: sig.canonicalAssetId,
    profiles: [...sig.profiles],
    direction: sig.direction,
    primaryTimeframe: sig.timeframe,
    regime15m: meta?.regime15m ?? 'UNAVAILABLE',
    regime1h: meta?.regime1h ?? 'UNAVAILABLE',
    regime4h: meta?.regime4h ?? 'UNAVAILABLE',
    marketRegimeAtGeneration: meta?.marketRegime ?? 'UNAVAILABLE',
    hierarchicalRegimeDecision: meta?.hierarchicalRegimeDecision ?? 'UNAVAILABLE',
    mtfAlignment: sig.mtfStatus,
    htfAlignment: meta?.htfAlignment ?? 'UNAVAILABLE',
    bosChochState,
    liquiditySweepStatus,
    entryZone: {
      low: sig.entryZoneLow,
      high: sig.entryZoneHigh,
      referenceEntry: sig.referenceEntry,
    },
    entryTrigger: sig.entryTrigger,
    entryTriggerStatus,
    stopLoss: sig.stopLossReference,
    invalidationPrice: sig.invalidationPrice,
    stopDistancePct: sig.stopDistancePct,
    targets: sig.targets.map((t) => ({ ...t })),
    primaryTargetPrice: sig.primaryTargetPrice,
    targetsObserved,
    plannedRiskReward: sig.riskRewardRatio,
    achievedTargetRR,
    realizedR,
    plannedEntryDeviationPct,
    observedFillDeviationPct,
    spreadBps: sig.spreadBps,
    slippageBps: sig.estimatedSlippageBps,
    fundingBps: sig.adverseFundingCostBps,
    visibleDepthUsdt: meta?.visibleDepthUsdt ?? null,
    verificationId: sig.verificationId,
    verificationResult: sig.verificationId ? 'PASS' : 'LEGACY_VERIFIED_OR_UNRECORDED',
    entryObservedAt: sig.entryObservedAt ?? null,
    entryObservedPrice: sig.entryObservedPrice ?? null,
    exitOutcome: outcome,
    lifecycleState: sig.state,
    exitObservedAt,
    exitObservedPrice,
    maeR,
    mfeR,
    outcomeBucket,
    strategyKey,
    regimeKey,
    lossCauses,
    lossCauseEvidence,
    evidenceCompleteness,
    auditNotes,
    isValidationOnly: true,
    signal_approved: false,
    execution_enabled: false,
  };
}

/**
 * Evaluates a full Signal Quality Audit & Loss Prevention report over an isolated validation dataset.
 * Never optimizes and validates on the same observations: any IDs in `optimizationSignalIds` or before
 * `holdoutAfterTimestampMs` are strictly excluded prior to computing statistics and breakdowns.
 */
export function evaluateSignalQualityAudit(
  allSignals: PublishedResearchSignal[],
  options?: SignalAuditQueryOptions
): SignalQualityAuditReport {
  const nowMs = options?.nowMs ?? Date.now();
  const thresholds: SignalAuditThresholds = {
    ...DEFAULT_AUDIT_THRESHOLDS,
    ...(options?.thresholds ?? {}),
  };

  // Enforce strict optimization vs validation dataset isolation
  const optimizationIdSet = new Set(options?.optimizationSignalIds ?? []);
  const overlapSignalIds: string[] = [];
  let optimizationExcludedCount = 0;

  const validationPool = allSignals.filter((sig) => {
    if (optimizationIdSet.has(sig.signalId)) {
      overlapSignalIds.push(sig.signalId);
      optimizationExcludedCount += 1;
      return false;
    }
    if (typeof options?.holdoutAfterTimestampMs === 'number' && Number.isFinite(options.holdoutAfterTimestampMs)) {
      const pubMs = Date.parse(sig.publishedAt);
      if (Number.isFinite(pubMs) && pubMs < options.holdoutAfterTimestampMs) {
        optimizationExcludedCount += 1;
        return false;
      }
    }
    return true;
  });

  const splitMode: SignalAuditDatasetValidationInfo['splitMode'] =
    optimizationIdSet.size > 0 || typeof options?.holdoutAfterTimestampMs === 'number'
      ? 'EXPLICIT_HOLDOUT_SPLIT'
      : 'ISOLATED_LIVE_PUBLISHED_COHORT';

  // Apply dimension filters (profile, direction, timeframe, exchange) cleanly to validation cohort
  const dimensionFilteredRaw = validationPool.filter((sig) => {
    if (options?.profile && !sig.profiles.includes(options.profile)) return false;
    if (options?.direction && sig.direction !== options.direction) return false;
    if (options?.timeframe && sig.timeframe !== options.timeframe) return false;
    if (options?.exchange && sig.preferredExchange !== options.exchange) return false;
    return true;
  });

  // Sort newest first deterministically
  const sortedRaw = [...dimensionFilteredRaw].sort(
    (a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt)
  );
  const allAudited = sortedRaw.map((sig) => auditSinglePublishedSignal(sig, thresholds));

  // Bucket counts across dimension-filtered cohort
  let winningResolvedTargets = 0;
  let stopLossOutcomes = 0;
  let invalidatedSignals = 0;
  let expiredSignals = 0;
  let ambiguousSignals = 0;
  let activeOrOtherSignals = 0;
  let triggeredSignals = 0;

  for (const rec of allAudited) {
    if (rec.entryTriggerStatus === 'TRIGGERED') triggeredSignals += 1;
    if (rec.outcomeBucket === 'WINNING_TARGETS') winningResolvedTargets += 1;
    else if (rec.outcomeBucket === 'STOP_LOSS') stopLossOutcomes += 1;
    else if (rec.outcomeBucket === 'INVALIDATED') invalidatedSignals += 1;
    else if (rec.outcomeBucket === 'EXPIRED') expiredSignals += 1;
    else if (rec.outcomeBucket === 'AMBIGUOUS') ambiguousSignals += 1;
    else activeOrOtherSignals += 1;
  }

  // Loss-cause attribution breakdown computed across all loss/invalidation records in cohort
  const auditedLossRecords = allAudited.filter((r) => r.lossCauses.length > 0);
  const lossCauseBreakdown: LossCauseBreakdownRow[] = ALL_SIGNAL_LOSS_CAUSES.map((cause) => {
    const matched = auditedLossRecords.filter((r) => r.lossCauses.includes(cause));
    const maeVals = matched.map((r) => r.maeR).filter((v): v is number => v !== null);
    const mfeVals = matched.map((r) => r.mfeR).filter((v): v is number => v !== null);
    const rVals = matched.map((r) => r.realizedR).filter((v): v is number => v !== null);
    return {
      cause,
      count: matched.length,
      pctOfAuditedLosses:
        auditedLossRecords.length > 0
          ? round2((matched.length / auditedLossRecords.length) * 100)
          : null,
      avgMaeR: meanOrNull(maeVals),
      avgMfeR: meanOrNull(mfeVals),
      avgConservativeR: meanOrNull(rVals),
      exampleAssets: Array.from(new Set(matched.map((r) => r.canonicalAssetId))).slice(0, 5),
      evidenceCriteria: LOSS_CAUSE_CRITERIA[cause],
    };
  });

  // Performance segmentation (reusing computeAutomatedSignalPerformance on isolated validation cohort)
  const perf = computeAutomatedSignalPerformance(sortedRaw, undefined, nowMs);

  // Filter table records by outcomeBucket, lossCause, search, limit
  const searchLower = options?.search?.trim().toLowerCase() || null;
  const filteredRecords = allAudited.filter((rec) => {
    if (options?.outcomeBucket && options.outcomeBucket !== 'ALL' && rec.outcomeBucket !== options.outcomeBucket) {
      return false;
    }
    if (options?.lossCause && !rec.lossCauses.includes(options.lossCause)) {
      return false;
    }
    if (searchLower) {
      const hay = `${rec.signalId} ${rec.canonicalAssetId} ${rec.symbol} ${rec.exchange} ${rec.bosChochState} ${rec.lossCauses.join(' ')}`.toLowerCase();
      if (!hay.includes(searchLower)) return false;
    }
    return true;
  });

  const limitedRecords =
    typeof options?.limit === 'number' && options.limit > 0
      ? filteredRecords.slice(0, options.limit)
      : filteredRecords;

  const maeAll = allAudited.map((r) => r.maeR).filter((v): v is number => v !== null);
  const mfeAll = allAudited.map((r) => r.mfeR).filter((v): v is number => v !== null);
  const unclassifiedLossCount =
    lossCauseBreakdown.find((b) => b.cause === 'UNCLASSIFIED')?.count ?? 0;

  return {
    datasetType: 'HISTORICAL_SIGNAL_QUALITY_AUDIT',
    segregatedFromOptimization: true,
    computedAt: new Date(nowMs).toISOString(),
    filtersApplied: {
      outcomeBucket: options?.outcomeBucket ?? 'ALL',
      lossCause: options?.lossCause ?? null,
      profile: options?.profile ?? null,
      direction: options?.direction ?? null,
      timeframe: options?.timeframe ?? null,
      exchange: options?.exchange ?? null,
      search: options?.search?.trim() || null,
    },
    counts: {
      totalPublished: allAudited.length,
      winningResolvedTargets,
      stopLossOutcomes,
      invalidatedSignals,
      expiredSignals,
      ambiguousSignals,
      activeOrOtherSignals,
      triggeredSignals,
      filteredReturnedCount: limitedRecords.length,
    },
    summary: {
      decisiveWinRatePct: perf.summary.targetReachedBeforeStopPct,
      stopLossRatePct: perf.summary.pureStopLossRatePct,
      avgRealizedR: perf.summary.avgConservativeR,
      totalRealizedR: perf.summary.totalConservativeR,
      avgPlannedRR: perf.summary.avgPlannedRR,
      avgMaeR: meanOrNull(maeAll),
      avgMfeR: meanOrNull(mfeAll),
      avgSpreadBps: perf.summary.avgSpreadBps,
      avgSlippageBps: perf.summary.avgSlippageBps,
      avgFundingBps: perf.summary.avgAdverseFundingBps,
      unclassifiedLossRatePct:
        auditedLossRecords.length > 0
          ? round2((unclassifiedLossCount / auditedLossRecords.length) * 100)
          : null,
    },
    lossCauseBreakdown,
    byRegime: perf.byRegime ?? [],
    byExchange: perf.byExchange,
    byTimeframe: perf.byTimeframe,
    byStrategy: perf.byEntryStrategy ?? [],
    records: limitedRecords,
    datasetValidation: {
      validationCohortLabel: 'OUT_OF_SAMPLE_PUBLISHED_SIGNALS_VALIDATION_COHORT',
      totalInputSignals: allSignals.length,
      optimizationExcludedCount,
      overlapSignalIds,
      validationSignalCount: validationPool.length,
      splitMode,
      sharedDatasetOptimizationBlocked: true,
      notes:
        optimizationExcludedCount > 0
          ? `Excluded ${optimizationExcludedCount} in-sample/optimization observation(s) so strategy validation runs strictly on unseen signals.`
          : 'Strategy evaluation runs strictly on forward-published research signals; historical backtest/parameter optimization runs use separate datasets.',
    },
    methodologyNote: AUDIT_METHODOLOGY_NOTE,
    signal_approved: false,
    execution_enabled: false,
  };
}

export function getStoredSignalQualityAudit(
  options?: Omit<SignalAuditQueryOptions, 'thresholds'>
): SignalQualityAuditReport {
  const { signals } = listPublishedSignals({ limit: 5000 });
  const cfg = loadAutoSignalConfig().config;
  return evaluateSignalQualityAudit(signals, {
    ...options,
    thresholds: {
      maxEntryDeviationPct: cfg.risk.maxEntryDeviationPct,
      maxSpreadBps: cfg.executionQuality.maxSpreadBps,
      maxSlippageBps: cfg.executionQuality.maxSlippageBps,
      maxAdverseFundingBps: cfg.executionQuality.maxAdverseFundingBps,
      minVisibleDepthUsdt: cfg.executionQuality.minVisibleDepthUsdt,
    },
  });
}

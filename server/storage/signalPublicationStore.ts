import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  ActiveSignalCooldown,
  AutomatedPipelineCandidateResult,
  AutomatedPipelineRunResult,
  AutoSignalConfig,
  CandidateDirection,
  PrimaryTimeframe,
  PublishedResearchSignal,
  SignalLifecycleState,
  SignalPublicationAuditRecord,
  SignalPublicationBatchResult,
  SignalResolvedOutcome,
  SignalStateTransition,
  SignalStoreSummary,
} from '../../src/types/market.ts';
import { evaluatePortfolioExposure } from '../engines/riskGeometryEngine.ts';
import { realtimeEventBus } from '../realtime/eventBus.ts';
import { atomicWriteJsonFile, readJsonFileSafe, withFileLock } from './fileMutex.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG, loadAutoSignalConfig } from './signalConfigStore.ts';

const SIGNAL_DISCLAIMER =
  'Automated quantitative research signal only. Does not guarantee trading outcomes, does not constitute financial advice, and never executes live orders (signal_approved=false, execution_enabled=false).';

const MAX_STORED_SIGNALS = 1000;
const MAX_AUDIT_RECORDS = 500;

export const ACTIVE_SIGNAL_STATES = new Set<SignalLifecycleState>([
  'PUBLISHED',
  'PENDING_ENTRY',
  'ACTIVE_MONITORING',
  'TARGET_1_OBSERVED',
  'TARGET_2_OBSERVED',
]);

export const TERMINAL_SIGNAL_STATES = new Set<SignalLifecycleState>([
  'TARGET_3_OBSERVED',
  'STOP_LOSS_OBSERVED',
  'INVALIDATED',
  'EXPIRED',
  'AMBIGUOUS',
  'CLOSED',
]);

interface PersistedSignalStore {
  version: 1;
  updatedAt: string;
  signals: PublishedResearchSignal[];
  auditLog: SignalPublicationAuditRecord[];
}

let customSignalDataDir: string | null = null;

export function setSignalPublicationDataDirForTests(dir: string | null): void {
  customSignalDataDir = dir;
}

function getStoreFilePath(): string {
  const baseDir = path.resolve(customSignalDataDir ?? path.join(process.cwd(), 'data'));
  const resolved = path.resolve(baseDir, 'published-signals.json');
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid signal publication storage path');
  }
  return resolved;
}

function isPersistedSignalStore(parsed: unknown): parsed is PersistedSignalStore {
  if (!parsed || typeof parsed !== 'object') return false;
  const obj = parsed as Partial<PersistedSignalStore>;
  return Array.isArray(obj.signals) && Array.isArray(obj.auditLog);
}

function readStore(): PersistedSignalStore {
  const filePath = getStoreFilePath();
  const fallback: PersistedSignalStore = {
    version: 1,
    updatedAt: new Date().toISOString(),
    signals: [],
    auditLog: [],
  };
  const loaded = readJsonFileSafe(filePath, isPersistedSignalStore, fallback);
  return {
    version: 1,
    updatedAt: typeof loaded.updatedAt === 'string' ? loaded.updatedAt : new Date().toISOString(),
    signals: loaded.signals,
    auditLog: loaded.auditLog,
  };
}

export async function withSignalPublicationLock<T>(fn: () => Promise<T> | T): Promise<T> {
  return withFileLock(getStoreFilePath(), fn);
}

function trimSignalsPreservingActive(signals: PublishedResearchSignal[], maxCount: number): PublishedResearchSignal[] {
  if (signals.length <= maxCount) return signals;
  const active = signals.filter((s) => ACTIVE_SIGNAL_STATES.has(s.state));
  const terminal = signals.filter((s) => !ACTIVE_SIGNAL_STATES.has(s.state));
  const remainingSlots = Math.max(0, maxCount - active.length);
  const kept = [...active, ...terminal.slice(0, remainingSlots)];
  return kept
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
    .slice(0, maxCount);
}

function writeStore(store: PersistedSignalStore): void {
  store.signals = trimSignalsPreservingActive(store.signals, MAX_STORED_SIGNALS);
  store.auditLog = store.auditLog.slice(0, MAX_AUDIT_RECORDS);
  store.updatedAt = new Date().toISOString();
  atomicWriteJsonFile(getStoreFilePath(), store, true);
}

function makeSignalId(seed: string, nowMs: number): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${seed}:${nowMs}:${crypto.randomBytes(6).toString('hex')}`)
    .digest('hex')
    .slice(0, 8)
    .toUpperCase();
  return `SIG-${nowMs.toString(36).toUpperCase()}-${hash}`;
}

function makeAuditId(nowMs: number): string {
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `AUD-${nowMs.toString(36).toUpperCase()}-${rand}`;
}

export function isActiveSignalState(state: SignalLifecycleState): boolean {
  return ACTIVE_SIGNAL_STATES.has(state);
}

export const PRE_ENTRY_SIGNAL_STATES = new Set<SignalLifecycleState>([
  'PUBLISHED',
  'PENDING_ENTRY',
]);

/**
 * Transitions any pre-entry signal (PUBLISHED or PENDING_ENTRY) whose expiresAt timestamp
 * has elapsed into EXPIRED with an immutable state-history entry.
 * Active triggered signals (ACTIVE_MONITORING, TARGET_1_OBSERVED, TARGET_2_OBSERVED) are
 * never force-expired by entry-window timeout and continue lifecycle monitoring.
 */
function applyExpirySweepInMemory(store: PersistedSignalStore, nowMs: number): number {
  const nowIso = new Date(nowMs).toISOString();
  let expiredCount = 0;

  for (const sig of store.signals) {
    if (!PRE_ENTRY_SIGNAL_STATES.has(sig.state)) continue;
    const expMs = Date.parse(sig.expiresAt);
    if (Number.isFinite(expMs) && expMs <= nowMs) {
      const prev = sig.state;
      sig.state = 'EXPIRED';
      sig.resolvedOutcome = 'EXPIRED';
      sig.updatedAt = nowIso;
      sig.stateHistory.push({
        fromState: prev,
        toState: 'EXPIRED',
        at: nowIso,
        reason: `Signal expired automatically after reaching expiry timestamp ${sig.expiresAt} without entry trigger`,
      });
      expiredCount += 1;
    }
  }

  return expiredCount;
}

export function expireStaleSignals(nowMs = Date.now()): {
  expiredCount: number;
  expiredSignals: PublishedResearchSignal[];
  summary: SignalStoreSummary;
} {
  const store = readStore();
  const prevExpiredIds = new Set(store.signals.filter((s) => s.state === 'EXPIRED').map((s) => s.signalId));
  const expiredCount = applyExpirySweepInMemory(store, nowMs);
  const summary = buildSummaryFromStore(store, nowMs);
  const expiredSignals: PublishedResearchSignal[] = [];
  if (expiredCount > 0) {
    writeStore(store);
    const emittedAt = new Date(nowMs).toISOString();
    for (const sig of store.signals) {
      if (sig.state === 'EXPIRED' && !prevExpiredIds.has(sig.signalId)) {
        expiredSignals.push(sig);
        realtimeEventBus.emit({
          type: 'signal:lifecycle',
          data: {
            signal: sig,
            summary,
            emittedAt,
            signal_approved: false,
            execution_enabled: false,
          },
        });
      }
    }
    realtimeEventBus.emit({
      type: 'scorecard:dirty',
      data: { reason: 'signals_expired', emittedAt },
    });
  }
  return {
    expiredCount,
    expiredSignals,
    summary,
  };
}

function buildSummaryFromStore(store: PersistedSignalStore, nowMs: number): SignalStoreSummary {
  let activeSignalsCount = 0;
  let expiredSignalsCount = 0;
  let closedSignalsCount = 0;

  for (const sig of store.signals) {
    if (isActiveSignalState(sig.state)) {
      activeSignalsCount += 1;
    } else if (sig.state === 'EXPIRED') {
      expiredSignalsCount += 1;
    } else {
      closedSignalsCount += 1;
    }
  }

  const activeCooldownsCount = computeActiveCooldowns(store.signals, nowMs).length;
  const noValidSignalAuditsCount = store.auditLog.filter((a) => a.outcome === 'NO_VALID_SIGNAL').length;

  return {
    totalSignals: store.signals.length,
    activeSignalsCount,
    expiredSignalsCount,
    closedSignalsCount,
    activeCooldownsCount,
    noValidSignalAuditsCount,
    lastPublishedAt: store.signals[0]?.publishedAt ?? null,
    storageType: 'SERVER_PERSISTENT',
    signal_approved: false,
    execution_enabled: false,
  };
}

function computeActiveCooldowns(
  signals: PublishedResearchSignal[],
  nowMs: number
): ActiveSignalCooldown[] {
  const latestByKey = new Map<string, ActiveSignalCooldown>();

  for (const sig of signals) {
    const cdMs = Date.parse(sig.cooldownUntil);
    if (!Number.isFinite(cdMs) || cdMs <= nowMs) continue;
    const key = `${sig.canonicalAssetId}:${sig.timeframe}:${sig.direction}`;
    const existing = latestByKey.get(key);
    const remainingSec = Math.max(1, Math.ceil((cdMs - nowMs) / 1000));
    if (!existing || Date.parse(existing.cooldownUntil) < cdMs) {
      latestByKey.set(key, {
        canonicalAssetId: sig.canonicalAssetId,
        timeframe: sig.timeframe,
        direction: sig.direction,
        signalId: sig.signalId,
        cooldownUntil: sig.cooldownUntil,
        remainingSec,
      });
    }
  }

  return Array.from(latestByKey.values()).sort((a, b) => b.remainingSec - a.remainingSec);
}

function isCandidateStrictlyPublishable(
  cand: AutomatedPipelineCandidateResult
): { ok: boolean; reason: string | null } {
  if (cand.overallOutcome !== 'QUALIFIED_RESEARCH_CANDIDATE') {
    return {
      ok: false,
      reason: `Candidate outcome is ${cand.overallOutcome} (must be QUALIFIED_RESEARCH_CANDIDATE)`,
    };
  }
  if (cand.candidateDirection !== 'LONG' && cand.candidateDirection !== 'SHORT') {
    return { ok: false, reason: 'Candidate lacks a valid LONG or SHORT direction' };
  }
  if (!cand.preferredExchange || !cand.preferredSymbol) {
    return { ok: false, reason: 'No verified preferred execution-quality venue selected' };
  }
  if (cand.verifierStatus !== 'PASS' || cand.verification.overallStatus !== 'PASS') {
    return {
      ok: false,
      reason: `Independent 13-check verifier did not pass (${cand.verifierStatus})`,
    };
  }
  if (
    !cand.riskPlan ||
    cand.riskPlan.status !== 'PASS' ||
    !cand.riskPlan.validGeometry ||
    cand.riskPlan.referenceEntry === null ||
    cand.riskPlan.entryZoneLow === null ||
    cand.riskPlan.entryZoneHigh === null ||
    cand.riskPlan.invalidationPrice === null ||
    cand.riskPlan.stopLossReference === null ||
    cand.riskPlan.stopDistancePct === null ||
    cand.riskPlan.primaryTargetPrice === null ||
    cand.riskPlan.riskRewardRatio === null ||
    cand.riskPlan.targets.length !== 3
  ) {
    return {
      ok: false,
      reason: 'Complete verified Phase F Entry/SL/T1-T2-T3 risk plan missing or failed',
    };
  }
  return { ok: true, reason: null };
}

/**
 * Evaluates a completed Phase E/F pipeline run and atomically publishes any strictly qualified
 * signals while enforcing:
 *  - Duplicate active signal suppression (same asset + timeframe + direction)
 *  - Opposite-direction active conflict prevention (same asset + timeframe, LONG vs SHORT)
 *  - Configurable per-(asset, timeframe, direction) cooldown (default 60 min)
 *  - Automatic expiry sweep of stale active signals
 *  - Explicit NO_VALID_SIGNAL audit trail when zero candidates qualify
 *
 * Always locks signal_approved=false and execution_enabled=false.
 */
export function publishPipelineRunSignals(
  run: AutomatedPipelineRunResult,
  options?: {
    config?: AutoSignalConfig;
    nowMs?: number;
  }
): SignalPublicationBatchResult {
  const nowMs = options?.nowMs ?? Date.now();
  const processedAt = new Date(nowMs).toISOString();
  const cfg = options?.config ?? loadAutoSignalConfig().config ?? DEFAULT_AUTO_SIGNAL_CONFIG;
  const cooldownMs = cfg.risk.cooldownMinutes * 60_000;
  const expiryMs = cfg.risk.signalExpiryMinutes * 60_000;

  const store = readStore();
  const expiredCount = applyExpirySweepInMemory(store, nowMs);

  const publishedSignals: PublishedResearchSignal[] = [];
  const auditRecords: SignalPublicationAuditRecord[] = [];
  let suppressedDuplicateCount = 0;
  let suppressedCooldownCount = 0;
  let suppressedConflictCount = 0;
  let rejectedNotQualifiedCount = 0;
  let noValidSignalRecord: SignalPublicationAuditRecord | null = null;

  const qualifiedCandidates = run.candidates.filter(
    (c) => c.overallOutcome === 'QUALIFIED_RESEARCH_CANDIDATE'
  );

  if (qualifiedCandidates.length === 0) {
    noValidSignalRecord = {
      auditId: makeAuditId(nowMs),
      pipelineRunId: run.pipelineRunId,
      recordedAt: processedAt,
      outcome: 'NO_VALID_SIGNAL',
      canonicalAssetId: null,
      direction: 'NONE',
      timeframe: run.timeframe,
      preferredExchange: null,
      signalId: null,
      conflictingSignalId: null,
      cooldownUntil: null,
      reason:
        run.noValidSignalNotice ??
        `NO VALID RESEARCH SIGNAL — evaluated ${run.evaluatedCount} assets (${run.profile}, ${run.timeframe}): 0 qualified, ${run.rejectedCount} rejected, ${run.blockedCount} blocked.`,
      signal_approved: false,
      execution_enabled: false,
    };
    auditRecords.push(noValidSignalRecord);
    store.auditLog.unshift(noValidSignalRecord);
    writeStore(store);

    return {
      pipelineRunId: run.pipelineRunId,
      processedAt,
      publishedCount: 0,
      suppressedDuplicateCount: 0,
      suppressedCooldownCount: 0,
      suppressedConflictCount: 0,
      rejectedNotQualifiedCount: 0,
      expiredCount,
      publishedSignals: [],
      auditRecords,
      noValidSignalRecord,
      signal_approved: false,
      execution_enabled: false,
    };
  }

  for (const cand of qualifiedCandidates) {
    const check = isCandidateStrictlyPublishable(cand);
    if (!check.ok) {
      rejectedNotQualifiedCount += 1;
      const rec: SignalPublicationAuditRecord = {
        auditId: makeAuditId(nowMs),
        pipelineRunId: run.pipelineRunId,
        recordedAt: processedAt,
        outcome: 'REJECTED_NOT_QUALIFIED',
        canonicalAssetId: cand.canonicalAssetId,
        direction: cand.candidateDirection,
        timeframe: cand.timeframe,
        preferredExchange: cand.preferredExchange,
        signalId: null,
        conflictingSignalId: null,
        cooldownUntil: null,
        reason: check.reason ?? 'Candidate failed strict publication safety guard',
        signal_approved: false,
        execution_enabled: false,
      };
      auditRecords.push(rec);
      store.auditLog.unshift(rec);
      continue;
    }

    const direction = cand.candidateDirection as 'LONG' | 'SHORT';
    const oppositeDirection: 'LONG' | 'SHORT' = direction === 'LONG' ? 'SHORT' : 'LONG';

    // 1. Duplicate active signal check (same asset + timeframe + direction)
    const activeSame = store.signals.find(
      (s) =>
        isActiveSignalState(s.state) &&
        s.canonicalAssetId === cand.canonicalAssetId &&
        s.timeframe === cand.timeframe &&
        s.direction === direction
    );
    if (activeSame) {
      suppressedDuplicateCount += 1;
      const rec: SignalPublicationAuditRecord = {
        auditId: makeAuditId(nowMs),
        pipelineRunId: run.pipelineRunId,
        recordedAt: processedAt,
        outcome: 'SUPPRESSED_DUPLICATE_ACTIVE',
        canonicalAssetId: cand.canonicalAssetId,
        direction,
        timeframe: cand.timeframe,
        preferredExchange: cand.preferredExchange,
        signalId: null,
        conflictingSignalId: activeSame.signalId,
        cooldownUntil: activeSame.cooldownUntil,
        reason: `Duplicate suppressed: active ${direction} signal ${activeSame.signalId} (${activeSame.state}) already exists for ${cand.canonicalAssetId} ${cand.timeframe}.`,
        signal_approved: false,
        execution_enabled: false,
      };
      auditRecords.push(rec);
      store.auditLog.unshift(rec);
      continue;
    }

    // 2. Opposite-direction active conflict check (same asset + timeframe)
    const activeOpposite = store.signals.find(
      (s) =>
        isActiveSignalState(s.state) &&
        s.canonicalAssetId === cand.canonicalAssetId &&
        s.timeframe === cand.timeframe &&
        s.direction === oppositeDirection
    );
    if (activeOpposite) {
      suppressedConflictCount += 1;
      const rec: SignalPublicationAuditRecord = {
        auditId: makeAuditId(nowMs),
        pipelineRunId: run.pipelineRunId,
        recordedAt: processedAt,
        outcome: 'SUPPRESSED_OPPOSITE_CONFLICT',
        canonicalAssetId: cand.canonicalAssetId,
        direction,
        timeframe: cand.timeframe,
        preferredExchange: cand.preferredExchange,
        signalId: null,
        conflictingSignalId: activeOpposite.signalId,
        cooldownUntil: activeOpposite.cooldownUntil,
        reason: `Opposite-direction conflict blocked: active ${oppositeDirection} signal ${activeOpposite.signalId} (${activeOpposite.state}) is still open on ${cand.canonicalAssetId} ${cand.timeframe}.`,
        signal_approved: false,
        execution_enabled: false,
      };
      auditRecords.push(rec);
      store.auditLog.unshift(rec);
      continue;
    }

    // 3. Cooldown enforcement (same asset + timeframe + direction, active OR terminal)
    const coolingSignal = store.signals.find((s) => {
      if (
        s.canonicalAssetId !== cand.canonicalAssetId ||
        s.timeframe !== cand.timeframe ||
        s.direction !== direction
      ) {
        return false;
      }
      const cdMs = Date.parse(s.cooldownUntil);
      return Number.isFinite(cdMs) && cdMs > nowMs;
    });
    if (coolingSignal) {
      suppressedCooldownCount += 1;
      const remMin = Math.max(1, Math.ceil((Date.parse(coolingSignal.cooldownUntil) - nowMs) / 60_000));
      const rec: SignalPublicationAuditRecord = {
        auditId: makeAuditId(nowMs),
        pipelineRunId: run.pipelineRunId,
        recordedAt: processedAt,
        outcome: 'SUPPRESSED_COOLDOWN',
        canonicalAssetId: cand.canonicalAssetId,
        direction,
        timeframe: cand.timeframe,
        preferredExchange: cand.preferredExchange,
        signalId: null,
        conflictingSignalId: coolingSignal.signalId,
        cooldownUntil: coolingSignal.cooldownUntil,
        reason: `Cooldown active for ${cand.canonicalAssetId} ${cand.timeframe} ${direction} (${remMin}m remaining until ${coolingSignal.cooldownUntil}, prior signal ${coolingSignal.signalId}).`,
        signal_approved: false,
        execution_enabled: false,
      };
      auditRecords.push(rec);
      store.auditLog.unshift(rec);
      continue;
    }

    // 3b. Portfolio exposure & concurrent signal cap check
    const activeSignalsNow = store.signals.filter((s) => isActiveSignalState(s.state));
    const exposureCheck = evaluatePortfolioExposure({
      activeSignals: activeSignalsNow,
      accountCapitalUsdt: cfg.risk.accountCapitalUsdt,
      riskPerTradePct: cfg.risk.riskPerTradePct,
      maxPortfolioExposurePct: cfg.risk.maxPortfolioExposurePct,
      maxConcurrentSignals: cfg.risk.maxConcurrentSignals,
    });
    if (!exposureCheck.canOpenNewSignal) {
      rejectedNotQualifiedCount += 1;
      const rec: SignalPublicationAuditRecord = {
        auditId: makeAuditId(nowMs),
        pipelineRunId: run.pipelineRunId,
        recordedAt: processedAt,
        outcome: 'REJECTED_NOT_QUALIFIED',
        canonicalAssetId: cand.canonicalAssetId,
        direction,
        timeframe: cand.timeframe,
        preferredExchange: cand.preferredExchange,
        signalId: null,
        conflictingSignalId: null,
        cooldownUntil: null,
        reason: exposureCheck.blockingReasons[0] ?? 'Portfolio exposure cap reached',
        signal_approved: false,
        execution_enabled: false,
      };
      auditRecords.push(rec);
      store.auditLog.unshift(rec);
      continue;
    }

    // 4. Publish new research signal atomically
    const rp = cand.riskPlan!;
    const signalId = makeSignalId(
      `${run.pipelineRunId}:${cand.canonicalAssetId}:${cand.timeframe}:${direction}`,
      nowMs
    );
    const expiresAt = rp.expiresAt ?? new Date(nowMs + expiryMs).toISOString();
    const cooldownUntil = new Date(nowMs + cooldownMs).toISOString();

    const preferredVenueEntry = cand.bestVenue?.venues.find(
      (v) => v.exchange === cand.preferredExchange
    );
    const researchMeta = {
      marketRegime: cand.marketRegime?.regime,
      regimeConfidence: cand.marketRegime?.confidenceScore,
      hierarchicalRegimePolicy: cand.hierarchicalRegime?.policyMode,
      hierarchicalRegimeDecision: cand.hierarchicalRegime?.decision,
      regime15m: cand.hierarchicalRegime?.tf15m.assessment.regime,
      regime1h: cand.hierarchicalRegime?.tf1h.assessment.regime,
      regime4h: cand.hierarchicalRegime?.tf4h.assessment.regime,
      htfAlignment: cand.hierarchicalRegime?.htfAlignment,
      strictConfirmationRequired: cand.hierarchicalRegime?.strictConfirmationRequired,
      entryPrecisionState: cand.entryPrecision?.state,
      earlySetupState: cand.earlySetup?.state ?? cand.entryPrecision?.earlySetupState,
      setupQualityScore: cand.earlySetup?.setupQuality.score,
      setupQualityGrade: cand.earlySetup?.setupQuality.grade,
      entryStrategy: `${cand.strategyEvaluation.configSnapshot.structureConfirmationMode}_${direction}`,
      liquiditySweepDetected: (cand.liquidityIntelligence?.sweeps.length ?? 0) > 0,
      stopHuntDetected: (cand.liquidityIntelligence?.stopHunts.length ?? 0) > 0,
      orderBookBias: cand.liquidityIntelligence?.orderBookImbalance.bias,
      recommendedPositionUsdt: rp.positionSizing?.recommendedPositionUsdt,
      riskPerTradePct: rp.positionSizing?.riskPerTradePct ?? cfg.risk.riskPerTradePct,
      instrumentVerified: cand.verification.instrumentIdentityVerified === true,
      structuralTargetsOnly: rp.structuralTargetsOnly ?? true,
      entryDeviationPct: rp.entryDeviationPct ?? cand.entryPrecision?.entryDeviationPct ?? null,
      atrPct: cand.marketRegime?.supportingEvidence.atrRelativePct ?? null,
      bbWidthPct: cand.marketRegime?.supportingEvidence.bbWidthPct ?? null,
      visibleDepthUsdt: preferredVenueEntry?.visibleDepthUsdt ?? null,
      bosConfirmed: cand.entryPrecision?.bosConfirmed ?? undefined,
      chochConfirmed: cand.entryPrecision?.chochConfirmed ?? undefined,
      lateEntryDetected: cand.entryPrecision?.lateEntry?.isLateEntry ?? cand.earlySetup?.lateEntry?.isLateEntry ?? false,
      structurallyExtended: cand.entryPrecision?.lateEntry?.structurallyExtended ?? false,
      breakoutExtensionAtr: cand.entryPrecision?.lateEntry?.breakoutExtensionAtr ?? null,
      swingExtensionAtr: cand.entryPrecision?.lateEntry?.swingExtensionAtr ?? null,
      failedBreakoutDetected: cand.earlySetup?.failedBreakoutDetected ?? false,
      failedRetestDetected: cand.earlySetup?.failedRetestDetected ?? false,
      opposingChochDetected: false,
      structuralInvalidated: false,
    };

    const published: PublishedResearchSignal = {
      signalId,
      pipelineRunId: run.pipelineRunId,
      verificationId: cand.verificationId,
      configVersion: run.configVersion,
      configHash: run.configHash,
      canonicalAssetId: cand.canonicalAssetId,
      assetName: cand.assetName,
      profiles: [...cand.profiles],
      preferredExchange: cand.preferredExchange!,
      preferredSymbol: cand.preferredSymbol!,
      timeframe: cand.timeframe,
      direction,
      state: 'PUBLISHED',
      publishedAt: processedAt,
      expiresAt,
      cooldownUntil,
      updatedAt: processedAt,
      referenceEntry: rp.referenceEntry!,
      entryZoneLow: rp.entryZoneLow!,
      entryZoneHigh: rp.entryZoneHigh!,
      entryTrigger: rp.entryTrigger ?? `${direction} reference entry ${rp.referenceEntry}`,
      invalidationPrice: rp.invalidationPrice!,
      stopLossReference: rp.stopLossReference!,
      stopDistancePct: rp.stopDistancePct!,
      targets: rp.targets.map((t) => ({ ...t })),
      primaryTargetPrice: rp.primaryTargetPrice!,
      riskRewardRatio: rp.riskRewardRatio!,
      spreadBps: cand.spreadBps,
      estimatedSlippageBps: cand.estimatedSlippageBps,
      adverseFundingCostBps: cand.adverseFundingCostBps,
      mtfStatus: cand.mtfStatus,
      confluenceAligned: cand.confluenceAligned,
      retestObserved: cand.retestObserved,
      rationale: [...rp.rationale],
      invalidationConditions: [...rp.invalidationConditions],
      stateHistory: [
        {
          fromState: null,
          toState: 'PUBLISHED',
          at: processedAt,
          reason: `Published after passing all 8 pipeline stages and Independent Research Verifier (${cand.verificationId}) on ${cand.preferredExchange!.toUpperCase()} (${cand.preferredSymbol}).`,
          observedPrice: rp.currentMarketPrice ?? rp.referenceEntry,
        },
      ],
      researchMeta,
      disclaimer: SIGNAL_DISCLAIMER,
      signal_approved: false,
      execution_enabled: false,
    };

    store.signals.unshift(published);
    publishedSignals.push(published);

    const rec: SignalPublicationAuditRecord = {
      auditId: makeAuditId(nowMs),
      pipelineRunId: run.pipelineRunId,
      recordedAt: processedAt,
      outcome: 'PUBLISHED',
      canonicalAssetId: cand.canonicalAssetId,
      direction,
      timeframe: cand.timeframe,
      preferredExchange: cand.preferredExchange,
      signalId,
      conflictingSignalId: null,
      cooldownUntil,
      reason: `Published ${direction} research signal ${signalId} for ${cand.canonicalAssetId} (${cand.timeframe}) on ${cand.preferredExchange!.toUpperCase()} — 1:${rp.riskRewardRatio!.toFixed(2)} R:R (signal_approved=false).`,
      signal_approved: false,
      execution_enabled: false,
    };
    auditRecords.push(rec);
    store.auditLog.unshift(rec);
  }

  writeStore(store);

  const summary = buildSummaryFromStore(store, nowMs);
  for (const sig of publishedSignals) {
    realtimeEventBus.emit({
      type: 'signal:published',
      data: {
        signal: sig,
        summary,
        emittedAt: processedAt,
        signal_approved: false,
        execution_enabled: false,
      },
    });
  }
  if (publishedSignals.length > 0 || expiredCount > 0) {
    realtimeEventBus.emit({
      type: 'scorecard:dirty',
      data: { reason: 'pipeline_published', emittedAt: processedAt },
    });
  }

  return {
    pipelineRunId: run.pipelineRunId,
    processedAt,
    publishedCount: publishedSignals.length,
    suppressedDuplicateCount,
    suppressedCooldownCount,
    suppressedConflictCount,
    rejectedNotQualifiedCount,
    expiredCount,
    publishedSignals,
    auditRecords,
    noValidSignalRecord,
    signal_approved: false,
    execution_enabled: false,
  };
}

export function listPublishedSignals(options?: {
  activeOnly?: boolean;
  direction?: 'LONG' | 'SHORT';
  asset?: string;
  state?: SignalLifecycleState;
  limit?: number;
  nowMs?: number;
}): {
  signals: PublishedResearchSignal[];
  summary: SignalStoreSummary;
  activeCooldowns: ActiveSignalCooldown[];
  signal_approved: false;
  execution_enabled: false;
} {
  const nowMs = options?.nowMs ?? Date.now();
  const store = readStore();

  let filtered = store.signals;
  if (options?.activeOnly) {
    filtered = filtered.filter((s) => isActiveSignalState(s.state));
  }
  if (options?.direction) {
    filtered = filtered.filter((s) => s.direction === options.direction);
  }
  if (options?.asset) {
    const target = options.asset.toUpperCase().trim();
    filtered = filtered.filter((s) => s.canonicalAssetId === target);
  }
  if (options?.state) {
    filtered = filtered.filter((s) => s.state === options.state);
  }

  const limit = Math.max(1, Math.min(2000, options?.limit ?? 50));

  return {
    signals: filtered.slice(0, limit),
    summary: buildSummaryFromStore(store, nowMs),
    activeCooldowns: computeActiveCooldowns(store.signals, nowMs),
    signal_approved: false,
    execution_enabled: false,
  };
}

export function getPublishedSignalById(
  signalId: string,
  _nowMs = Date.now()
): PublishedResearchSignal | null {
  const store = readStore();
  return store.signals.find((s) => s.signalId === signalId) ?? null;
}

export function getSignalPublicationAudit(options?: {
  outcome?: SignalPublicationAuditRecord['outcome'];
  limit?: number;
  nowMs?: number;
}): {
  records: SignalPublicationAuditRecord[];
  summary: SignalStoreSummary;
  signal_approved: false;
  execution_enabled: false;
} {
  const nowMs = options?.nowMs ?? Date.now();
  const store = readStore();

  let records = store.auditLog;
  if (options?.outcome) {
    records = records.filter((r) => r.outcome === options.outcome);
  }
  const limit = Math.max(1, Math.min(500, options?.limit ?? 60));

  return {
    records: records.slice(0, limit),
    summary: buildSummaryFromStore(store, nowMs),
    signal_approved: false,
    execution_enabled: false,
  };
}

/**
 * Allows Phase H (or controlled lifecycle transitions) to persist an immutable state transition
 * on an existing published signal.
 */
export function transitionPublishedSignalState(params: {
  signalId: string;
  toState: SignalLifecycleState;
  reason: string;
  observedPrice?: number | null;
  candleTime?: number | null;
  nowMs?: number;
}): PublishedResearchSignal | null {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const store = readStore();
  const target = store.signals.find((s) => s.signalId === params.signalId);
  if (!target) return null;
  if (target.state === params.toState) return target;

  const fromState = target.state;
  target.state = params.toState;
  target.updatedAt = nowIso;
  target.stateHistory.push({
    fromState,
    toState: params.toState,
    at: nowIso,
    reason: params.reason,
    observedPrice: params.observedPrice ?? null,
    candleTime: params.candleTime ?? null,
  });

  writeStore(store);
  return target;
}

/**
 * Atomically appends one or more verified Phase H lifecycle transitions and telemetry updates
 * to a persisted signal without mutating or erasing any prior stateHistory entries.
 */
export function applySignalLifecycleUpdate(params: {
  signalId: string;
  newState: SignalLifecycleState;
  transitions: SignalStateTransition[];
  entryObservedAt?: string | null;
  entryObservedPrice?: number | null;
  lastMonitoredAt: string;
  lastEvaluatedCandleTime?: number | null;
  highestObservedPrice?: number | null;
  lowestObservedPrice?: number | null;
  targetsObserved?: Array<'T1' | 'T2' | 'T3'>;
  resolvedOutcome?: SignalResolvedOutcome | null;
}): PublishedResearchSignal | null {
  const store = readStore();
  const target = store.signals.find((s) => s.signalId === params.signalId);
  if (!target) return null;

  target.state = params.newState;
  target.updatedAt = params.lastMonitoredAt;
  target.lastMonitoredAt = params.lastMonitoredAt;

  if (params.entryObservedAt !== undefined) target.entryObservedAt = params.entryObservedAt;
  if (params.entryObservedPrice !== undefined) target.entryObservedPrice = params.entryObservedPrice;
  if (params.lastEvaluatedCandleTime !== undefined) {
    target.lastEvaluatedCandleTime = params.lastEvaluatedCandleTime;
  }
  if (params.highestObservedPrice !== undefined) target.highestObservedPrice = params.highestObservedPrice;
  if (params.lowestObservedPrice !== undefined) target.lowestObservedPrice = params.lowestObservedPrice;
  if (params.targetsObserved !== undefined) target.targetsObserved = [...params.targetsObserved];
  if (params.resolvedOutcome !== undefined) target.resolvedOutcome = params.resolvedOutcome;

  if (params.transitions.length > 0) {
    target.stateHistory.push(...params.transitions);
  }

  writeStore(store);

  if (params.transitions.length > 0) {
    const summary = buildSummaryFromStore(store, Date.now());
    realtimeEventBus.emit({
      type: 'signal:lifecycle',
      data: {
        signal: target,
        summary,
        emittedAt: params.lastMonitoredAt,
        signal_approved: false,
        execution_enabled: false,
      },
    });
    realtimeEventBus.emit({
      type: 'scorecard:dirty',
      data: { reason: `lifecycle_${target.state}`, emittedAt: params.lastMonitoredAt },
    });
  }

  return target;
}

/**
 * Explicitly closes an active research signal (manual archival -> CLOSED) with an immutable audit entry.
 * Refuses to overwrite already-terminal signals.
 */
export function closePublishedSignalManually(
  signalId: string,
  reason: string,
  nowMs = Date.now()
): { ok: boolean; error?: string; signal?: PublishedResearchSignal } {
  const store = readStore();
  const target = store.signals.find((s) => s.signalId === signalId);
  if (!target) {
    return { ok: false, error: `Published signal ${signalId} not found` };
  }
  if (!isActiveSignalState(target.state)) {
    return {
      ok: false,
      error: `Signal ${signalId} is already in terminal state ${target.state} and cannot be manually closed`,
    };
  }

  const nowIso = new Date(nowMs).toISOString();
  const prev = target.state;
  target.state = 'CLOSED';
  target.resolvedOutcome = 'MANUAL_CLOSED';
  target.updatedAt = nowIso;
  target.lastMonitoredAt = nowIso;
  target.stateHistory.push({
    fromState: prev,
    toState: 'CLOSED',
    at: nowIso,
    reason: `Manual archival close: ${reason}`,
  });

  writeStore(store);
  const summary = buildSummaryFromStore(store, nowMs);
  realtimeEventBus.emit({
    type: 'signal:lifecycle',
    data: {
      signal: target,
      summary,
      emittedAt: nowIso,
      signal_approved: false,
      execution_enabled: false,
    },
  });
  realtimeEventBus.emit({
    type: 'scorecard:dirty',
    data: { reason: 'manual_close', emittedAt: nowIso },
  });
  return { ok: true, signal: target };
}

export function getActiveSignalCooldowns(nowMs = Date.now()): ActiveSignalCooldown[] {
  const store = readStore();
  return computeActiveCooldowns(store.signals, nowMs);
}

export function getSignalStoreSummary(nowMs = Date.now()): SignalStoreSummary {
  const store = readStore();
  return buildSummaryFromStore(store, nowMs);
}

export function clearSignalPublicationStoreForTests(): void {
  const filePath = getStoreFilePath();
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

export function getAllSignalsForCloudSnapshot(limit = MAX_STORED_SIGNALS): PublishedResearchSignal[] {
  const store = readStore();
  const clamped = Math.max(1, Math.min(MAX_STORED_SIGNALS, Math.round(limit)));
  return store.signals.slice(0, clamped);
}

function isValidCloudSignalRecord(raw: unknown): raw is PublishedResearchSignal {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Partial<PublishedResearchSignal>;
  return (
    typeof s.signalId === 'string' &&
    s.signalId.length > 0 &&
    typeof s.canonicalAssetId === 'string' &&
    typeof s.preferredExchange === 'string' &&
    typeof s.preferredSymbol === 'string' &&
    typeof s.timeframe === 'string' &&
    (s.direction === 'LONG' || s.direction === 'SHORT') &&
    typeof s.state === 'string' &&
    typeof s.publishedAt === 'string' &&
    typeof s.updatedAt === 'string' &&
    typeof s.referenceEntry === 'number' &&
    Number.isFinite(s.referenceEntry) &&
    typeof s.stopLossReference === 'number' &&
    Number.isFinite(s.stopLossReference) &&
    Array.isArray(s.targets)
  );
}

export function restoreSignalsFromCloudSnapshot(incomingSignals: unknown[]): {
  restoredCount: number;
  upgradedCount: number;
  totalCount: number;
} {
  if (!Array.isArray(incomingSignals) || incomingSignals.length === 0) {
    const existing = readStore();
    return { restoredCount: 0, upgradedCount: 0, totalCount: existing.signals.length };
  }

  const store = readStore();
  const byId = new Map<string, PublishedResearchSignal>();
  for (const sig of store.signals) {
    byId.set(sig.signalId, sig);
  }

  let restoredCount = 0;
  let upgradedCount = 0;

  for (const candidate of incomingSignals.slice(0, MAX_STORED_SIGNALS)) {
    if (!isValidCloudSignalRecord(candidate)) continue;

    const normalized: PublishedResearchSignal = {
      ...candidate,
      stateHistory: Array.isArray(candidate.stateHistory) ? [...candidate.stateHistory] : [],
      targets: candidate.targets.map((t) => ({ ...t })),
      disclaimer: candidate.disclaimer || SIGNAL_DISCLAIMER,
      signal_approved: false,
      execution_enabled: false,
    };

    const existing = byId.get(normalized.signalId);
    if (!existing) {
      byId.set(normalized.signalId, normalized);
      restoredCount += 1;
      continue;
    }

    const cloudHistoryLen = normalized.stateHistory.length;
    const localHistoryLen = Array.isArray(existing.stateHistory) ? existing.stateHistory.length : 0;
    const cloudUpdatedMs = Date.parse(normalized.updatedAt);
    const localUpdatedMs = Date.parse(existing.updatedAt);

    const cloudIsNewer =
      cloudHistoryLen > localHistoryLen ||
      (cloudHistoryLen === localHistoryLen &&
        Number.isFinite(cloudUpdatedMs) &&
        (!Number.isFinite(localUpdatedMs) || cloudUpdatedMs > localUpdatedMs));

    if (cloudIsNewer) {
      byId.set(normalized.signalId, normalized);
      upgradedCount += 1;
    }
  }

  if (restoredCount > 0 || upgradedCount > 0) {
    store.signals = Array.from(byId.values())
      .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
      .slice(0, MAX_STORED_SIGNALS);
    writeStore(store);
    realtimeEventBus.emit({
      type: 'scorecard:dirty',
      data: { reason: 'cloud_restore', emittedAt: new Date().toISOString() },
    });
  }

  return {
    restoredCount,
    upgradedCount,
    totalCount: store.signals.length,
  };
}


import crypto from 'crypto';
import type {
  AutomatedCandidateDescriptor,
  AutomatedPipelineCandidateResult,
  AutomatedPipelineRunResult,
  AutoSignalConfig,
  BestVenueSelectionResult,
  BtcDependencyResult,
  CandidateDirection,
  CheckStatus,
  CorrelationFilterResult,
  ExchangeId,
  FundingSnapshot,
  OhlcvCandle,
  OrderBookSnapshot,
  PipelineCandidateOutcome,
  PipelineStageCheck,
  PrimaryTimeframe,
  ProfileEvaluationQuotas,
  ProfileQueueCounts,
  ProfileQueues,
  ProfileScanMetrics,
  ProfileScanMetricsMap,
  RegimePolicyMode,
  ReversalIntelligenceResult,
  ScannerProfileKey,
  ScanProfileMode,
  SkippedCandidateRecord,
  TrendPolicyMode,
} from '../../src/types/market.ts';
import { TIMEFRAME_MS } from '../../src/types/market.ts';
import {
  fetchCandlesForExchange,
  fetchVenueExecutionSnapshot,
  getAllExchangeContracts,
} from '../providers/index.ts';
import {
  computeAutoSignalConfigHash,
  DEFAULT_AUTO_SIGNAL_CONFIG,
  loadAutoSignalConfig,
} from '../storage/signalConfigStore.ts';
import {
  publishPipelineRunSignals,
  listPublishedSignals,
  withSignalPublicationLock,
} from '../storage/signalPublicationStore.ts';
import { runAutomatedCandidateDiscovery, type DiscoveryRunOverrides } from './candidateDiscovery.ts';
import { evaluateConfluence } from './confluence.ts';
import { evaluatePortfolioCorrelation } from './correlationFilter.ts';
import { validateMarketDataQuality } from './dataQuality.ts';
import { evaluateEntryPrecision } from './entryPrecision.ts';
import { evaluateFundingConfirmation } from './funding.ts';
import { runTechnicalAnalysis } from './indicators.ts';
import {
  analyzeLiquidityIntelligence,
  evaluateLiquidityAndSlippage,
  smcConfigToLiquidityIntelConfig,
} from './liquidity.ts';
import {
  computeBtcDependency,
  evaluateHierarchicalMarketRegime,
  evaluateMarketRegime,
  isDirectionAllowedInHierarchicalRegime,
  isDirectionAllowedInRegime,
} from './marketRegime.ts';
import { evaluateReversalIntelligence } from './reversalIntelligence.ts';
import { evaluateMtfConfirmation, MTF_STACKS } from './mtf.ts';
import { evaluateTrendArchitecture } from './trendArchitecture.ts';
import { buildCanonicalInstrumentMapping } from './normalization.ts';
import {
  buildMultiTargetRiskPlan,
  DEFAULT_TAKER_FEE_BPS_PER_SIDE,
  derivePerSideSlippageFromMidQuote,
} from './riskGeometryEngine.ts';
import { buildResearchSetup } from './riskSetup.ts';
import { detectEarlySetupLayer, evaluateSignalStrategy } from './signalStrategy.ts';
import { coordinateStrategies } from './strategies/strategyCoordinator.ts';
import {
  dispatchPublishedSignalAlerts,
  dispatchSystemFailureAlert,
  recordEarlySetupAlerts,
  withEarlySetupAlertsLock,
} from './signalNotifier.ts';
import { analyzeMarketStructure, smcConfigToStructureOptions } from './structure.ts';
import { rankBestExecutionVenue, type VenueSnapshotInput } from './venueSelector.ts';
import { runIndependentResearchVerification } from './verifier.ts';

export interface CandidatePipelineSnapshotInput {
  candidate: AutomatedCandidateDescriptor;
  timeframe: PrimaryTimeframe;
  analysisExchange: ExchangeId;
  analysisSymbol: string;
  lowerCandles: OhlcvCandle[];
  primaryCandles: OhlcvCandle[];
  higherCandles: OhlcvCandle[];
  candles15m?: OhlcvCandle[];
  candles1h?: OhlcvCandle[];
  candles4h?: OhlcvCandle[];
  lowerError?: string | null;
  primaryError?: string | null;
  higherError?: string | null;
  error15m?: string | null;
  error1h?: string | null;
  error4h?: string | null;
  regimePolicy?: RegimePolicyMode;
  /** Default: PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H. LEGACY_MANDATORY_4H is opt-in strictly for historical comparison. */
  trendPolicy?: TrendPolicyMode;
  venueSnapshots: VenueSnapshotInput[];
  activeAssetCandles?: Map<string, OhlcvCandle[]>;
  btcCandles?: OhlcvCandle[];
  config?: AutoSignalConfig;
  /** Optional explicit strategy selection mode. Defaults to 'LEGACY' for backward compatibility with existing tests; coordinator conflicts always fail closed. */
  strategyMode?: 'LEGACY' | 'COORDINATED';
  /** Optional arbitration policy passed through to coordinateStrategies (defaults to FAIL_CLOSED_WITHOUT_OOS). */
  selectionPolicy?: 'FAIL_CLOSED_WITHOUT_OOS' | 'DOCUMENTED_PRIORITY';
  nowMs?: number;
}

const pipelineHistory: AutomatedPipelineRunResult[] = [];
const MAX_PIPELINE_HISTORY = 20;
let rotationCursors: ProfileQueueCounts = { major: 0, midCap: 0, microCap: 0 };

export function getLatestPipelineRun(): AutomatedPipelineRunResult | null {
  return pipelineHistory[0] ?? null;
}

export function getPipelineRunHistory(): AutomatedPipelineRunResult[] {
  return [...pipelineHistory];
}

export function getPipelineRotationCursors(): ProfileQueueCounts {
  return { ...rotationCursors };
}

export function clearPipelineHistoryForTests(): void {
  pipelineHistory.length = 0;
  rotationCursors = { major: 0, midCap: 0, microCap: 0 };
}

/**
 * Pure deterministic fair 3-queue round-robin selector.
 * Ensures:
 *  - Separate Major, Mid-Cap, and Micro-Cap queues
 *  - Zero duplicate assets across queues (Major > Mid-Cap > Micro-Cap precedence)
 *  - No profile can starve another when maxEvaluations >= number of non-empty queues
 *  - Unused slots from an empty/smaller queue are redistributed fairly round-robin
 *  - Independent persistent cursors rotate waiting candidates across scan cycles
 *  - Every unpicked candidate is explicitly recorded in skippedCandidates with reason
 */
export function selectFairThreeProfileQueue(params: {
  queues: ProfileQueues;
  maxEvaluations: number;
  quotas?: Partial<ProfileEvaluationQuotas>;
  cursors?: Partial<ProfileQueueCounts>;
}): {
  selected: Array<{ candidate: AutomatedCandidateDescriptor; profile: ScannerProfileKey }>;
  nextCursors: ProfileQueueCounts;
  skipped: SkippedCandidateRecord[];
  queuesWaiting: ProfileQueueCounts;
} {
  const maxEval = Math.max(1, Math.floor(params.maxEvaluations));
  const rawQuotas: ProfileEvaluationQuotas = {
    major: Math.max(0, Math.floor(params.quotas?.major ?? 5)),
    midCap: Math.max(0, Math.floor(params.quotas?.midCap ?? 7)),
    microCap: Math.max(0, Math.floor(params.quotas?.microCap ?? 6)),
  };
  const startCursors: ProfileQueueCounts = {
    major: Math.max(0, Math.floor(params.cursors?.major ?? 0)),
    midCap: Math.max(0, Math.floor(params.cursors?.midCap ?? 0)),
    microCap: Math.max(0, Math.floor(params.cursors?.microCap ?? 0)),
  };

  const skipped: SkippedCandidateRecord[] = [];
  const seenAssets = new Set<string>();

  const dedupeQueue = (
    items: AutomatedCandidateDescriptor[],
    profile: ScannerProfileKey
  ): AutomatedCandidateDescriptor[] => {
    const out: AutomatedCandidateDescriptor[] = [];
    for (const item of items) {
      if (seenAssets.has(item.canonicalAssetId)) {
        skipped.push({
          canonicalAssetId: item.canonicalAssetId,
          profile,
          reason: 'DEDUPED_ACROSS_PROFILES',
          detail: `Already assigned to a higher-precedence profile queue in this cycle`,
        });
        continue;
      }
      seenAssets.add(item.canonicalAssetId);
      out.push(item);
    }
    return out;
  };

  const cleanQueues: Record<ScannerProfileKey, AutomatedCandidateDescriptor[]> = {
    MAJOR_COINS: dedupeQueue(params.queues.major, 'MAJOR_COINS'),
    MID_CAP: dedupeQueue(params.queues.midCap, 'MID_CAP'),
    MICRO_CAP: dedupeQueue(params.queues.microCap, 'MICRO_CAP'),
  };

  const keys: ScannerProfileKey[] = ['MAJOR_COINS', 'MID_CAP', 'MICRO_CAP'];
  const quotaByKey: Record<ScannerProfileKey, number> = {
    MAJOR_COINS: rawQuotas.major,
    MID_CAP: rawQuotas.midCap,
    MICRO_CAP: rawQuotas.microCap,
  };
  const cursorByKey: Record<ScannerProfileKey, number> = {
    MAJOR_COINS: startCursors.major,
    MID_CAP: startCursors.midCap,
    MICRO_CAP: startCursors.microCap,
  };

  const nonEmptyKeys = keys.filter((k) => cleanQueues[k].length > 0);
  const selectedByKey: Record<ScannerProfileKey, AutomatedCandidateDescriptor[]> = {
    MAJOR_COINS: [],
    MID_CAP: [],
    MICRO_CAP: [],
  };
  const pickedSet = new Set<string>();

  // Helper to pull next rotated item from a specific queue
  const pullOne = (k: ScannerProfileKey): boolean => {
    const q = cleanQueues[k];
    if (selectedByKey[k].length >= q.length) return false;
    const baseIdx = cursorByKey[k] % q.length;
    for (let offset = 0; offset < q.length; offset += 1) {
      const idx = (baseIdx + offset) % q.length;
      const cand = q[idx];
      if (!pickedSet.has(cand.canonicalAssetId)) {
        pickedSet.add(cand.canonicalAssetId);
        selectedByKey[k].push(cand);
        return true;
      }
    }
    return false;
  };

  // Phase 1: Guarantee at least 1 slot to each non-empty queue (fairness floor)
  let totalSelected = 0;
  for (const k of nonEmptyKeys) {
    if (totalSelected >= maxEval) break;
    if (pullOne(k)) totalSelected += 1;
  }

  // Phase 2: Fill proportional per-profile quotas in round-robin order so no queue dominates
  const totalQuota = nonEmptyKeys.reduce((acc, k) => acc + Math.max(quotaByKey[k], 1), 0);
  const targetByKey: Record<ScannerProfileKey, number> = {
    MAJOR_COINS: 0,
    MID_CAP: 0,
    MICRO_CAP: 0,
  };
  for (const k of nonEmptyKeys) {
    const share = Math.max(1, Math.floor((maxEval * Math.max(quotaByKey[k], 1)) / Math.max(totalQuota, 1)));
    targetByKey[k] = Math.min(cleanQueues[k].length, share);
  }

  let progressed = true;
  while (totalSelected < maxEval && progressed) {
    progressed = false;
    for (const k of nonEmptyKeys) {
      if (totalSelected >= maxEval) break;
      if (selectedByKey[k].length < targetByKey[k] && pullOne(k)) {
        totalSelected += 1;
        progressed = true;
      }
    }
  }

  // Phase 3: Redistribute any remaining slots (e.g., empty/small queues) fairly round-robin
  progressed = true;
  while (totalSelected < maxEval && progressed) {
    progressed = false;
    for (const k of nonEmptyKeys) {
      if (totalSelected >= maxEval) break;
      if (pullOne(k)) {
        totalSelected += 1;
        progressed = true;
      }
    }
  }

  // Interleave final execution order round-robin across profiles (never all Major first)
  const selected: Array<{ candidate: AutomatedCandidateDescriptor; profile: ScannerProfileKey }> = [];
  const maxLen = Math.max(
    selectedByKey.MAJOR_COINS.length,
    selectedByKey.MID_CAP.length,
    selectedByKey.MICRO_CAP.length
  );
  for (let i = 0; i < maxLen; i += 1) {
    for (const k of keys) {
      const c = selectedByKey[k][i];
      if (c) selected.push({ candidate: c, profile: k });
    }
  }

  // Advance independent cursors and record skipped waiting candidates
  const nextCursors: ProfileQueueCounts = {
    major:
      cleanQueues.MAJOR_COINS.length > 0
        ? (startCursors.major + selectedByKey.MAJOR_COINS.length) % cleanQueues.MAJOR_COINS.length
        : 0,
    midCap:
      cleanQueues.MID_CAP.length > 0
        ? (startCursors.midCap + selectedByKey.MID_CAP.length) % cleanQueues.MID_CAP.length
        : 0,
    microCap:
      cleanQueues.MICRO_CAP.length > 0
        ? (startCursors.microCap + selectedByKey.MICRO_CAP.length) % cleanQueues.MICRO_CAP.length
        : 0,
  };

  for (const k of keys) {
    const q = cleanQueues[k];
    for (const cand of q) {
      if (!pickedSet.has(cand.canonicalAssetId)) {
        skipped.push({
          canonicalAssetId: cand.canonicalAssetId,
          profile: k,
          reason: selectedByKey[k].length >= targetByKey[k] ? 'QUEUE_ROTATION_WAITING' : 'QUOTA_FULL',
          detail: `Waiting in ${k} rotation queue (selected ${selectedByKey[k].length}/${q.length} this cycle; maxEval=${maxEval})`,
        });
      }
    }
  }

  return {
    selected,
    nextCursors,
    skipped,
    queuesWaiting: {
      major: Math.max(0, cleanQueues.MAJOR_COINS.length - selectedByKey.MAJOR_COINS.length),
      midCap: Math.max(0, cleanQueues.MID_CAP.length - selectedByKey.MID_CAP.length),
      microCap: Math.max(0, cleanQueues.MICRO_CAP.length - selectedByKey.MICRO_CAP.length),
    },
  };
}

/**
 * Pure deterministic end-to-end Phase E pipeline evaluation for a single verified candidate:
 *  Stage 1: Data Quality Gate (closed candles >= 60, no gaps/dups/staleness)
 *  Stage 2: Technical Indicators, Market Structure & MTF Confirmation
 *  Stage 3: Phase B 10-Condition Explainable Strategy + Minimum Confluence
 *  Stage 4: Phase C Multi-Exchange Preferred Venue Selection (Liquidity, Slippage, Depth, Funding)
 *  Stage 5: Risk Geometry & R:R Validation (anchored to confirmed swing structure)
 *  Stage 6: Independent 13-Check Research Verifier (recomputed from raw evidence on preferred venue)
 *
 * Missing, inconsistent, or failed mandatory filters always fail closed.
 * Never sets signal_approved = true or execution_enabled = true.
 */
export function evaluateCandidatePipelineFromSnapshot(
  input: CandidatePipelineSnapshotInput
): AutomatedPipelineCandidateResult {
  const nowMs = input.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const config = input.config ?? DEFAULT_AUTO_SIGNAL_CONFIG;
  const eq = config.executionQuality;
  const rk = config.risk;

  const liquidityConfig = {
    testNotionalUsdt: eq.testNotionalUsdt,
    maxSpreadBps: eq.maxSpreadBps,
    maxSlippageBps: eq.maxSlippageBps,
    minVisibleDepthUsdt: eq.minVisibleDepthUsdt,
    maxOrderBookAgeSec: eq.maxOrderBookAgeSec,
  };
  const fundingConfig = {
    maxAdverseFundingBps: eq.maxAdverseFundingBps,
  };

  // Stage 1: Primary Closed-Candle Data Quality Gate
  const primaryErrors = input.primaryError ? [input.primaryError] : [];
  const { report: dataQuality, validClosedCandles } = validateMarketDataQuality(input.primaryCandles, {
    timeframe: input.timeframe,
    minClosedCandles: 60,
    maxOrderBookAgeSec: eq.maxOrderBookAgeSec,
    providerErrors: primaryErrors,
    nowMs,
    requireOrderBook: false,
  });

  // Fail closed: do not run indicators, regime, or market structure if primary closed candles fail data quality
  const technical = dataQuality.passed ? runTechnicalAnalysis(validClosedCandles) : null;
  const structure = dataQuality.passed
    ? analyzeMarketStructure(validClosedCandles, smcConfigToStructureOptions(config.strategy.smc))
    : null;

  // Phase 2: Dedicated Single-TF & Hierarchical 15M/1H/4H Market Regime Engine
  const marketRegime = evaluateMarketRegime({
    closedCandles: validClosedCandles,
    technical,
    structure,
    timeframe: input.timeframe,
    nowMs,
    enforceFreshness: false,
  });

  const mtfStack = MTF_STACKS[input.timeframe];
  const resolveStackSeries = (tf: '15m' | '1h' | '4h') => {
    if (input.timeframe === tf) {
      return { candles: input.primaryCandles, error: input.primaryError };
    }
    if (mtfStack.lower === tf) {
      return { candles: input.lowerCandles, error: input.lowerError };
    }
    if (mtfStack.higher === tf) {
      return { candles: input.higherCandles, error: input.higherError };
    }
    return { candles: undefined, error: undefined };
  };

  const s15 = resolveStackSeries('15m');
  const s1h = resolveStackSeries('1h');
  const s4h = resolveStackSeries('4h');

  const rawCandles15m = input.candles15m ?? s15.candles;
  const rawCandles1h = input.candles1h ?? s1h.candles;
  const rawCandles4h = input.candles4h ?? s4h.candles;
  const rawError15m = input.error15m ?? s15.error;
  const rawError1h = input.error1h ?? s1h.error;
  const rawError4h = input.error4h ?? s4h.error;

  const regimePolicy: RegimePolicyMode =
    input.regimePolicy ?? config.strategy.regimePolicy ?? 'BALANCED';
  const trendPolicy: TrendPolicyMode = input.trendPolicy ?? 'PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H';
  const optionalHigherTimeframe = input.timeframe === '1h';

  const trendArchitecture = evaluateTrendArchitecture({
    candles15m: rawCandles15m,
    candles1h: rawCandles1h,
    candles4h: rawCandles4h,
    error15m: rawError15m,
    error1h: rawError1h,
    error4h: rawError4h,
    nowMs,
    enforceFreshness: true,
    trendPolicy,
  });

  const hierarchicalRegime = evaluateHierarchicalMarketRegime({
    candles15m: rawCandles15m,
    candles1h: rawCandles1h,
    candles4h: rawCandles4h,
    error15m: rawError15m,
    error1h: rawError1h,
    error4h: rawError4h,
    policyMode: regimePolicy,
    trendPolicy,
    enforceFreshness: true,
    nowMs,
  });
  hierarchicalRegime.trendArchitecture = trendArchitecture;

  // Stage 2: Initial MTF evaluation (direction-neutral bias snapshot so Strategy can inspect higher/primary trend)
  const initialDirectionHint: CandidateDirection =
    technical && structure && marketRegime.directionalSuitable && hierarchicalRegime.effectiveAllowed
      ? technical.trend.directionalBias === 'BULLISH' &&
        structure.structureBias === 'BULLISH' &&
        marketRegime.allowedDirections.includes('LONG') &&
        hierarchicalRegime.allowedDirections.includes('LONG')
        ? 'LONG'
        : technical.trend.directionalBias === 'BEARISH' &&
            structure.structureBias === 'BEARISH' &&
            marketRegime.allowedDirections.includes('SHORT') &&
            hierarchicalRegime.allowedDirections.includes('SHORT')
          ? 'SHORT'
          : 'NONE'
      : 'NONE';

  const initialMtf = evaluateMtfConfirmation({
    primaryTimeframe: input.timeframe,
    candidateDirection: initialDirectionHint,
    lowerCandles: input.lowerCandles,
    primaryCandles: input.primaryCandles,
    higherCandles: input.higherCandles,
    lowerError: input.lowerError,
    primaryError: input.primaryError,
    higherError: input.higherError,
    optionalHigherTimeframe,
    nowMs,
  });

  const rsiThresholds = {
    longMaxExclusive: config.strategy.rsiLongMaxExclusive,
    shortMinExclusive: config.strategy.rsiShortMinExclusive,
  };
  const initialConfluence = evaluateConfluence(
    technical,
    structure,
    initialDirectionHint,
    rsiThresholds,
    validClosedCandles
  );

  // Stage 3: Phase B 10-Condition Explainable Strategy Evaluation (blocked if unsuitable market regime)
  const strategyEvaluation = evaluateSignalStrategy({
    closedCandles: validClosedCandles,
    technical,
    structure,
    mtf: initialMtf,
    confluence: initialConfluence,
    marketRegime,
    hierarchicalRegime,
    config,
    nowMs,
  });

  const singleRegimeCheck =
    strategyEvaluation.status === 'PASS'
      ? isDirectionAllowedInRegime(marketRegime, strategyEvaluation.candidateDirection)
      : { allowed: false, reason: 'Strategy did not produce directional setup' };

  const hierPreCheck =
    strategyEvaluation.status === 'PASS'
      ? isDirectionAllowedInHierarchicalRegime(hierarchicalRegime, strategyEvaluation.candidateDirection)
      : {
          allowed: false,
          status: hierarchicalRegime.status,
          reason:
            hierarchicalRegime.dataStatus === 'BLOCKED' || !hierarchicalRegime.effectiveAllowed
              ? hierarchicalRegime.reason
              : 'Strategy did not produce directional setup',
        };

  const regimeDirectionCheck = {
    allowed: singleRegimeCheck.allowed && hierPreCheck.allowed,
    reason: !hierPreCheck.allowed ? hierPreCheck.reason : singleRegimeCheck.reason,
  };

  const resolvedDirection: CandidateDirection =
    strategyEvaluation.status === 'PASS' && regimeDirectionCheck.allowed
      ? strategyEvaluation.candidateDirection
      : 'NONE';

  // Re-evaluate MTF & Confluence locked to the exact resolved strategy direction (or NONE if rejected)
  const mtf =
    resolvedDirection === initialDirectionHint
      ? initialMtf
      : evaluateMtfConfirmation({
          primaryTimeframe: input.timeframe,
          candidateDirection: resolvedDirection,
          lowerCandles: input.lowerCandles,
          primaryCandles: input.primaryCandles,
          higherCandles: input.higherCandles,
          lowerError: input.lowerError,
          primaryError: input.primaryError,
          higherError: input.higherError,
          optionalHigherTimeframe,
          nowMs,
        });

  const confluence =
    resolvedDirection === initialDirectionHint
      ? initialConfluence
      : evaluateConfluence(technical, structure, resolvedDirection, rsiThresholds, validClosedCandles);

  // Stage 4: Phase C Multi-Exchange Preferred Venue Selection (runs whenever direction is LONG or SHORT)
  let bestVenue: BestVenueSelectionResult | null = null;
  let preferredExchange: ExchangeId | null = null;
  let preferredSymbol: string | null = null;
  let selectedOrderBook: OrderBookSnapshot | null = null;
  let selectedFunding: FundingSnapshot | null = null;

  if (resolvedDirection === 'LONG' || resolvedDirection === 'SHORT') {
    bestVenue = rankBestExecutionVenue({
      canonicalAssetId: input.candidate.canonicalAssetId,
      direction: resolvedDirection,
      venues: input.venueSnapshots,
      executionQuality: eq,
      nowMs,
    });
    preferredExchange = bestVenue.preferredExchange;
    preferredSymbol = bestVenue.preferredSymbol;
  }

  // Pick the preferred venue's exact order book & funding snapshot (or analysis exchange snapshot for audit if none passed)
  const chosenSnap =
    (preferredExchange ? input.venueSnapshots.find((v) => v.exchange === preferredExchange) : null) ??
    input.venueSnapshots.find((v) => v.exchange === input.analysisExchange) ??
    input.venueSnapshots[0] ??
    null;

  selectedOrderBook = chosenSnap?.orderBook ?? null;
  selectedFunding = chosenSnap?.funding ?? null;

  const liquidity = evaluateLiquidityAndSlippage(selectedOrderBook, resolvedDirection, liquidityConfig, nowMs);
  const liqIntelCfg = smcConfigToLiquidityIntelConfig(config.strategy.smc);
  const liquidityIntelligence = analyzeLiquidityIntelligence({
    closedCandles: validClosedCandles,
    structure,
    orderBook: selectedOrderBook,
    candidateDirection: resolvedDirection,
    candles15m: rawCandles15m,
    candles1h: rawCandles1h,
    candles4h: rawCandles4h,
    config: liqIntelCfg,
    nowMs,
  });
  liquidity.intelligence = liquidityIntelligence;
  const mtfLiquidity = liquidityIntelligence.mtfLiquidity ?? null;

  const funding = evaluateFundingConfirmation(selectedFunding, resolvedDirection, fundingConfig, nowMs);

  // Stage 5 Risk Plan computed before Entry Precision / Early Setup so live R:R & anti-chasing guards have exact targets
  const setup = buildResearchSetup({
    technical,
    structure,
    riskRewardReference: rk.minRiskReward,
  });

  const activeSignals = listPublishedSignals({ activeOnly: true, nowMs }).signals;
  const correlation: CorrelationFilterResult | undefined =
    resolvedDirection === 'LONG' || resolvedDirection === 'SHORT'
      ? evaluatePortfolioCorrelation({
          candidateAsset: input.candidate.canonicalAssetId,
          candidateDirection: resolvedDirection,
          candidateCandles: validClosedCandles,
          activeSignals,
          activeAssetCandles: input.activeAssetCandles ?? new Map<string, OhlcvCandle[]>(),
          maxStaleMs: TIMEFRAME_MS[input.timeframe] * 3,
          nowMs,
        })
      : undefined;

  const btcDependency: BtcDependencyResult | undefined =
    input.btcCandles && input.btcCandles.length > 0
      ? computeBtcDependency({
          assetId: input.candidate.canonicalAssetId,
          assetCandles: validClosedCandles,
          btcCandles: input.btcCandles,
          candidateDirection: resolvedDirection,
          timeframe: input.timeframe,
          nowMs,
        })
      : undefined;

  const reversalIntelligence: ReversalIntelligenceResult | undefined = dataQuality.passed
    ? evaluateReversalIntelligence({
        closedCandles: validClosedCandles,
        technical,
        structure,
        timeframe: input.timeframe,
        candidateDirection: resolvedDirection !== 'NONE' ? resolvedDirection : undefined,
        nowMs,
      })
    : undefined;

  const strategyCoordination = coordinateStrategies({
    assetId: input.candidate.canonicalAssetId,
    timeframe: input.timeframe,
    closedCandles: validClosedCandles,
    technical,
    structure,
    marketRegime,
    liquidityIntelligence,
    reversalIntelligence,
    mtf,
    minRiskReward: rk.minRiskReward,
    minAdx: config.strategy.minAdx,
    minRelativeVolume: config.strategy.minRelativeVolume,
    requireEmaSlope: config.strategy.requireEmaSlope,
    rsiLongMaxExclusive: config.strategy.rsiLongMaxExclusive,
    rsiShortMinExclusive: config.strategy.rsiShortMinExclusive,
    selectionPolicy: input.selectionPolicy ?? 'FAIL_CLOSED_WITHOUT_OOS',
    dataCompleteness:
      mtf && selectedFunding && liquidity.spreadBps !== null && chosenSnap?.contract
        ? 'FULL_MULTI_SOURCE'
        : mtf
          ? 'PARTIAL_OHLCV_PLUS_HTF'
          : 'PARTIAL_OHLCV_ONLY',
  });

  const effectiveStrategyMode = input.strategyMode ?? 'LEGACY';
  const coordinatorConflict = strategyCoordination.conflictingDirections === true;
  const coordinatedRejected =
    effectiveStrategyMode === 'COORDINATED' && strategyCoordination.status !== 'SELECTED';

  const riskPlan = buildMultiTargetRiskPlan({
    direction: resolvedDirection,
    technical,
    structure,
    liquidityIntelligence,
    closedCandles: validClosedCandles,
    currentMarketPrice: liquidity.midPrice,
    riskConfig: rk,
    activeSignals,
    candidateAssetId: input.candidate.canonicalAssetId,
    feeBpsPerSide: DEFAULT_TAKER_FEE_BPS_PER_SIDE,
    spreadBps: liquidity.spreadBps,
    slippageBps: derivePerSideSlippageFromMidQuote(liquidity.spreadBps, liquidity.estimatedSlippageBps),
    contract: chosenSnap?.contract ?? null,
    nowMs,
  });

  // Phase 4 + SMC Phase 2: Entry Precision & Early Setup Layer
  const entryPrecision = evaluateEntryPrecision({
    candidateDirection: resolvedDirection,
    closedCandles: validClosedCandles,
    technical,
    structure,
    mtf,
    marketRegime,
    hierarchicalRegime,
    liquidityIntelligence,
    mtfLiquidity,
    riskPlan,
    minRiskReward: rk.minRiskReward,
    currentMarketPrice: liquidity.midPrice,
    timeframe: input.timeframe,
    config,
    nowMs,
  });

  const earlySetup = detectEarlySetupLayer({
    closedCandles: validClosedCandles,
    technical,
    structure,
    mtf,
    marketRegime,
    hierarchicalRegime,
    liquidityIntelligence,
    mtfLiquidity,
    entryPrecision,
    riskPlan,
    candidateDirection: resolvedDirection,
    strategyPassed: strategyEvaluation.status === 'PASS',
    longPassedCount: strategyEvaluation.longEvaluation.passedCount,
    shortPassedCount: strategyEvaluation.shortEvaluation.passedCount,
    currentMarketPrice: liquidity.midPrice,
    minRiskReward: rk.minRiskReward,
    config,
    nowMs,
  });

  const hierarchicalStrictCheck =
    resolvedDirection !== 'NONE'
      ? isDirectionAllowedInHierarchicalRegime(hierarchicalRegime, resolvedDirection, {
          entryPrecision,
        })
      : { allowed: false, status: hierarchicalRegime.status, reason: hierarchicalRegime.reason };

  const setupDirectionMatches =
    resolvedDirection === 'NONE' || (setup.exists && setup.direction === resolvedDirection);
  const effectiveSetupStatus: CheckStatus =
    resolvedDirection === 'NONE'
      ? 'UNAVAILABLE'
      : !entryPrecision.entryReady || earlySetup.lateEntry.isLateEntry
        ? entryPrecision.status
        : setup.status === 'PASS' && setupDirectionMatches && riskPlan.status === 'PASS'
          ? 'PASS'
          : setup.status === 'BLOCKED' || riskPlan.status === 'BLOCKED'
            ? 'BLOCKED'
            : 'FAIL';

  // Stage 6: Independent Extended Research Verifier (recomputes from raw evidence on preferred venue)
  const verifierExchange = preferredExchange ?? input.analysisExchange;
  const verifierSymbol = preferredSymbol ?? input.analysisSymbol;
  const verification = runIndependentResearchVerification(
    {
      exchange: verifierExchange,
      exchangeSymbol: verifierSymbol,
      timeframe: input.timeframe,
      closedCandles: validClosedCandles,
      dataQuality,
      technical,
      structure,
      marketRegime,
      hierarchicalRegime,
      regimePolicy,
      liquidityIntelligence,
      mtfLiquidity,
      entryPrecision: resolvedDirection !== 'NONE' ? entryPrecision : undefined,
      earlySetup: resolvedDirection !== 'NONE' ? earlySetup : undefined,
      mtf,
      liquidity,
      funding,
      setup,
      confluence,
      minRiskReward: rk.minRiskReward,
      minConfluenceAligned: config.strategy.minConfluenceFactors,
      rawPrimaryCandles: input.primaryCandles,
      rawContract: chosenSnap?.contract ?? undefined,
      rawMtfCandles: {
        lower: input.lowerCandles,
        primary: input.primaryCandles,
        higher: input.higherCandles,
        lowerError: input.lowerError,
        primaryError: input.primaryError,
        higherError: input.higherError,
      },
      rawRegimeCandles: {
        candles15m: rawCandles15m,
        candles1h: rawCandles1h,
        candles4h: rawCandles4h,
        error15m: rawError15m,
        error1h: rawError1h,
        error4h: rawError4h,
      },
      rawOrderBook: selectedOrderBook,
      rawFunding: selectedFunding,
      liquidityConfig,
      fundingConfig,
      riskPlan: resolvedDirection !== 'NONE' ? riskPlan : null,
      requireRawSnapshots: true,
    },
    nowMs
  );

  // Build explicit 8-stage pipeline audit checklist
  const dataQualityStatus: CheckStatus = dataQuality.passed ? 'PASS' : 'BLOCKED';
  const venueSelectionStatus: CheckStatus =
    resolvedDirection === 'NONE' ? 'UNAVAILABLE' : bestVenue?.status ?? 'BLOCKED';
  const confluenceCheckStatus: CheckStatus = strategyEvaluation.confluenceStatus;

  const stages: PipelineStageCheck[] = [
    {
      stage: 1,
      id: 'data_quality',
      name: 'Closed-Candle Data Quality Gate',
      status: dataQualityStatus,
      summary: dataQuality.passed
        ? `${validClosedCandles.length} valid closed ${input.timeframe} bars (0 gaps/dups, fresh)`
        : dataQuality.blockingReasons[0] ?? 'Primary closed-candle data blocked',
    },
    {
      stage: 2,
      id: 'strategy_10_rules',
      name: '10-Condition LONG/SHORT Strategy Engine',
      status: strategyEvaluation.status,
      summary:
        strategyEvaluation.status === 'PASS'
          ? `${strategyEvaluation.candidateDirection} 10/10 passed${strategyEvaluation.retestObserved ? ' (retest confirmed)' : ''}`
          : `LONG ${strategyEvaluation.longEvaluation.passedCount}/10 · SHORT ${strategyEvaluation.shortEvaluation.passedCount}/10`,
    },
    {
      stage: 3,
      id: 'mtf_confirmation',
      name: 'Multi-Timeframe Stack Alignment',
      status: mtf.checkStatus,
      summary: `${mtf.lower.timeframe}=${mtf.lower.bias} | ${mtf.primary.timeframe}=${mtf.primary.bias} | ${mtf.higher.timeframe}=${mtf.higher.bias}`,
    },
    {
      stage: 4,
      id: 'preferred_venue',
      name: '4-Exchange Preferred Venue Selection',
      status: venueSelectionStatus,
      summary: bestVenue
        ? bestVenue.preferredExchange
          ? `${bestVenue.preferredExchange.toUpperCase()} (${bestVenue.preferredSymbol}) — ${bestVenue.eligibleVenueCount}/${bestVenue.totalVenuesChecked} eligible`
          : `0/${bestVenue.totalVenuesChecked} venues passed execution-quality thresholds`
        : 'Skipped (no qualifying directional strategy setup)',
    },
    {
      stage: 5,
      id: 'liquidity_slippage',
      name: 'Liquidity, Spread & VWAP Slippage',
      status: liquidity.status,
      summary:
        liquidity.spreadBps !== null && liquidity.estimatedSlippageBps !== null
          ? `Spread ${liquidity.spreadBps.toFixed(2)} bps · Slip ${liquidity.estimatedSlippageBps.toFixed(2)} bps · Depth $${Math.round(liquidity.visibleDepthUsdt ?? 0).toLocaleString()}`
          : liquidity.blockingReasons[0] ?? 'Not evaluated',
    },
    {
      stage: 6,
      id: 'funding_confirmation',
      name: 'Directional Funding Confirmation',
      status: funding.status,
      summary:
        funding.adverseFundingCostBps !== null
          ? `Adverse funding ${funding.adverseFundingCostBps.toFixed(2)} bps (max ${funding.maxAdverseFundingBps})`
          : funding.blockingReasons[0] ?? 'Not evaluated',
    },
    {
      stage: 7,
      id: 'risk_geometry',
      name: 'Entry / SL / Target 1-2-3 Risk Plan',
      status: effectiveSetupStatus,
      summary:
        riskPlan.validGeometry && setup.validGeometry && setupDirectionMatches
          ? `${riskPlan.direction} 1:${riskPlan.riskRewardRatio?.toFixed(2)} | Zone [${riskPlan.entryZoneLow}–${riskPlan.entryZoneHigh}] · SL ${riskPlan.stopLossReference} (${riskPlan.stopDistancePct?.toFixed(2)}%) · T1/T2/T3 ${riskPlan.targets.map((t) => t.price).join(' / ')}`
          : !setupDirectionMatches
            ? `Setup direction (${setup.direction}) conflicts with Strategy direction (${resolvedDirection})`
            : riskPlan.rejectionReasons[0] ??
              riskPlan.blockingReasons[0] ??
              setup.rejectionReasons[0] ??
              'No valid structural Entry/SL/Target risk plan',
    },
    {
      stage: 8,
      id: 'independent_verifier',
      name: 'Independent 13-Check Research Verifier',
      status: verification.overallStatus,
      summary: `${verification.verificationId}: ${verification.overallStatus} (signal_approved=false)`,
    },
  ];

  // Aggregate blocking & rejection reasons transparently
  const blockingReasons: string[] = [];
  const rejectionReasons: string[] = [];

  if (!dataQuality.passed) blockingReasons.push(...dataQuality.blockingReasons);
  blockingReasons.push(...strategyEvaluation.blockingReasons);
  rejectionReasons.push(...strategyEvaluation.rejectionReasons);
  if (mtf.checkStatus === 'BLOCKED') blockingReasons.push(...mtf.blockingReasons);
  if (mtf.checkStatus === 'FAIL') rejectionReasons.push(...mtf.blockingReasons);
  if (bestVenue && bestVenue.status === 'BLOCKED') blockingReasons.push(...bestVenue.blockingReasons);
  if (bestVenue && bestVenue.status === 'FAIL') rejectionReasons.push(...bestVenue.blockingReasons);
  if (liquidity.status === 'BLOCKED') blockingReasons.push(...liquidity.blockingReasons);
  if (liquidity.status === 'FAIL') rejectionReasons.push(...liquidity.blockingReasons);
  if (funding.status === 'BLOCKED') blockingReasons.push(...funding.blockingReasons);
  if (funding.status === 'FAIL') rejectionReasons.push(...funding.blockingReasons);
  if (!setupDirectionMatches) {
    rejectionReasons.push(`Risk setup direction (${setup.direction}) disagreed with Strategy direction (${resolvedDirection})`);
  }
  if (riskPlan.status === 'BLOCKED') blockingReasons.push(...riskPlan.blockingReasons);
  if (riskPlan.status === 'FAIL') rejectionReasons.push(...riskPlan.rejectionReasons);
  if (effectiveSetupStatus === 'FAIL') rejectionReasons.push(...setup.rejectionReasons);
  if (hierarchicalRegime.dataStatus === 'BLOCKED') {
    blockingReasons.push(...hierarchicalRegime.blockingReasons);
  } else if (!hierarchicalRegime.effectiveAllowed) {
    rejectionReasons.push(...hierarchicalRegime.blockingReasons);
  }
  if (strategyEvaluation.status === 'PASS' && !regimeDirectionCheck.allowed) {
    rejectionReasons.push(regimeDirectionCheck.reason);
  }
  if (resolvedDirection !== 'NONE' && !hierarchicalStrictCheck.allowed) {
    rejectionReasons.push(hierarchicalStrictCheck.reason);
  }
  if (resolvedDirection !== 'NONE' && !entryPrecision.entryReady) {
    rejectionReasons.push(`Entry Precision [${entryPrecision.state}]: ${entryPrecision.reasons[0] ?? 'Not ENTRY_READY'}`);
  }
  if (resolvedDirection !== 'NONE' && earlySetup.lateEntry.isLateEntry) {
    rejectionReasons.push(...earlySetup.lateEntry.reasons);
  }
  if (resolvedDirection !== 'NONE' && (earlySetup.failedBreakoutDetected || earlySetup.failedRetestDetected)) {
    rejectionReasons.push(...earlySetup.blockingReasons);
  }
  if (resolvedDirection !== 'NONE' && mtfLiquidity && mtfLiquidity.status === 'FAIL') {
    rejectionReasons.push(...mtfLiquidity.reasons);
  }
  if (resolvedDirection !== 'NONE' && liquidityIntelligence.zoneValidation.status === 'FAIL') {
    rejectionReasons.push(...liquidityIntelligence.zoneValidation.notes);
  }
  if (correlation && correlation.status === 'BLOCKED') {
    blockingReasons.push(...correlation.reasons);
  } else if (correlation && correlation.status === 'FAIL') {
    rejectionReasons.push(...correlation.reasons);
  }
  if (verification.overallStatus === 'BLOCKED') blockingReasons.push(...verification.rejectionReasons);
  if (verification.overallStatus === 'FAIL') rejectionReasons.push(...verification.rejectionReasons);

  if (coordinatorConflict) {
    rejectionReasons.push(...strategyCoordination.rationale);
  }
  if (coordinatedRejected) {
    rejectionReasons.push(...strategyCoordination.rationale);
  }

  const uniqueBlocking = Array.from(new Set(blockingReasons));
  const uniqueRejection = Array.from(new Set(rejectionReasons));

  const allMandatoryPassed =
    dataQuality.passed &&
    marketRegime.directionalSuitable &&
    hierarchicalRegime.effectiveAllowed &&
    hierarchicalRegime.dataStatus === 'PASS' &&
    !coordinatorConflict &&
    !coordinatedRejected &&
    (effectiveStrategyMode === 'COORDINATED'
      ? strategyCoordination.status === 'SELECTED'
      : strategyEvaluation.status === 'PASS') &&
    regimeDirectionCheck.allowed &&
    hierarchicalStrictCheck.allowed &&
    (resolvedDirection === 'LONG' || resolvedDirection === 'SHORT') &&
    entryPrecision.entryReady &&
    earlySetup.isConfirmedSignalCandidate &&
    !earlySetup.lateEntry.isLateEntry &&
    !earlySetup.failedBreakoutDetected &&
    !earlySetup.failedRetestDetected &&
    (!mtfLiquidity || mtfLiquidity.status !== 'FAIL') &&
    (!correlation || correlation.allowed) &&
    confluenceCheckStatus === 'PASS' &&
    mtf.checkStatus === 'PASS' &&
    venueSelectionStatus === 'PASS' &&
    preferredExchange !== null &&
    liquidity.status === 'PASS' &&
    liquidityIntelligence.zoneValidation.status === 'PASS' &&
    funding.status === 'PASS' &&
    effectiveSetupStatus === 'PASS' &&
    riskPlan.status === 'PASS' &&
    verification.instrumentIdentityVerified === true &&
    verification.overallStatus === 'PASS';

  let overallOutcome: PipelineCandidateOutcome = 'REJECTED';
  if (allMandatoryPassed) {
    overallOutcome = 'QUALIFIED_RESEARCH_CANDIDATE';
  } else if (
    dataQualityStatus === 'BLOCKED' ||
    hierarchicalRegime.dataStatus === 'BLOCKED' ||
    strategyEvaluation.status === 'BLOCKED' ||
    (resolvedDirection !== 'NONE' &&
      (mtf.checkStatus === 'BLOCKED' ||
        venueSelectionStatus === 'BLOCKED' ||
        liquidity.status === 'BLOCKED' ||
        funding.status === 'BLOCKED' ||
        entryPrecision.status === 'BLOCKED' ||
        riskPlan.status === 'BLOCKED' ||
        correlation?.status === 'BLOCKED' ||
        verification.overallStatus === 'BLOCKED'))
  ) {
    overallOutcome = 'BLOCKED';
  }

  return {
    canonicalAssetId: input.candidate.canonicalAssetId,
    assetName: input.candidate.assetName,
    profiles: [...input.candidate.profiles],
    timeframe: input.timeframe,
    analysisExchange: input.analysisExchange,
    analysisSymbol: input.analysisSymbol,
    preferredExchange,
    preferredSymbol,
    candidateDirection: resolvedDirection,
    overallOutcome,
    stages,
    dataQualityStatus,
    strategyStatus: strategyEvaluation.status,
    longConditionsPassed: strategyEvaluation.longEvaluation.passedCount,
    shortConditionsPassed: strategyEvaluation.shortEvaluation.passedCount,
    retestObserved: entryPrecision.retestConfirmed || strategyEvaluation.retestObserved,
    mtfStatus: mtf.status,
    mtfCheckStatus: mtf.checkStatus,
    venueSelectionStatus,
    eligibleVenueCount: bestVenue?.eligibleVenueCount ?? 0,
    liquidityStatus: liquidity.status,
    fundingStatus: funding.status,
    setupStatus: effectiveSetupStatus,
    confluenceStatus: confluenceCheckStatus,
    confluenceAligned: confluence.alignedFactors,
    verifierStatus: verification.overallStatus,
    verificationId: verification.verificationId,
    referenceEntry: riskPlan.validGeometry ? riskPlan.referenceEntry : setup.validGeometry ? setup.referenceEntry : null,
    stopLossReference: riskPlan.validGeometry
      ? riskPlan.stopLossReference
      : setup.validGeometry
        ? setup.stopLossReference
        : null,
    targetReference: riskPlan.validGeometry
      ? riskPlan.primaryTargetPrice
      : setup.validGeometry
        ? setup.targetReference
        : null,
    riskRewardRatio: riskPlan.validGeometry
      ? riskPlan.riskRewardRatio
      : setup.validGeometry
        ? setup.riskRewardRatio
        : null,
    spreadBps: liquidity.spreadBps,
    estimatedSlippageBps: liquidity.estimatedSlippageBps,
    adverseFundingCostBps: funding.adverseFundingCostBps,
    blockingReasons: uniqueBlocking,
    rejectionReasons: uniqueRejection,
    strategyEvaluation,
    marketRegime,
    hierarchicalRegime,
    trendArchitecture,
    liquidityIntelligence,
    mtfLiquidity: mtfLiquidity ?? undefined,
    entryPrecision,
    earlySetup,
    bestVenue,
    riskPlan,
    correlation,
    btcDependency,
    reversalIntelligence,
    strategyCoordination,
    verification,
    evaluatedAt,
    signal_approved: false,
    execution_enabled: false,
  };
}

function choosePrimaryAnalysisExchange(candidate: AutomatedCandidateDescriptor): ExchangeId {
  const preferenceOrder: ExchangeId[] = ['okx', 'bitget', 'bybit', 'binance'];
  for (const ex of preferenceOrder) {
    if (candidate.verifiedExchanges.includes(ex) && candidate.exchangeSymbols[ex]) {
      return ex;
    }
  }
  return candidate.verifiedExchanges[0] ?? 'okx';
}

export interface AutomatedPipelineRunOverrides extends DiscoveryRunOverrides {
  timeframe?: PrimaryTimeframe;
  regimePolicy?: RegimePolicyMode;
  maxEvaluations?: number;
  publishSignals?: boolean;
}

/**
 * Live end-to-end Phase E Automated Signal Pipeline:
 * 1. Runs Phase D automated candidate discovery (Profile A + Profile B)
 * 2. Fetches closed OHLCV stacks (lower/primary/higher + 15m/1h/4h regime matrix) + live 4-exchange execution snapshots
 * 3. Runs Strategy → Hierarchical Regime → MTF → Preferred Venue → Liquidity/Slippage/Funding → Risk → Confluence → Independent Verifier
 * 4. Fails closed on any missing/stale/failed mandatory condition and never enables execution.
 */
export async function runAutomatedSignalPipeline(
  overrides?: AutomatedPipelineRunOverrides
): Promise<AutomatedPipelineRunResult> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const stored = loadAutoSignalConfig();
  const effectiveConfig: AutoSignalConfig = {
    ...stored.config,
    scanning: {
      ...stored.config.scanning,
      ...(overrides?.profile ? { profile: overrides.profile } : {}),
      ...(overrides?.timeframe ? { primaryTimeframe: overrides.timeframe } : {}),
      ...(overrides?.majorWatchlist ? { majorWatchlist: overrides.majorWatchlist } : {}),
      ...(overrides?.minMarketCapUsd !== undefined ? { minMarketCapUsd: overrides.minMarketCapUsd } : {}),
      ...(overrides?.maxMarketCapUsd !== undefined ? { maxMarketCapUsd: overrides.maxMarketCapUsd } : {}),
      ...(overrides?.minExchangeListings !== undefined ? { minExchangeListings: overrides.minExchangeListings } : {}),
      ...(overrides?.maxAssetsPerScan !== undefined ? { maxAssetsPerScan: overrides.maxAssetsPerScan } : {}),
      ...(overrides?.selectedExchanges && overrides.selectedExchanges.length > 0
        ? { selectedExchanges: overrides.selectedExchanges }
        : {}),
    },
    strategy: {
      ...stored.config.strategy,
      ...(overrides?.regimePolicy ? { regimePolicy: overrides.regimePolicy } : {}),
    },
  };

  const timeframe = effectiveConfig.scanning.primaryTimeframe;
  const stack = MTF_STACKS[timeframe];
  const configHash = computeAutoSignalConfigHash(effectiveConfig);
  const pipelineRunId = `PIPE-${startedMs.toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

  // Step 1: Automated 3-Profile Discovery (full eligible queues returned without Major starving Mid/Micro)
  const discovery = await runAutomatedCandidateDiscovery({
    profile: effectiveConfig.scanning.profile,
    majorWatchlist: effectiveConfig.scanning.majorWatchlist,
    minMarketCapUsd: effectiveConfig.scanning.minMarketCapUsd,
    maxMarketCapUsd: effectiveConfig.scanning.maxMarketCapUsd,
    minExchangeListings: effectiveConfig.scanning.minExchangeListings,
    maxAssetsPerScan: Math.max(effectiveConfig.scanning.maxAssetsPerScan, 150),
    selectedExchanges: effectiveConfig.scanning.selectedExchanges,
    forceRefresh: overrides?.forceRefresh,
  });

  const providerErrors = [...discovery.providerErrors];

  // Step 2: Fetch contract map (cached from discovery) for order-book normalization across venues
  const contractBundle = await getAllExchangeContracts(false, effectiveConfig.scanning.selectedExchanges);
  const canonicalMaps = buildCanonicalInstrumentMapping(contractBundle.allContracts, 1);
  const mapByCanonical = new Map(canonicalMaps.map((m) => [m.canonicalAssetId, m]));

  const maxEval = Math.min(
    Math.max(overrides?.maxEvaluations ?? effectiveConfig.scanning.maxAssetsPerScan, 1),
    45
  );

  // Build 3 independent queues (fallback gracefully if a discovery result lacks profileQueues)
  const queues: ProfileQueues = discovery.profileQueues ?? {
    major: discovery.eligibleCandidates.filter((c) => c.profiles.includes('MAJOR_COINS')),
    midCap: discovery.eligibleCandidates.filter(
      (c) => !c.profiles.includes('MAJOR_COINS') && c.profiles.includes('MID_CAP')
    ),
    microCap: discovery.eligibleCandidates.filter(
      (c) =>
        !c.profiles.includes('MAJOR_COINS') &&
        !c.profiles.includes('MID_CAP') &&
        (c.profiles.includes('MICRO_CAP') || c.profiles.includes('SMALL_CAP_FUTURES'))
    ),
  };

  const fairSelection = selectFairThreeProfileQueue({
    queues,
    maxEvaluations: maxEval,
    quotas: effectiveConfig.scanning.profileQuotas,
    cursors: rotationCursors,
  });
  rotationCursors = fairSelection.nextCursors;

  const queue = fairSelection.selected;
  const profileByAsset = new Map<string, ScannerProfileKey>(
    queue.map((item) => [item.candidate.canonicalAssetId, item.profile])
  );

  const evaluatedCandidates: AutomatedPipelineCandidateResult[] = [];
  const profileErrorsMap: Record<ScannerProfileKey, string[]> = {
    MAJOR_COINS: [...(discovery.profileDiscoveryErrors?.MAJOR_COINS ?? [])],
    MID_CAP: [...(discovery.profileDiscoveryErrors?.MID_CAP ?? [])],
    MICRO_CAP: [...(discovery.profileDiscoveryErrors?.MICRO_CAP ?? [])],
  };
  const CONCURRENCY = Math.min(Math.max(effectiveConfig.scanning.evaluationConcurrency ?? 3, 1), 6);

  // Fetch BTC benchmark candles & active published-signal candles once per run for BTC dependency & correlation checks
  const sharedActiveAssetCandles = new Map<string, OhlcvCandle[]>();
  const activeForCorr = listPublishedSignals({ activeOnly: true, nowMs: startedMs }).signals;
  const uniqueActiveAssets = Array.from(
    new Map(activeForCorr.map((s) => [s.canonicalAssetId.toUpperCase(), s])).values()
  ).slice(0, 10);

  let sharedBtcCandles: OhlcvCandle[] = [];
  const btcMapping = mapByCanonical.get('BTC');
  const btcEx: ExchangeId =
    btcMapping?.exchanges.okx
      ? 'okx'
      : btcMapping?.exchanges.bitget
        ? 'bitget'
        : btcMapping?.exchanges.bybit
          ? 'bybit'
          : 'binance';
  const btcSym = btcMapping?.exchanges[btcEx]?.exchangeSymbol ?? 'BTCUSDT';
  try {
    const btcRes = await fetchCandlesForExchange(btcEx, btcSym, timeframe, 120);
    if (btcRes.candles.length > 0) {
      sharedBtcCandles = btcRes.candles;
      sharedActiveAssetCandles.set('BTC', btcRes.candles);
    }
  } catch {
    // Non-fatal: BTC dependency & correlation fall back gracefully to UNAVAILABLE/fail-safe cap
  }

  await Promise.all(
    uniqueActiveAssets.map(async (sig) => {
      const asset = sig.canonicalAssetId.toUpperCase();
      if (sharedActiveAssetCandles.has(asset)) return;
      try {
        const res = await fetchCandlesForExchange(sig.preferredExchange, sig.preferredSymbol, timeframe, 80);
        if (res.candles.length > 0) {
          sharedActiveAssetCandles.set(asset, res.candles);
        }
      } catch {
        // Leave absent so correlationFilter tracks MISSING_CANDLES honestly
      }
    })
  );

  const evaluateSingleCandidate = async (
    cand: AutomatedCandidateDescriptor
  ): Promise<AutomatedPipelineCandidateResult> => {
    const primaryExchange = choosePrimaryAnalysisExchange(cand);
    const failoverOrder: ExchangeId[] = [
      primaryExchange,
      ...(['okx', 'bitget', 'bybit', 'binance'] as ExchangeId[]).filter(
        (ex) => ex !== primaryExchange && cand.verifiedExchanges.includes(ex) && cand.exchangeSymbols[ex]
      ),
    ];

    let analysisExchange = primaryExchange;
    let analysisSymbol = cand.exchangeSymbols[primaryExchange] ?? `${cand.canonicalAssetId}USDT`;
    let primaryRes = await fetchCandlesForExchange(analysisExchange, analysisSymbol, timeframe, 240);

    // Provider Failover: if primary analysis exchange fails OHLCV fetch, fail over to secondary verified exchange
    if (primaryRes.candles.length < 60 && failoverOrder.length > 1) {
      for (const fallbackEx of failoverOrder.slice(1)) {
        const fallbackSym = cand.exchangeSymbols[fallbackEx];
        if (!fallbackSym) continue;
        const candidateRes = await fetchCandlesForExchange(fallbackEx, fallbackSym, timeframe, 240);
        if (candidateRes.candles.length >= 60) {
          analysisExchange = fallbackEx;
          analysisSymbol = fallbackSym;
          primaryRes = candidateRes;
          break;
        }
      }
    }

    const mapping = mapByCanonical.get(cand.canonicalAssetId) ?? null;

    // Fetch lower & higher MTF OHLCV stacks plus any missing 15m/1h/4h regime TFs cleanly (240 bars for EMA200 support)
    // 4H is strictly optional market context: any 4H API failure is caught safely and never fails candidate evaluation.
    const fetchIfNeeded = (tf: '15m' | '1h' | '4h') => {
      if (tf === timeframe) return Promise.resolve(primaryRes);
      if (tf === stack.lower || tf === stack.higher) return Promise.resolve(null);
      if (tf === '4h') {
        return fetchCandlesForExchange(analysisExchange, analysisSymbol, '4h', 240).catch((err: unknown) => ({
          candles: [] as OhlcvCandle[],
          error: err instanceof Error ? err.message : 'Optional 4H context unavailable',
          fetchedAt: new Date().toISOString(),
          source: analysisExchange,
        }));
      }
      return fetchCandlesForExchange(analysisExchange, analysisSymbol, tf, 240);
    };

    const [lowerRes, higherRes, extra15mRes, extra1hRes, extra4hRes] = await Promise.all([
      fetchCandlesForExchange(analysisExchange, analysisSymbol, stack.lower, 240),
      stack.higher === '4h'
        ? fetchCandlesForExchange(analysisExchange, analysisSymbol, stack.higher, 240).catch((err: unknown) => ({
            candles: [] as OhlcvCandle[],
            error: err instanceof Error ? err.message : 'Optional 4H context unavailable',
            fetchedAt: new Date().toISOString(),
            source: analysisExchange,
          }))
        : fetchCandlesForExchange(analysisExchange, analysisSymbol, stack.higher, 240),
      fetchIfNeeded('15m'),
      fetchIfNeeded('1h'),
      fetchIfNeeded('4h'),
    ]);

    const pickTfRes = (tf: '15m' | '1h' | '4h', extra: typeof extra15mRes) => {
      if (timeframe === tf) return primaryRes;
      if (stack.lower === tf) return lowerRes;
      if (stack.higher === tf) return higherRes;
      return extra ?? { candles: [], error: `Failed to resolve ${tf} candles`, fetchedAt: '', source: '' };
    };

    const res15m = pickTfRes('15m', extra15mRes);
    const res1h = pickTfRes('1h', extra1hRes);
    const res4h = pickTfRes('4h', extra4hRes);

    // Fetch live venue execution snapshots across verified exchanges (always fetch analysis exchange; fetch all verified exchanges when primary candles succeeded)
    const exchangesToProbe: ExchangeId[] =
      primaryRes.candles.length >= 60 ? cand.verifiedExchanges : [analysisExchange];

    const venueSnapshots: VenueSnapshotInput[] = await Promise.all(
      exchangesToProbe.map(async (ex) => {
        const contract = mapping?.exchanges[ex] ?? null;
        if (!contract) {
          return {
            exchange: ex,
            contract: null,
            orderBook: null,
            funding: null,
            providerError: contractBundle.errors[ex] ?? 'Verified contract missing',
          };
        }
        const snap = await fetchVenueExecutionSnapshot(ex, contract);
        return {
          exchange: ex,
          contract,
          orderBook: snap.orderBook,
          funding: snap.funding,
          providerError: snap.error,
        };
      })
    );

    return evaluateCandidatePipelineFromSnapshot({
      candidate: cand,
      timeframe,
      analysisExchange,
      analysisSymbol,
      lowerCandles: lowerRes.candles,
      primaryCandles: primaryRes.candles,
      higherCandles: higherRes.candles,
      candles15m: res15m.candles,
      candles1h: res1h.candles,
      candles4h: res4h.candles,
      lowerError: lowerRes.error,
      primaryError: primaryRes.error,
      higherError: higherRes.error,
      error15m: res15m.error,
      error1h: res1h.error,
      error4h: res4h.error,
      regimePolicy: effectiveConfig.strategy.regimePolicy,
      venueSnapshots,
      activeAssetCandles: sharedActiveAssetCandles,
      btcCandles: sharedBtcCandles,
      config: effectiveConfig,
    });
  };

  for (let i = 0; i < queue.length; i += CONCURRENCY) {
    const batch = queue.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(async (item) => {
        try {
          return await evaluateSingleCandidate(item.candidate);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : 'Unexpected evaluation error';
          profileErrorsMap[item.profile].push(`${item.candidate.canonicalAssetId}: ${msg}`);
          providerErrors.push(`${item.profile} ${item.candidate.canonicalAssetId}: ${msg}`);
          // Fail closed via snapshot with primaryError so other profiles continue unaffected
          return evaluateCandidatePipelineFromSnapshot({
            candidate: item.candidate,
            timeframe,
            analysisExchange: choosePrimaryAnalysisExchange(item.candidate),
            analysisSymbol:
              item.candidate.exchangeSymbols[choosePrimaryAnalysisExchange(item.candidate)] ??
              `${item.candidate.canonicalAssetId}USDT`,
            lowerCandles: [],
            primaryCandles: [],
            higherCandles: [],
            primaryError: msg,
            venueSnapshots: [],
            config: effectiveConfig,
          });
        }
      })
    );
    evaluatedCandidates.push(...batchResults);
  }

  // Sort: QUALIFIED first, then REJECTED (by highest condition pass count), then BLOCKED
  const outcomeWeight: Record<PipelineCandidateOutcome, number> = {
    QUALIFIED_RESEARCH_CANDIDATE: 0,
    REJECTED: 1,
    BLOCKED: 2,
  };
  evaluatedCandidates.sort((a, b) => {
    const diff = outcomeWeight[a.overallOutcome] - outcomeWeight[b.overallOutcome];
    if (diff !== 0) return diff;
    const aMax = Math.max(a.longConditionsPassed, a.shortConditionsPassed);
    const bMax = Math.max(b.longConditionsPassed, b.shortConditionsPassed);
    return bMax - aMax || a.canonicalAssetId.localeCompare(b.canonicalAssetId);
  });

  const qualifiedCount = evaluatedCandidates.filter((c) => c.overallOutcome === 'QUALIFIED_RESEARCH_CANDIDATE').length;
  const rejectedCount = evaluatedCandidates.filter((c) => c.overallOutcome === 'REJECTED').length;
  const blockedCount = evaluatedCandidates.filter((c) => c.overallOutcome === 'BLOCKED').length;

  const buildMetricsForProfile = (key: ScannerProfileKey): ProfileScanMetrics => {
    const active =
      key === 'MAJOR_COINS'
        ? discovery.profileA.active
        : key === 'MID_CAP'
          ? Boolean(discovery.profileMidCap?.active)
          : Boolean(discovery.profileMicroCap?.active) ||
            (discovery.profile === 'SMALL_CAP_FUTURES' || discovery.profile === 'BOTH');
    const cands = evaluatedCandidates.filter(
      (c) => (profileByAsset.get(c.canonicalAssetId) ?? c.profiles[0]) === key
    );
    const skippedCount = fairSelection.skipped.filter((s) => s.profile === key).length;
    const queueWaiting =
      key === 'MAJOR_COINS'
        ? fairSelection.queuesWaiting.major
        : key === 'MID_CAP'
          ? fairSelection.queuesWaiting.midCap
          : fairSelection.queuesWaiting.microCap;
    const discovered =
      key === 'MAJOR_COINS'
        ? discovery.profileA.requestedCount
        : key === 'MID_CAP'
          ? discovery.profileMidCap?.discoveredCount ?? 0
          : discovery.profileMicroCap?.discoveredCount ?? discovery.profileB.discoveredCount;
    const eligible =
      key === 'MAJOR_COINS'
        ? queues.major.length
        : key === 'MID_CAP'
          ? queues.midCap.length
          : queues.microCap.length;
    const rejectedDiscovery =
      key === 'MAJOR_COINS'
        ? discovery.profileA.rejectedCount
        : key === 'MID_CAP'
          ? discovery.profileMidCap?.rejectedCount ?? 0
          : discovery.profileMicroCap?.rejectedCount ?? discovery.profileB.rejectedCount;

    return {
      profile: key,
      active,
      discovered,
      eligible,
      rejected: rejectedDiscovery,
      queueWaiting,
      evaluated: cands.length,
      qualified: cands.filter((c) => c.overallOutcome === 'QUALIFIED_RESEARCH_CANDIDATE').length,
      published: 0, // Backfilled immediately below after publication store write
      failedValidations: cands.filter((c) => c.overallOutcome === 'REJECTED').length,
      blocked: cands.filter((c) => c.overallOutcome === 'BLOCKED').length,
      skipped: skippedCount,
      topRejectionReasons: discovery.profileTopRejections?.[key] ?? [],
      errors: profileErrorsMap[key],
    };
  };

  const profileMetrics: ProfileScanMetricsMap = {
    MAJOR_COINS: buildMetricsForProfile('MAJOR_COINS'),
    MID_CAP: buildMetricsForProfile('MID_CAP'),
    MICRO_CAP: buildMetricsForProfile('MICRO_CAP'),
  };

  const allThreeProfilesScanned =
    profileMetrics.MAJOR_COINS.active &&
    profileMetrics.MID_CAP.active &&
    profileMetrics.MICRO_CAP.active &&
    (queues.major.length === 0 || profileMetrics.MAJOR_COINS.evaluated > 0) &&
    (queues.midCap.length === 0 || profileMetrics.MID_CAP.evaluated > 0) &&
    (queues.microCap.length === 0 || profileMetrics.MICRO_CAP.evaluated > 0);

  const completedMs = Date.now();
  const result: AutomatedPipelineRunResult = {
    pipelineRunId,
    discoveryId: discovery.discoveryId,
    profile: effectiveConfig.scanning.profile as ScanProfileMode,
    timeframe,
    configVersion: stored.configVersion,
    configHash,
    startedAt,
    completedAt: new Date(completedMs).toISOString(),
    durationMs: completedMs - startedMs,
    profileAEligible: discovery.profileA.eligibleCount,
    profileBEligible: discovery.profileB.eligibleCount,
    profileMidCapEligible: queues.midCap.length,
    profileMicroCapEligible: queues.microCap.length,
    profileMetrics,
    queuesWaiting: fairSelection.queuesWaiting,
    skippedCandidates: fairSelection.skipped.slice(0, 120),
    rotationCursors: { ...rotationCursors },
    evaluationConcurrency: CONCURRENCY,
    allThreeProfilesScanned,
    evaluatedCount: evaluatedCandidates.length,
    qualifiedCount,
    rejectedCount,
    blockedCount,
    noValidSignalNotice:
      qualifiedCount === 0
        ? 'NO VALID RESEARCH SIGNAL — zero candidates passed all mandatory Strategy, MTF, Venue Execution-Quality, Funding, Risk Geometry, Confluence, and Independent 13-Check Verifier gates.'
        : null,
    candidates: evaluatedCandidates,
    providerErrors,
    signal_approved: false,
    execution_enabled: false,
  };

  if (overrides?.publishSignals !== false) {
    result.publication = await withSignalPublicationLock(() =>
      publishPipelineRunSignals(result, {
        config: effectiveConfig,
        nowMs: completedMs,
      })
    );

    if (result.publication.publishedSignals.length > 0) {
      for (const pubSig of result.publication.publishedSignals) {
        const key = profileByAsset.get(pubSig.canonicalAssetId);
        if (key && profileMetrics[key]) {
          profileMetrics[key].published += 1;
        }
      }
      await dispatchPublishedSignalAlerts(result.publication.publishedSignals, {
        config: effectiveConfig,
        nowMs: completedMs,
      });
    }

    // Record developing Early Setups separately from confirmed signals (never published into signal-store or Telegram signal stream)
    await withEarlySetupAlertsLock(() => recordEarlySetupAlerts(evaluatedCandidates, completedMs));

    const dqBlocked = evaluatedCandidates.filter((c) => c.dataQualityStatus !== 'PASS');
    if (dqBlocked.length > 0) {
      const assets = dqBlocked.slice(0, 5).map((c) => c.canonicalAssetId).join(', ');
      await dispatchSystemFailureAlert({
        eventType: 'DATA_QUALITY_FAILURE',
        scopeKey: `${effectiveConfig.scanning.profile}:${timeframe}`,
        timeframe,
        headline: `${dqBlocked.length} candidate(s) blocked by data-quality validation (${timeframe})`,
        details: [
          `Pipeline Run: ${pipelineRunId} | Profile: ${effectiveConfig.scanning.profile}`,
          `Affected Assets: ${assets}${dqBlocked.length > 5 ? ` (+${dqBlocked.length - 5} more)` : ''}`,
          `Sample Reason: ${dqBlocked[0].blockingReasons[0] ?? 'Missing or stale closed OHLCV candles'}`,
        ],
        config: effectiveConfig,
        nowMs: completedMs,
      });
    }
  }

  pipelineHistory.unshift(result);
  if (pipelineHistory.length > MAX_PIPELINE_HISTORY) {
    pipelineHistory.length = MAX_PIPELINE_HISTORY;
  }

  return result;
}

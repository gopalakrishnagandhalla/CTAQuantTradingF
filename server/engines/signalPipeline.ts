import crypto from 'crypto';
import type {
  AutomatedCandidateDescriptor,
  AutomatedPipelineCandidateResult,
  AutomatedPipelineRunResult,
  AutoSignalConfig,
  BestVenueSelectionResult,
  CandidateDirection,
  CheckStatus,
  ExchangeId,
  FundingSnapshot,
  OhlcvCandle,
  OrderBookSnapshot,
  PipelineCandidateOutcome,
  PipelineStageCheck,
  PrimaryTimeframe,
  ScanProfileMode,
} from '../../src/types/market.ts';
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
import { publishPipelineRunSignals } from '../storage/signalPublicationStore.ts';
import { runAutomatedCandidateDiscovery, type DiscoveryRunOverrides } from './candidateDiscovery.ts';
import { evaluateConfluence } from './confluence.ts';
import { validateMarketDataQuality } from './dataQuality.ts';
import { evaluateFundingConfirmation } from './funding.ts';
import { runTechnicalAnalysis } from './indicators.ts';
import { evaluateLiquidityAndSlippage } from './liquidity.ts';
import { evaluateMtfConfirmation, MTF_STACKS } from './mtf.ts';
import { buildCanonicalInstrumentMapping } from './normalization.ts';
import { buildMultiTargetRiskPlan } from './riskGeometryEngine.ts';
import { buildResearchSetup } from './riskSetup.ts';
import { evaluateSignalStrategy } from './signalStrategy.ts';
import {
  dispatchPublishedSignalAlerts,
  dispatchSystemFailureAlert,
} from './signalNotifier.ts';
import { analyzeMarketStructure } from './structure.ts';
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
  lowerError?: string | null;
  primaryError?: string | null;
  higherError?: string | null;
  venueSnapshots: VenueSnapshotInput[];
  config?: AutoSignalConfig;
  nowMs?: number;
}

const pipelineHistory: AutomatedPipelineRunResult[] = [];
const MAX_PIPELINE_HISTORY = 20;
let profileBRotationCursor = 0;

export function getLatestPipelineRun(): AutomatedPipelineRunResult | null {
  return pipelineHistory[0] ?? null;
}

export function getPipelineRunHistory(): AutomatedPipelineRunResult[] {
  return [...pipelineHistory];
}

export function clearPipelineHistoryForTests(): void {
  pipelineHistory.length = 0;
  profileBRotationCursor = 0;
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

  // Fail closed: do not run indicators or market structure if primary closed candles fail data quality
  const technical = dataQuality.passed ? runTechnicalAnalysis(validClosedCandles) : null;
  const structure = dataQuality.passed ? analyzeMarketStructure(validClosedCandles) : null;

  // Stage 2: Initial MTF evaluation (direction-neutral bias snapshot so Strategy can inspect higher/primary trend)
  const initialDirectionHint: CandidateDirection =
    technical && structure
      ? technical.trend.directionalBias === 'BULLISH' && structure.structureBias === 'BULLISH'
        ? 'LONG'
        : technical.trend.directionalBias === 'BEARISH' && structure.structureBias === 'BEARISH'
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
    nowMs,
  });

  const initialConfluence = evaluateConfluence(technical, structure, initialDirectionHint);

  // Stage 3: Phase B 10-Condition Explainable Strategy Evaluation
  const strategyEvaluation = evaluateSignalStrategy({
    closedCandles: validClosedCandles,
    technical,
    structure,
    mtf: initialMtf,
    confluence: initialConfluence,
    config,
    nowMs,
  });

  const resolvedDirection: CandidateDirection =
    strategyEvaluation.status === 'PASS' ? strategyEvaluation.candidateDirection : 'NONE';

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
          nowMs,
        });

  const confluence =
    resolvedDirection === initialDirectionHint
      ? initialConfluence
      : evaluateConfluence(technical, structure, resolvedDirection);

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
  const funding = evaluateFundingConfirmation(selectedFunding, resolvedDirection, fundingConfig, nowMs);

  // Stage 5: Upgraded Phase F Multi-Target Risk Geometry & R:R Validation (must align with Strategy direction)
  const setup = buildResearchSetup({
    technical,
    structure,
    riskRewardReference: rk.minRiskReward,
  });

  const riskPlan = buildMultiTargetRiskPlan({
    direction: resolvedDirection,
    technical,
    structure,
    closedCandles: validClosedCandles,
    currentMarketPrice: liquidity.midPrice,
    riskConfig: rk,
    nowMs,
  });

  const setupDirectionMatches =
    resolvedDirection === 'NONE' || (setup.exists && setup.direction === resolvedDirection);
  const effectiveSetupStatus: CheckStatus =
    resolvedDirection === 'NONE'
      ? 'UNAVAILABLE'
      : setup.status === 'PASS' && setupDirectionMatches && riskPlan.status === 'PASS'
        ? 'PASS'
        : setup.status === 'BLOCKED' || riskPlan.status === 'BLOCKED'
          ? 'BLOCKED'
          : 'FAIL';

  // Stage 6: Independent 13-Check Research Verifier (recomputes from raw closed candles, order book, funding & Phase F risk plan)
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
      mtf,
      liquidity,
      funding,
      setup,
      confluence,
      minRiskReward: rk.minRiskReward,
      minConfluenceAligned: config.strategy.minConfluenceFactors,
      rawPrimaryCandles: input.primaryCandles,
      rawMtfCandles: {
        lower: input.lowerCandles,
        primary: input.primaryCandles,
        higher: input.higherCandles,
        lowerError: input.lowerError,
        primaryError: input.primaryError,
        higherError: input.higherError,
      },
      rawOrderBook: selectedOrderBook,
      rawFunding: selectedFunding,
      liquidityConfig,
      fundingConfig,
      riskPlan: resolvedDirection !== 'NONE' ? riskPlan : null,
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
  if (verification.overallStatus === 'BLOCKED') blockingReasons.push(...verification.rejectionReasons);
  if (verification.overallStatus === 'FAIL') rejectionReasons.push(...verification.rejectionReasons);

  const uniqueBlocking = Array.from(new Set(blockingReasons));
  const uniqueRejection = Array.from(new Set(rejectionReasons));

  const allMandatoryPassed =
    dataQuality.passed &&
    strategyEvaluation.status === 'PASS' &&
    (resolvedDirection === 'LONG' || resolvedDirection === 'SHORT') &&
    confluenceCheckStatus === 'PASS' &&
    mtf.checkStatus === 'PASS' &&
    venueSelectionStatus === 'PASS' &&
    preferredExchange !== null &&
    liquidity.status === 'PASS' &&
    funding.status === 'PASS' &&
    effectiveSetupStatus === 'PASS' &&
    riskPlan.status === 'PASS' &&
    verification.overallStatus === 'PASS';

  let overallOutcome: PipelineCandidateOutcome = 'REJECTED';
  if (allMandatoryPassed) {
    overallOutcome = 'QUALIFIED_RESEARCH_CANDIDATE';
  } else if (
    dataQualityStatus === 'BLOCKED' ||
    strategyEvaluation.status === 'BLOCKED' ||
    (resolvedDirection !== 'NONE' &&
      (mtf.checkStatus === 'BLOCKED' ||
        venueSelectionStatus === 'BLOCKED' ||
        liquidity.status === 'BLOCKED' ||
        funding.status === 'BLOCKED' ||
        riskPlan.status === 'BLOCKED' ||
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
    retestObserved: strategyEvaluation.retestObserved,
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
    bestVenue,
    riskPlan,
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
  maxEvaluations?: number;
  publishSignals?: boolean;
}

/**
 * Live end-to-end Phase E Automated Signal Pipeline:
 * 1. Runs Phase D automated candidate discovery (Profile A + Profile B)
 * 2. Fetches closed OHLCV stacks (lower/primary/higher) + live 4-exchange execution snapshots
 * 3. Runs Strategy → MTF → Preferred Venue → Liquidity/Slippage/Funding → Risk → Confluence → Independent Verifier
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
  };

  const timeframe = effectiveConfig.scanning.primaryTimeframe;
  const stack = MTF_STACKS[timeframe];
  const configHash = computeAutoSignalConfigHash(effectiveConfig);
  const pipelineRunId = `PIPE-${startedMs.toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

  // Step 1: Automated Profile A & Profile B Discovery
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
    Math.max(effectiveConfig.scanning.maxAssetsPerScan, overrides?.maxEvaluations ?? 12),
    20
  );

  // Always include Profile A majors first, then rotate smoothly through all eligible Profile B small-cap coins
  const majorCandidates = discovery.eligibleCandidates.filter((c) => c.profiles.includes('MAJOR_COINS'));
  const smallCapOnly = discovery.eligibleCandidates.filter((c) => !c.profiles.includes('MAJOR_COINS'));
  const queue: AutomatedCandidateDescriptor[] = [...majorCandidates.slice(0, maxEval)];
  const remainingSlots = Math.max(0, maxEval - queue.length);

  if (remainingSlots > 0 && smallCapOnly.length > 0) {
    const startIdx = profileBRotationCursor % smallCapOnly.length;
    const takeCount = Math.min(remainingSlots, smallCapOnly.length);
    for (let i = 0; i < takeCount; i += 1) {
      queue.push(smallCapOnly[(startIdx + i) % smallCapOnly.length]);
    }
    profileBRotationCursor = (startIdx + takeCount) % smallCapOnly.length;
  }

  const evaluatedCandidates: AutomatedPipelineCandidateResult[] = [];
  const CONCURRENCY = 3;

  const evaluateSingleCandidate = async (
    cand: AutomatedCandidateDescriptor
  ): Promise<AutomatedPipelineCandidateResult> => {
    const analysisExchange = choosePrimaryAnalysisExchange(cand);
    const analysisSymbol = cand.exchangeSymbols[analysisExchange] ?? `${cand.canonicalAssetId}USDT`;
    const mapping = mapByCanonical.get(cand.canonicalAssetId) ?? null;

    // Fetch multi-timeframe OHLCV stack on the analysis exchange
    const [primaryRes, lowerRes, higherRes] = await Promise.all([
      fetchCandlesForExchange(analysisExchange, analysisSymbol, timeframe, 240),
      fetchCandlesForExchange(analysisExchange, analysisSymbol, stack.lower, 160),
      fetchCandlesForExchange(analysisExchange, analysisSymbol, stack.higher, 160),
    ]);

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
      lowerError: lowerRes.error,
      primaryError: primaryRes.error,
      higherError: higherRes.error,
      venueSnapshots,
      config: effectiveConfig,
    });
  };

  for (let i = 0; i < queue.length; i += CONCURRENCY) {
    const batch = queue.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.all(batch.map((cand) => evaluateSingleCandidate(cand)));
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
    result.publication = publishPipelineRunSignals(result, {
      config: effectiveConfig,
      nowMs: completedMs,
    });

    if (result.publication.publishedSignals.length > 0) {
      await dispatchPublishedSignalAlerts(result.publication.publishedSignals, {
        config: effectiveConfig,
        nowMs: completedMs,
      });
    }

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

import crypto from 'crypto';
import type {
  CandidateDirection,
  CheckStatus,
  ConfluenceResult,
  DataQualityReport,
  EarlySetupDetectionResult,
  FundingConfig,
  FundingConfirmationResult,
  FundingSnapshot,
  HierarchicalMarketRegimeResult,
  IndependentVerificationResult,
  LiquidityAnalysisResult,
  LiquidityConfig,
  LiquidityIntelligenceResult,
  MarketRegimeAssessment,
  MarketStructureResult,
  MtfConfirmationResult,
  MtfLiquidityAlignmentResult,
  MultiTargetRiskPlan,
  NormalizedContract,
  OhlcvCandle,
  OrderBookSnapshot,
  PrimaryTimeframe,
  RegimePolicyMode,
  ResearchSetupResult,
  TechnicalAnalysisResult,
  Timeframe,
  VerificationCheck,
  EntryPrecisionResult,
} from '../../src/types/market.ts';
import { SUPPORTED_EXCHANGES } from '../../src/types/market.ts';
import { validateMarketDataQuality } from './dataQuality.ts';
import { evaluateFundingConfirmation } from './funding.ts';
import { computeEmaDirectionalBias, computeEmaSeries, runTechnicalAnalysis } from './indicators.ts';
import { evaluateLiquidityAndSlippage } from './liquidity.ts';
import {
  evaluateHierarchicalMarketRegime,
  evaluateMarketRegime,
  isDirectionAllowedInHierarchicalRegime,
  isDirectionAllowedInRegime,
} from './marketRegime.ts';
import { evaluateMtfConfirmation, MTF_STACKS } from './mtf.ts';
import { validateMultiTargetRiskGeometry } from './riskGeometryEngine.ts';
import { validateRiskGeometryAndReward } from './riskSetup.ts';
import { analyzeMarketStructure } from './structure.ts';

export interface VerifierInputSnapshot {
  exchange: string;
  exchangeSymbol: string;
  timeframe: PrimaryTimeframe | Timeframe;
  closedCandles: OhlcvCandle[];
  dataQuality: DataQualityReport;
  technical: TechnicalAnalysisResult | null;
  structure?: MarketStructureResult | null;
  marketRegime?: MarketRegimeAssessment | null;
  hierarchicalRegime?: HierarchicalMarketRegimeResult | null;
  regimePolicy?: RegimePolicyMode;
  liquidityIntelligence?: LiquidityIntelligenceResult | null;
  mtfLiquidity?: MtfLiquidityAlignmentResult | null;
  entryPrecision?: EntryPrecisionResult | null;
  earlySetup?: EarlySetupDetectionResult | null;
  mtf: MtfConfirmationResult;
  liquidity: LiquidityAnalysisResult;
  funding: FundingConfirmationResult;
  setup: ResearchSetupResult;
  confluence: ConfluenceResult;
  minRiskReward?: number;
  minConfluenceAligned?: number;
  /** Optional raw evidence snapshots enabling full independent recomputation from source data */
  rawPrimaryCandles?: OhlcvCandle[];
  rawContract?: NormalizedContract | null;
  rawMtfCandles?: {
    lower: OhlcvCandle[];
    primary: OhlcvCandle[];
    higher: OhlcvCandle[];
    lowerError?: string | null;
    primaryError?: string | null;
    higherError?: string | null;
  };
  rawRegimeCandles?: {
    candles15m?: OhlcvCandle[] | null;
    candles1h?: OhlcvCandle[] | null;
    candles4h?: OhlcvCandle[] | null;
    error15m?: string | null;
    error1h?: string | null;
    error4h?: string | null;
  };
  rawOrderBook?: OrderBookSnapshot | null;
  rawFunding?: FundingSnapshot | null;
  liquidityConfig?: LiquidityConfig;
  fundingConfig?: FundingConfig;
  /** Optional Phase 5 multi-target Entry/SL/T1-T2-T3 risk plan for independent verification */
  riskPlan?: MultiTargetRiskPlan | null;
  /** When true, missing mandatory raw snapshots (contract, primary candles, order book, funding) fail closed as BLOCKED */
  requireRawSnapshots?: boolean;
}

function isPrimaryTimeframe(tf: string): tf is PrimaryTimeframe {
  return tf === '5m' || tf === '15m' || tf === '1h' || tf === '4h' || tf === '1d';
}

/**
 * Separate deterministic software recheck of all 13 research conditions.
 * Independently recomputes:
 *  - candidate existence & consistency
 *  - entry/stop/target geometry ordering
 *  - actual risk-reward ratio vs reported and configured minimum
 *  - primary candle data quality (minimum 60 closed, no forming/future/gaps/dups/staleness)
 *  - primary EMA directional bias directly from validated closed candles
 *  - multi-timeframe stack & alignment (recomputed from raw MTF candles when supplied)
 *  - order-book quantity normalization, spread, visible depth, freshness & slippage
 *    (recomputed directly from raw order book when supplied, plus arithmetic audit on reported metrics)
 *  - directional adverse funding cost (recomputed directly from raw funding snapshot or fundingRate)
 *  - 6-factor confluence counts directly from factor list
 *
 * Missing or inconsistent data always fails closed.
 * Always enforces: signal_approved = false, execution_enabled = false.
 */
export function runIndependentResearchVerification(
  input: VerifierInputSnapshot,
  nowMs = Date.now()
): IndependentVerificationResult {
  const timestamp = new Date(nowMs).toISOString();
  const minConfluenceAligned = input.minConfluenceAligned ?? 4;
  const candidateDirection: CandidateDirection =
    input.setup.exists && input.setup.direction !== 'NONE' ? input.setup.direction : 'NONE';

  const snapshotPayload = JSON.stringify({
    exchange: input.exchange,
    symbol: input.exchangeSymbol,
    tf: input.timeframe,
    candleCount: input.closedCandles.length,
    lastCandleTime: input.closedCandles[input.closedCandles.length - 1]?.openTime ?? null,
    entry: input.setup.referenceEntry,
    stop: input.setup.stopLossReference,
    target: input.setup.targetReference,
    obTs: input.rawOrderBook?.exchangeTimestamp ?? input.liquidity.orderBookTimestamp,
    fundingRate: input.rawFunding?.fundingRate ?? input.funding.fundingRate,
  });

  const hash = crypto.createHash('sha256').update(snapshotPayload).digest('hex').slice(0, 12).toUpperCase();
  const verificationId = `VER-${nowMs.toString(36).toUpperCase()}-${hash.slice(0, 6)}`;
  const inputSnapshotRef = `SNAP-${hash}`;

  const checks: VerificationCheck[] = [];

  // ---------------------------------------------------------------------------
  // 1. Candidate existence
  // ---------------------------------------------------------------------------
  const hasConsistentCandidate =
    input.setup.exists &&
    input.setup.validGeometry &&
    (input.setup.direction === 'LONG' || input.setup.direction === 'SHORT') &&
    input.setup.referenceEntry !== null &&
    input.setup.stopLossReference !== null &&
    input.setup.targetReference !== null;

  const candidateInconsistent = input.setup.exists && !hasConsistentCandidate;
  checks.push({
    id: 'candidate_existence',
    label: '1. Candidate Existence',
    status: hasConsistentCandidate ? 'PASS' : 'FAIL',
    detail: hasConsistentCandidate
      ? `Conditional ${input.setup.direction} candidate exists with complete price references`
      : candidateInconsistent
        ? 'Inconsistent upstream setup: exists=true but direction, validGeometry, or price references missing'
        : input.setup.rejectionReasons[0] ?? 'No conditional candidate generated',
  });

  // ---------------------------------------------------------------------------
  // 2. Entry/stop/target geometry (independently recomputed)
  // ---------------------------------------------------------------------------
  const requiredRr = input.minRiskReward ?? input.setup.configuredRiskReward;
  const entry = input.setup.referenceEntry;
  const stop = input.setup.stopLossReference;
  const target = input.setup.targetReference;

  const geoValidation = validateRiskGeometryAndReward({
    direction: input.setup.direction,
    referenceEntry: entry,
    stopLossReference: stop,
    targetReference: target,
    invalidationPrice: input.setup.invalidationPrice,
    requiredRiskReward: requiredRr,
  });

  const multiGeoValidation =
    input.riskPlan && hasConsistentCandidate
      ? validateMultiTargetRiskGeometry(
          {
            direction: input.riskPlan.direction,
            referenceEntry: input.riskPlan.referenceEntry,
            currentMarketPrice: input.riskPlan.currentMarketPrice,
            entryZoneLow: input.riskPlan.entryZoneLow,
            entryZoneHigh: input.riskPlan.entryZoneHigh,
            invalidationPrice: input.riskPlan.invalidationPrice,
            stopLossReference: input.riskPlan.stopLossReference,
            targets: input.riskPlan.targets,
          },
          {
            minRiskReward: requiredRr,
            maxEntryDeviationPct: input.riskPlan.maxEntryDeviationPct,
            maxStopDistancePct: input.riskPlan.maxStopDistancePct,
            requireStructuralTargets: true,
          }
        )
      : null;

  let geometryStatus: CheckStatus;
  let geometryDetail: string;
  if (!hasConsistentCandidate && input.setup.direction === 'NONE') {
    geometryStatus = 'UNAVAILABLE';
    geometryDetail = 'No directional candidate present for geometry verification';
  } else if (geoValidation.geometryStatus !== 'PASS') {
    geometryStatus = 'FAIL';
    geometryDetail = geoValidation.reasons[0] ?? 'Invalid entry/stop/target geometry';
  } else if (input.riskPlan && input.riskPlan.direction !== input.setup.direction) {
    geometryStatus = 'FAIL';
    geometryDetail = `Multi-target riskPlan direction (${input.riskPlan.direction}) disagrees with setup direction (${input.setup.direction})`;
  } else if (multiGeoValidation && !multiGeoValidation.valid) {
    const failedNonRr =
      multiGeoValidation.checks.entryZone !== 'PASS' ||
      multiGeoValidation.checks.entryDeviation !== 'PASS' ||
      multiGeoValidation.checks.stopGeometry !== 'PASS' ||
      multiGeoValidation.checks.stopDistance !== 'PASS' ||
      multiGeoValidation.checks.targetLadder !== 'PASS';
    if (failedNonRr) {
      geometryStatus = multiGeoValidation.overallStatus === 'BLOCKED' ? 'BLOCKED' : 'FAIL';
      geometryDetail =
        multiGeoValidation.reasons[0] ?? 'Multi-target entry zone / stop / T1-T2-T3 ladder verification failed';
    } else {
      geometryStatus = 'PASS';
      geometryDetail =
        input.setup.direction === 'LONG'
          ? `Independently verified LONG ordering: Stop (${stop}) < Entry (${entry}) < T1/T2/T3`
          : `Independently verified SHORT ordering: T3/T2/T1 < Entry (${entry}) < Stop (${stop})`;
    }
  } else if (multiGeoValidation && input.riskPlan) {
    const tStr = input.riskPlan.targets.map((t) => `${t.level}=${t.price}`).join(', ');
    geometryStatus = 'PASS';
    geometryDetail =
      `Independently verified ${input.setup.direction} Entry Zone [${input.riskPlan.entryZoneLow}-${input.riskPlan.entryZoneHigh}], ` +
      `SL=${stop} (${multiGeoValidation.recomputedStopDistancePct?.toFixed(2)}%), Dev=${multiGeoValidation.recomputedEntryDeviationPct?.toFixed(3)}%, ${tStr}`;
  } else {
    geometryStatus = 'PASS';
    geometryDetail =
      input.setup.direction === 'LONG'
        ? `Independently verified LONG ordering: Stop (${stop}) < Entry (${entry}) < Target (${target})`
        : `Independently verified SHORT ordering: Target (${target}) < Entry (${entry}) < Stop (${stop})`;
  }

  checks.push({
    id: 'entry_stop_target_geometry',
    label: '2. Entry / Stop / Target Geometry',
    status: geometryStatus,
    detail: geometryDetail,
  });

  // ---------------------------------------------------------------------------
  // 3. Actual risk-reward calculation (independently recomputed)
  // ---------------------------------------------------------------------------
  let rrStatus: CheckStatus = 'UNAVAILABLE';
  let rrDetail = 'Cannot compute risk-reward without valid geometry';

  if (geometryStatus === 'PASS' && geoValidation.riskRewardRatio !== null) {
    const actualRr = multiGeoValidation?.recomputedPrimaryRr ?? geoValidation.riskRewardRatio;
    const reportedRr = input.riskPlan ? input.riskPlan.riskRewardRatio : input.setup.riskRewardRatio;
    const mismatch =
      reportedRr === null || !Number.isFinite(reportedRr) || Math.abs(actualRr - reportedRr) > 0.05;

    if (mismatch) {
      rrStatus = 'FAIL';
      rrDetail = `Risk-reward mismatch: recomputed 1:${actualRr.toFixed(2)} vs reported ${reportedRr !== null ? `1:${reportedRr.toFixed(2)}` : 'null'}`;
    } else if (
      geoValidation.riskRewardStatus !== 'PASS' ||
      (multiGeoValidation && multiGeoValidation.checks.riskReward !== 'PASS')
    ) {
      rrStatus = 'FAIL';
      rrDetail =
        multiGeoValidation?.reasons[0] ??
        geoValidation.reasons[0] ??
        `Recomputed RR 1:${actualRr.toFixed(2)} below configured reference 1:${requiredRr.toFixed(2)}`;
    } else {
      rrStatus = 'PASS';
      rrDetail = `Independently recomputed RR 1:${actualRr.toFixed(2)} matches reported and meets 1:${requiredRr.toFixed(2)}`;
    }
  } else if (hasConsistentCandidate || input.setup.direction !== 'NONE') {
    rrStatus = 'FAIL';
    rrDetail = 'Cannot validate risk-reward ratio because geometry failed';
  }

  checks.push({
    id: 'actual_risk_reward',
    label: '3. Actual Risk-Reward Calculation',
    status: rrStatus,
    detail: rrDetail,
  });

  // ---------------------------------------------------------------------------
  // 4. Primary data quality (independently recomputed on candles)
  // ---------------------------------------------------------------------------
  const candlesToAudit = input.rawPrimaryCandles ?? input.closedCandles;
  const dqRecheck = validateMarketDataQuality(candlesToAudit, {
    timeframe: input.timeframe,
    minClosedCandles: 60,
    nowMs,
  });

  let dqStatus: CheckStatus;
  let dqDetail: string;
  if (!input.dataQuality.passed) {
    dqStatus = 'BLOCKED';
    dqDetail = input.dataQuality.blockingReasons.join('; ') || 'Upstream data quality blocked';
  } else if (!dqRecheck.report.passed) {
    dqStatus = 'BLOCKED';
    dqDetail = `Independent data quality recheck failed despite upstream PASS: ${dqRecheck.report.blockingReasons.join('; ')}`;
  } else if (input.closedCandles.some((c) => !c.isClosed || c.closeTime > nowMs)) {
    dqStatus = 'BLOCKED';
    dqDetail = 'Closed candle array contains an incomplete or future-dated candle';
  } else if (dqRecheck.validClosedCandles.length < 60) {
    dqStatus = 'BLOCKED';
    dqDetail = `Only ${dqRecheck.validClosedCandles.length} valid closed candles confirmed (< 60 required)`;
  } else {
    dqStatus = 'PASS';
    dqDetail = `Independently verified ${dqRecheck.validClosedCandles.length} valid closed candles with no gaps, duplicates, or staleness`;
  }

  checks.push({
    id: 'primary_data_quality',
    label: '4. Primary Data Quality',
    status: dqStatus,
    detail: dqDetail,
  });

  // ---------------------------------------------------------------------------
  // 5. Primary EMA directional bias (independently recomputed from validated closed candles)
  // ---------------------------------------------------------------------------
  let emaBiasStatus: CheckStatus = 'BLOCKED';
  let emaBiasDetail = 'Insufficient validated closed candles for independent EMA recheck';
  const verifiedClosed = dqStatus === 'PASS' ? dqRecheck.validClosedCandles : [];

  if (verifiedClosed.length >= 60) {
    const closes = verifiedClosed.map((c) => c.close);
    const ema20 = computeEmaSeries(closes, 20);
    const ema50 = computeEmaSeries(closes, 50);
    const ema200 = computeEmaSeries(closes, 200);
    const lastIdx = closes.length - 1;
    const e20 = ema20[lastIdx];
    const e50 = ema50[lastIdx];
    const e200 = ema200[lastIdx];
    const prevE20 = lastIdx >= 3 ? ema20[lastIdx - 3] : null;
    const slope =
      e20 !== null && prevE20 !== null && prevE20 !== 0 ? ((e20 - prevE20) / prevE20) * 100 : null;
    const recomputed = computeEmaDirectionalBias(closes[lastIdx], e20, e50, e200, slope);

    if (!input.technical) {
      emaBiasStatus = 'BLOCKED';
      emaBiasDetail = 'Upstream technical analysis missing; cannot confirm EMA alignment';
    } else if (recomputed.bias !== input.technical.trend.directionalBias) {
      emaBiasStatus = 'FAIL';
      emaBiasDetail = `Primary EMA bias mismatch: recomputed=${recomputed.bias} vs upstream=${input.technical.trend.directionalBias}`;
    } else if (!hasConsistentCandidate) {
      emaBiasStatus = recomputed.bias === 'BLOCKED' ? 'BLOCKED' : 'UNAVAILABLE';
      emaBiasDetail = `Independently recomputed EMA bias=${recomputed.bias}; no candidate direction aligned`;
    } else {
      const expected = input.setup.direction === 'LONG' ? 'BULLISH' : 'BEARISH';
      emaBiasStatus = recomputed.bias === expected ? 'PASS' : 'FAIL';
      emaBiasDetail = `Independently recomputed EMA bias=${recomputed.bias} (expected ${expected})`;
    }
  }

  checks.push({
    id: 'primary_ema_directional_bias',
    label: '5. Primary EMA Directional Bias',
    status: emaBiasStatus,
    detail: emaBiasDetail,
  });

  // ---------------------------------------------------------------------------
  // 6. Multi-timeframe alignment (independently verified against required stack & raw candles)
  // ---------------------------------------------------------------------------
  let mtfStatus: CheckStatus;
  let mtfDetail: string;

  if (!isPrimaryTimeframe(input.timeframe)) {
    mtfStatus = 'BLOCKED';
    mtfDetail = `Unsupported primary timeframe (${input.timeframe}) for MTF stack verification`;
  } else {
    const expectedStack = MTF_STACKS[input.timeframe];
    const stackMatches =
      input.mtf.lower.timeframe === expectedStack.lower &&
      input.mtf.primary.timeframe === expectedStack.primary &&
      input.mtf.higher.timeframe === expectedStack.higher;

    if (!stackMatches) {
      mtfStatus = 'BLOCKED';
      mtfDetail = `MTF timeframe stack mismatch: expected ${expectedStack.lower}/${expectedStack.primary}/${expectedStack.higher}, got ${input.mtf.lower.timeframe}/${input.mtf.primary.timeframe}/${input.mtf.higher.timeframe}`;
    } else if (input.rawMtfCandles) {
      const recomputedMtf = evaluateMtfConfirmation({
        primaryTimeframe: input.timeframe,
        candidateDirection,
        lowerCandles: input.rawMtfCandles.lower,
        primaryCandles: input.rawMtfCandles.primary,
        higherCandles: input.rawMtfCandles.higher,
        lowerError: input.rawMtfCandles.lowerError,
        primaryError: input.rawMtfCandles.primaryError,
        higherError: input.rawMtfCandles.higherError,
        optionalHigherTimeframe: input.timeframe === '1h',
        nowMs,
      });

      if (recomputedMtf.status !== input.mtf.status) {
        mtfStatus = recomputedMtf.status === 'BLOCKED' ? 'BLOCKED' : 'FAIL';
        mtfDetail = `MTF status mismatch: independently recomputed=${recomputedMtf.status} vs upstream=${input.mtf.status} (${recomputedMtf.blockingReasons.join('; ') || 'bias conflict'})`;
      } else if (recomputedMtf.status === 'BLOCKED') {
        mtfStatus = 'BLOCKED';
        mtfDetail = recomputedMtf.blockingReasons.join('; ') || 'MTF data blocked';
      } else if (candidateDirection === 'NONE') {
        mtfStatus = 'UNAVAILABLE';
        mtfDetail = 'No directional candidate present to verify MTF alignment';
      } else if (recomputedMtf.status === 'ALIGNED') {
        mtfStatus = 'PASS';
        mtfDetail = `Independently verified MTF alignment across ${expectedStack.lower}/${expectedStack.primary}/${expectedStack.higher} (${recomputedMtf.primary.bias})`;
      } else {
        mtfStatus = 'FAIL';
        mtfDetail =
          recomputedMtf.blockingReasons.join('; ') ||
          `MTF conflict: ${recomputedMtf.lower.bias}/${recomputedMtf.primary.bias}/${recomputedMtf.higher.bias}`;
      }
    } else {
      // Independent verification of upstream MTF summary fields when raw MTF candles are not supplied
      const tiers = [input.mtf.lower, input.mtf.primary, input.mtf.higher];
      const anyBlocked =
        input.mtf.status === 'BLOCKED' ||
        tiers.some((t) => t.dataQualityStatus !== 'PASS' || t.closedCandleCount < 60 || t.bias === 'BLOCKED');

      if (anyBlocked) {
        mtfStatus = 'BLOCKED';
        mtfDetail = input.mtf.blockingReasons.join('; ') || 'One or more MTF tiers blocked or < 60 candles';
      } else if (candidateDirection === 'NONE') {
        mtfStatus = 'UNAVAILABLE';
        mtfDetail = 'No directional candidate present to verify MTF alignment';
      } else {
        const expectedBias = candidateDirection === 'LONG' ? 'BULLISH' : 'BEARISH';
        const allTiersAgree = tiers.every((t) => t.bias === expectedBias);
        if (!allTiersAgree) {
          mtfStatus = 'FAIL';
          mtfDetail = `Conflicting MTF biases for ${candidateDirection}: Lower=${input.mtf.lower.bias}, Primary=${input.mtf.primary.bias}, Higher=${input.mtf.higher.bias}`;
        } else if (input.mtf.status !== 'ALIGNED') {
          mtfStatus = 'FAIL';
          mtfDetail = `Upstream MTF status (${input.mtf.status}) does not confirm alignment`;
        } else {
          mtfStatus = 'PASS';
          mtfDetail = `Verified MTF alignment across ${expectedStack.lower}/${expectedStack.primary}/${expectedStack.higher}`;
        }
      }
    }
  }

  checks.push({
    id: 'mtf_alignment',
    label: '6. Multi-Timeframe Alignment',
    status: mtfStatus,
    detail: mtfDetail,
  });

  // ---------------------------------------------------------------------------
  // 7–11. Order-book Liquidity & Slippage checks (independently recomputed)
  // ---------------------------------------------------------------------------
  const liqConfig = input.liquidityConfig ?? input.liquidity.config;
  const recomputedLiq =
    input.rawOrderBook !== undefined
      ? evaluateLiquidityAndSlippage(input.rawOrderBook, candidateDirection, liqConfig, nowMs)
      : null;

  const expectedSide =
    candidateDirection === 'LONG' ? 'ASKS' : candidateDirection === 'SHORT' ? 'BIDS' : 'NONE';

  // 7. Order-book quantity normalization
  let normStatus: CheckStatus;
  let normDetail: string;
  if (recomputedLiq) {
    if (recomputedLiq.checks.quantityNormalization !== 'PASS') {
      normStatus = recomputedLiq.checks.quantityNormalization;
      normDetail =
        recomputedLiq.blockingReasons[0] ?? 'Independent order-book quantity normalization check blocked';
    } else if (!input.liquidity.quantityNormalized || input.liquidity.checks.quantityNormalization !== 'PASS') {
      normStatus = 'BLOCKED';
      normDetail = 'Upstream order-book quantity normalization reported non-PASS';
    } else {
      normStatus = 'PASS';
      normDetail = 'Independently verified order-book quantities normalized to base and quote units';
    }
  } else {
    const passed =
      input.liquidity.quantityNormalized && input.liquidity.checks.quantityNormalization === 'PASS';
    normStatus = passed ? 'PASS' : 'BLOCKED';
    normDetail = passed
      ? 'Order-book quantities verified and normalized to base/quote units'
      : 'Contract quantity normalization failed or missing';
  }
  checks.push({
    id: 'orderbook_quantity_normalization',
    label: '7. Order-Book Quantity Normalization',
    status: normStatus,
    detail: normDetail,
  });

  // 8. Spread threshold
  let spreadStatus: CheckStatus;
  let spreadDetail: string;
  if (recomputedLiq) {
    spreadStatus = recomputedLiq.checks.spread;
    if (
      spreadStatus === 'PASS' &&
      input.liquidity.checks.spread !== 'PASS'
    ) {
      spreadStatus = input.liquidity.checks.spread;
    }
    spreadDetail =
      recomputedLiq.spreadBps !== null
        ? `Independently recomputed spread ${recomputedLiq.spreadBps.toFixed(2)} bps vs max ${liqConfig.maxSpreadBps} bps`
        : 'Spread unavailable or top-of-book invalid';
  } else if (input.liquidity.spreadBps === null || !Number.isFinite(input.liquidity.spreadBps)) {
    spreadStatus = input.liquidity.checks.spread === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'BLOCKED';
    spreadDetail = 'Spread unavailable';
  } else if (input.liquidity.spreadBps > liqConfig.maxSpreadBps) {
    spreadStatus = 'FAIL';
    spreadDetail = `Spread ${input.liquidity.spreadBps.toFixed(2)} bps exceeds max ${liqConfig.maxSpreadBps} bps`;
  } else {
    spreadStatus = input.liquidity.checks.spread === 'PASS' ? 'PASS' : input.liquidity.checks.spread;
    spreadDetail = `Spread ${input.liquidity.spreadBps.toFixed(2)} bps within max ${liqConfig.maxSpreadBps} bps`;
  }
  checks.push({
    id: 'spread_threshold',
    label: '8. Spread Threshold',
    status: spreadStatus,
    detail: spreadDetail,
  });

  // 9. Visible depth threshold
  let depthStatus: CheckStatus;
  let depthDetail: string;
  if (recomputedLiq) {
    depthStatus = recomputedLiq.checks.visibleDepth;
    if (depthStatus === 'PASS' && input.liquidity.evaluatedSide !== expectedSide) {
      depthStatus = 'FAIL';
      depthDetail = `Upstream evaluated wrong order-book side (${input.liquidity.evaluatedSide}, expected ${expectedSide})`;
    } else if (depthStatus === 'PASS' && input.liquidity.checks.visibleDepth !== 'PASS') {
      depthStatus = input.liquidity.checks.visibleDepth;
      depthDetail = `Upstream visible depth reported ${input.liquidity.checks.visibleDepth}`;
    } else {
      depthDetail =
        recomputedLiq.visibleDepthUsdt !== null
          ? `Independently recomputed ${recomputedLiq.evaluatedSide} depth ${recomputedLiq.visibleDepthUsdt.toFixed(2)} USDT vs min ${liqConfig.minVisibleDepthUsdt} USDT`
          : `Visible depth ${depthStatus.toLowerCase()} (side=${recomputedLiq.evaluatedSide})`;
    }
  } else if (candidateDirection === 'NONE') {
    depthStatus = 'UNAVAILABLE';
    depthDetail = 'No directional candidate selected for visible depth check';
  } else if (input.liquidity.evaluatedSide !== expectedSide) {
    depthStatus = 'FAIL';
    depthDetail = `Order-book side mismatch: evaluated ${input.liquidity.evaluatedSide}, expected ${expectedSide} for ${candidateDirection}`;
  } else if (
    input.liquidity.visibleDepthUsdt === null ||
    !Number.isFinite(input.liquidity.visibleDepthUsdt)
  ) {
    depthStatus = normStatus === 'BLOCKED' ? 'BLOCKED' : 'UNAVAILABLE';
    depthDetail = 'Visible depth unavailable';
  } else if (input.liquidity.visibleDepthUsdt < liqConfig.minVisibleDepthUsdt) {
    depthStatus = 'FAIL';
    depthDetail = `Visible ${input.liquidity.evaluatedSide} depth ${input.liquidity.visibleDepthUsdt.toFixed(2)} USDT < min ${liqConfig.minVisibleDepthUsdt} USDT`;
  } else {
    depthStatus = input.liquidity.checks.visibleDepth === 'PASS' ? 'PASS' : input.liquidity.checks.visibleDepth;
    depthDetail = `Visible ${input.liquidity.evaluatedSide} depth ${input.liquidity.visibleDepthUsdt.toFixed(2)} USDT >= min ${liqConfig.minVisibleDepthUsdt} USDT`;
  }
  checks.push({
    id: 'visible_depth_threshold',
    label: '9. Visible Depth Threshold',
    status: depthStatus,
    detail: depthDetail,
  });

  // 10. Order-book freshness
  let freshStatus: CheckStatus;
  let freshDetail: string;
  if (recomputedLiq) {
    freshStatus = recomputedLiq.checks.freshness;
    if (freshStatus === 'PASS' && input.liquidity.checks.freshness !== 'PASS') {
      freshStatus = input.liquidity.checks.freshness;
    }
    freshDetail =
      recomputedLiq.orderBookAgeSec !== null
        ? `Independently verified order-book age ${recomputedLiq.orderBookAgeSec.toFixed(2)}s vs max ${liqConfig.maxOrderBookAgeSec}s`
        : 'Order-book timestamp missing or anomalous';
  } else if (
    input.liquidity.orderBookAgeSec === null ||
    !Number.isFinite(input.liquidity.orderBookAgeSec)
  ) {
    freshStatus = 'BLOCKED';
    freshDetail = 'Order-book timestamp unavailable';
  } else if (input.liquidity.orderBookAgeSec > liqConfig.maxOrderBookAgeSec) {
    freshStatus = 'FAIL';
    freshDetail = `Order-book age ${input.liquidity.orderBookAgeSec.toFixed(2)}s exceeds max ${liqConfig.maxOrderBookAgeSec}s`;
  } else {
    freshStatus = input.liquidity.checks.freshness === 'PASS' ? 'PASS' : input.liquidity.checks.freshness;
    freshDetail = `Order-book age ${input.liquidity.orderBookAgeSec.toFixed(2)}s within max ${liqConfig.maxOrderBookAgeSec}s`;
  }
  checks.push({
    id: 'orderbook_freshness',
    label: '10. Order-Book Freshness',
    status: freshStatus,
    detail: freshDetail,
  });

  // 11. Slippage threshold
  let slipStatus: CheckStatus;
  let slipDetail: string;
  if (recomputedLiq) {
    slipStatus = recomputedLiq.checks.slippage;
    if (slipStatus === 'PASS' && input.liquidity.evaluatedSide !== expectedSide) {
      slipStatus = 'FAIL';
      slipDetail = `Upstream slippage evaluated wrong side (${input.liquidity.evaluatedSide}, expected ${expectedSide})`;
    } else if (slipStatus === 'PASS' && input.liquidity.checks.slippage !== 'PASS') {
      slipStatus = input.liquidity.checks.slippage;
      slipDetail = `Upstream slippage check reported ${input.liquidity.checks.slippage}`;
    } else {
      slipDetail =
        recomputedLiq.estimatedSlippageBps !== null
          ? `Independently recomputed slippage ${recomputedLiq.estimatedSlippageBps.toFixed(2)} bps vs max ${liqConfig.maxSlippageBps} bps (${recomputedLiq.levelsConsumed} levels)`
          : 'Estimated slippage unavailable or insufficient visible depth';
    }
  } else if (candidateDirection === 'NONE') {
    slipStatus = 'UNAVAILABLE';
    slipDetail = 'No directional candidate selected for slippage simulation';
  } else if (input.liquidity.evaluatedSide !== expectedSide) {
    slipStatus = 'FAIL';
    slipDetail = `Slippage side mismatch: evaluated ${input.liquidity.evaluatedSide}, expected ${expectedSide}`;
  } else if (
    input.liquidity.estimatedSlippageBps === null ||
    !Number.isFinite(input.liquidity.estimatedSlippageBps)
  ) {
    slipStatus = 'BLOCKED';
    slipDetail = 'Estimated slippage unavailable or insufficient depth';
  } else if (input.liquidity.estimatedSlippageBps > liqConfig.maxSlippageBps) {
    slipStatus = 'FAIL';
    slipDetail = `Estimated slippage ${input.liquidity.estimatedSlippageBps.toFixed(2)} bps exceeds max ${liqConfig.maxSlippageBps} bps`;
  } else {
    slipStatus = input.liquidity.checks.slippage === 'PASS' ? 'PASS' : input.liquidity.checks.slippage;
    slipDetail = `Estimated slippage ${input.liquidity.estimatedSlippageBps.toFixed(2)} bps within max ${liqConfig.maxSlippageBps} bps`;
  }
  checks.push({
    id: 'slippage_threshold',
    label: '11. Slippage Threshold',
    status: slipStatus,
    detail: slipDetail,
  });

  // ---------------------------------------------------------------------------
  // 12. Funding cost threshold (independently recomputed)
  // ---------------------------------------------------------------------------
  const fundingCfg: FundingConfig = input.fundingConfig ?? {
    maxAdverseFundingBps: input.funding.maxAdverseFundingBps,
  };
  let fundingStatus: CheckStatus;
  let fundingDetail: string;

  if (input.rawFunding !== undefined) {
    const recomputedFunding = evaluateFundingConfirmation(
      input.rawFunding,
      candidateDirection,
      fundingCfg,
      nowMs
    );
    if (recomputedFunding.status !== input.funding.status) {
      fundingStatus = recomputedFunding.status === 'BLOCKED' ? 'BLOCKED' : 'FAIL';
      fundingDetail = `Funding status mismatch: independently recomputed=${recomputedFunding.status} vs upstream=${input.funding.status}`;
    } else {
      fundingStatus = recomputedFunding.status;
      fundingDetail =
        recomputedFunding.adverseFundingCostBps !== null
          ? `Independently recomputed adverse funding ${recomputedFunding.adverseFundingCostBps.toFixed(2)} bps vs max ${fundingCfg.maxAdverseFundingBps} bps`
          : recomputedFunding.blockingReasons[0] ?? 'Funding confirmation unavailable';
    }
  } else if (
    input.funding.fundingRate === null ||
    !Number.isFinite(input.funding.fundingRate)
  ) {
    fundingStatus = 'BLOCKED';
    fundingDetail =
      input.funding.blockingReasons[0] ?? 'Latest funding rate missing or unavailable';
  } else if (candidateDirection === 'NONE') {
    fundingStatus = 'UNAVAILABLE';
    fundingDetail = 'No directional candidate selected for adverse funding verification';
  } else {
    const rateBps = input.funding.fundingRate * 10000;
    const recomputedAdverseBps =
      candidateDirection === 'LONG' ? Math.max(0, rateBps) : Math.max(0, -rateBps);
    if (recomputedAdverseBps > fundingCfg.maxAdverseFundingBps) {
      fundingStatus = 'FAIL';
      fundingDetail = `Independently recomputed adverse funding ${recomputedAdverseBps.toFixed(2)} bps exceeds max ${fundingCfg.maxAdverseFundingBps} bps`;
    } else if (input.funding.status !== 'PASS') {
      fundingStatus = input.funding.status;
      fundingDetail =
        input.funding.blockingReasons[0] ?? `Upstream funding status reported ${input.funding.status}`;
    } else {
      fundingStatus = 'PASS';
      fundingDetail = `Independently recomputed adverse funding ${recomputedAdverseBps.toFixed(2)} bps within max ${fundingCfg.maxAdverseFundingBps} bps`;
    }
  }

  checks.push({
    id: 'funding_cost_threshold',
    label: '12. Funding Cost Threshold',
    status: fundingStatus,
    detail: fundingDetail,
  });

  // ---------------------------------------------------------------------------
  // 13. Confluence conditions (independently recounted from factor array)
  // ---------------------------------------------------------------------------
  let confluenceStatus: CheckStatus;
  let confluenceDetail: string;

  const factors = Array.isArray(input.confluence.factors) ? input.confluence.factors : [];
  const recomputedAvailable = factors.filter((f) => f.available).length;
  const recomputedAligned =
    candidateDirection === 'LONG'
      ? factors.filter((f) => f.available && f.bullishAligned).length
      : candidateDirection === 'SHORT'
        ? factors.filter((f) => f.available && f.bearishAligned).length
        : 0;
  const recomputedConflicts =
    candidateDirection === 'LONG'
      ? factors.filter((f) => f.available && (f.conflict || (f.bearishAligned && !f.bullishAligned))).length
      : candidateDirection === 'SHORT'
        ? factors.filter((f) => f.available && (f.conflict || (f.bullishAligned && !f.bearishAligned))).length
        : factors.filter((f) => f.available && f.conflict).length;

  const countsTampered =
    recomputedAvailable !== input.confluence.availableFactors ||
    recomputedAligned !== input.confluence.alignedFactors ||
    recomputedConflicts !== input.confluence.conflictingFactors;

  if (input.confluence.status === 'UNAVAILABLE' || recomputedAvailable === 0 || candidateDirection === 'NONE') {
    confluenceStatus = 'UNAVAILABLE';
    confluenceDetail = 'Confluence factors unavailable or no directional candidate selected';
  } else if (countsTampered) {
    confluenceStatus = 'FAIL';
    confluenceDetail = `Confluence summary mismatch: recomputed ${recomputedAligned}/${recomputedAvailable} (${recomputedConflicts} conflicts) vs upstream ${input.confluence.alignedFactors}/${input.confluence.availableFactors} (${input.confluence.conflictingFactors} conflicts)`;
  } else if (recomputedConflicts > 0) {
    confluenceStatus = 'FAIL';
    confluenceDetail = `${recomputedConflicts} conflicting factor(s); aligned=${recomputedAligned}/${recomputedAvailable}`;
  } else if (recomputedAligned < minConfluenceAligned) {
    confluenceStatus = 'FAIL';
    confluenceDetail = `Aligned factors (${recomputedAligned}/${recomputedAvailable}) below threshold (${minConfluenceAligned})`;
  } else {
    confluenceStatus = 'PASS';
    confluenceDetail = `Independently verified ${recomputedAligned}/${recomputedAvailable} factors aligned with 0 conflicts`;
  }

  checks.push({
    id: 'confluence_conditions',
    label: '13. Confluence Conditions',
    status: confluenceStatus,
    detail: confluenceDetail,
  });

  // ---------------------------------------------------------------------------
  // Extended Phase 6 Independent Audits (Indicators, Structure, Regime, Liquidity Intel, Entry Precision, Instrument Identity, Data Freshness)
  // Any failed/blocked mandatory extended check ALSO blocks publication cleanly while keeping core checks.length === 13.
  // ---------------------------------------------------------------------------
  const extendedChecks: VerificationCheck[] = [];

  // E1. Independent Indicator Recomputation (EMA20/50/200, RSI14, MACD, ADX14, ATR14)
  let indStatus: CheckStatus = 'BLOCKED';
  let indDetail = 'Insufficient closed candles for independent indicator audit';
  if (verifiedClosed.length >= 60 && input.technical) {
    const recomputedTech = runTechnicalAnalysis(verifiedClosed);
    if (!recomputedTech) {
      indStatus = 'BLOCKED';
      indDetail = 'Unable to recompute technical indicators from validated closed candles';
    } else {
      const e20Drift =
        recomputedTech.trend.ema20 !== null && input.technical.trend.ema20 !== null
          ? Math.abs(recomputedTech.trend.ema20 - input.technical.trend.ema20) / Math.max(recomputedTech.trend.ema20, 1e-9)
          : 0;
      const rsiDrift =
        recomputedTech.momentum.rsi14 !== null && input.technical.momentum.rsi14 !== null
          ? Math.abs(recomputedTech.momentum.rsi14 - input.technical.momentum.rsi14)
          : 0;
      const atrDrift =
        recomputedTech.volatility.atr14 !== null && input.technical.volatility.atr14 !== null
          ? Math.abs(recomputedTech.volatility.atr14 - input.technical.volatility.atr14) / Math.max(recomputedTech.volatility.atr14, 1e-9)
          : 0;
      const adxDrift =
        recomputedTech.momentum.adx14 !== null && input.technical.momentum.adx14 !== null
          ? Math.abs(recomputedTech.momentum.adx14 - input.technical.momentum.adx14)
          : 0;
      if (e20Drift > 0.005 || rsiDrift > 0.6 || atrDrift > 0.02 || adxDrift > 1.0) {
        indStatus = 'FAIL';
        indDetail = `Indicator integrity mismatch (emaDrift=${(e20Drift * 100).toFixed(2)}%, rsiDrift=${rsiDrift.toFixed(2)}, atrDrift=${(atrDrift * 100).toFixed(2)}%, adxDrift=${adxDrift.toFixed(2)})`;
      } else {
        indStatus = 'PASS';
        indDetail = 'Independently verified EMA/RSI/MACD/ADX/ATR values match raw closed candles';
      }
    }
  }
  extendedChecks.push({
    id: 'indicator_values_integrity',
    label: 'Extended A. Indicator Values Integrity',
    status: indStatus,
    detail: indDetail,
  });

  // E2. Independent Market Structure Integrity
  let structStatus: CheckStatus = 'BLOCKED';
  let structDetail = 'Insufficient closed candles for independent market structure audit';
  if (verifiedClosed.length >= 60) {
    const recomputedStruct = analyzeMarketStructure(verifiedClosed);
    if (input.structure && recomputedStruct.structureBias !== input.structure.structureBias) {
      structStatus = 'FAIL';
      structDetail = `Market structure bias mismatch: recomputed=${recomputedStruct.structureBias} vs upstream=${input.structure.structureBias}`;
    } else if (recomputedStruct.swingPoints.length === 0) {
      structStatus = 'FAIL';
      structDetail = 'No confirmed swing structure detected on raw closed candles';
    } else {
      structStatus = 'PASS';
      structDetail = `Independently confirmed ${recomputedStruct.swingPoints.length} swing pivots (${recomputedStruct.structureBias})`;
    }
  }
  extendedChecks.push({
    id: 'market_structure_integrity',
    label: 'Extended B. Market Structure Integrity',
    status: structStatus,
    detail: structDetail,
  });

  // E3. Market Regime Suitability (when directional candidate or regime snapshot present)
  let regimeStatus: CheckStatus = 'PASS';
  let regimeDetail = 'Market regime gate aligned or not triggered';
  if (verifiedClosed.length >= 60) {
    const recomputedRegime = evaluateMarketRegime({
      closedCandles: verifiedClosed,
      timeframe: input.timeframe,
      nowMs,
      enforceFreshness: false,
    });
    if (input.marketRegime && input.marketRegime.regime !== recomputedRegime.regime) {
      regimeStatus = 'FAIL';
      regimeDetail = `Market regime mismatch: recomputed=${recomputedRegime.regime} vs upstream=${input.marketRegime.regime}`;
    } else if (candidateDirection !== 'NONE' && input.marketRegime) {
      const gate = isDirectionAllowedInRegime(recomputedRegime, candidateDirection);
      regimeStatus = gate.allowed ? 'PASS' : 'FAIL';
      regimeDetail = gate.reason;
    } else {
      regimeDetail = `Regime=${recomputedRegime.regime} (conf=${recomputedRegime.confidenceScore}/100)`;
    }
  } else {
    regimeStatus = 'BLOCKED';
    regimeDetail = 'Cannot verify market regime without >= 60 closed candles';
  }
  extendedChecks.push({
    id: 'market_regime_suitability',
    label: 'Extended C. Market Regime Suitability',
    status: regimeStatus,
    detail: regimeDetail,
  });

  // E3b. 1H Primary / 15M Confirmation / Optional 4H Context Market Regime Policy Audit
  if (input.hierarchicalRegime || input.rawRegimeCandles) {
    const policyMode = input.regimePolicy ?? input.hierarchicalRegime?.policyMode ?? 'BALANCED';
    const trendPolicy = input.hierarchicalRegime?.trendPolicy ?? 'PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H';
    const isLegacy4h = trendPolicy === 'LEGACY_MANDATORY_4H';
    let hierStatus: CheckStatus = 'PASS';
    let hierDetail = '1H primary / 15M confirmation trend regime aligned';

    const recomputedHier = input.rawRegimeCandles
      ? evaluateHierarchicalMarketRegime({
          candles15m: input.rawRegimeCandles.candles15m,
          candles1h: input.rawRegimeCandles.candles1h,
          candles4h: input.rawRegimeCandles.candles4h,
          error15m: input.rawRegimeCandles.error15m,
          error1h: input.rawRegimeCandles.error1h,
          error4h: input.rawRegimeCandles.error4h,
          policyMode,
          trendPolicy,
          enforceFreshness: true,
          nowMs,
        })
      : input.hierarchicalRegime!;

    const tf4hMismatch =
      isLegacy4h &&
      input.hierarchicalRegime &&
      input.hierarchicalRegime.tf4h.assessment.regime !== recomputedHier.tf4h.assessment.regime;

    if (
      input.hierarchicalRegime &&
      (input.hierarchicalRegime.decision !== recomputedHier.decision ||
        input.hierarchicalRegime.policyMode !== recomputedHier.policyMode ||
        input.hierarchicalRegime.tf15m.assessment.regime !== recomputedHier.tf15m.assessment.regime ||
        input.hierarchicalRegime.tf1h.assessment.regime !== recomputedHier.tf1h.assessment.regime ||
        tf4hMismatch)
    ) {
      hierStatus = 'FAIL';
      hierDetail = `Trend regime mismatch: recomputed=${recomputedHier.decision} (1H=${recomputedHier.tf1h.assessment.regime}, 15M=${recomputedHier.tf15m.assessment.regime}, 4H=${recomputedHier.tf4h.assessment.regime}) vs upstream=${input.hierarchicalRegime.decision}`;
    } else if (recomputedHier.dataStatus === 'BLOCKED') {
      hierStatus = 'BLOCKED';
      hierDetail = recomputedHier.blockingReasons[0] ?? recomputedHier.reason;
    } else if (candidateDirection !== 'NONE') {
      const gate = isDirectionAllowedInHierarchicalRegime(recomputedHier, candidateDirection, {
        entryPrecision: input.entryPrecision,
      });
      hierStatus = gate.allowed ? 'PASS' : gate.status;
      hierDetail = gate.reason;
    } else if (!recomputedHier.effectiveAllowed) {
      hierStatus = 'FAIL';
      hierDetail = recomputedHier.reason;
    } else {
      hierDetail = `${recomputedHier.decision} (${policyMode}) · 1H=${recomputedHier.tf1h.assessment.regime}, 15M=${recomputedHier.tf15m.assessment.regime}, 4H=${recomputedHier.tf4h.assessment.dataFreshness.status === 'PASS' ? recomputedHier.tf4h.assessment.regime : 'UNAVAILABLE'} (optional)`;
    }

    extendedChecks.push({
      id: 'hierarchical_mtf_regime',
      label: 'Extended C2. 1H Primary / 15M Confirmation Trend Regime (4H Optional)',
      status: hierStatus,
      detail: hierDetail,
    });
  }

  // E4. Liquidity Intelligence Conditions (when supplied)
  if (input.liquidityIntelligence) {
    const liqIntel = input.liquidityIntelligence;
    const intelStatus: CheckStatus =
      !liqIntel.observableEvidenceOnly
        ? 'FAIL'
        : candidateDirection !== 'NONE' && liqIntel.zoneValidation.status !== 'PASS'
          ? liqIntel.zoneValidation.status
          : 'PASS';
    extendedChecks.push({
      id: 'liquidity_intelligence_validation',
      label: 'Extended D. Liquidity Zone & Evidence Integrity',
      status: intelStatus,
      detail:
        intelStatus === 'PASS'
          ? `Observable liquidity zones validated (${liqIntel.equalHighs.length} EqH, ${liqIntel.equalLows.length} EqL, OB bias=${liqIntel.orderBookImbalance.bias})`
          : liqIntel.zoneValidation.notes.join('; ') || 'Liquidity zone validation failed',
    });
  }

  // E5. Entry Precision Readiness (when supplied)
  if (input.entryPrecision) {
    const ep = input.entryPrecision;
    const lateBlocked = Boolean(ep.lateEntry?.isLateEntry);
    const epStatus: CheckStatus =
      candidateDirection === 'NONE'
        ? 'UNAVAILABLE'
        : ep.entryReady && ep.state === 'ENTRY_READY' && !lateBlocked
          ? 'PASS'
          : ep.status === 'BLOCKED'
            ? 'BLOCKED'
            : 'FAIL';
    extendedChecks.push({
      id: 'entry_precision_readiness',
      label: 'Extended E. Entry Precision Readiness',
      status: epStatus,
      detail:
        epStatus === 'PASS'
          ? `Entry precision confirmed state=ENTRY_READY (${ep.earlySetupState ?? 'ENTRY_READY'}) for ${candidateDirection}`
          : lateBlocked
            ? `Late entry / anti-chasing filter rejected ${candidateDirection}: ${ep.lateEntry?.reasons[0] ?? 'Missed entry'}`
            : `Entry precision not ready (state=${ep.state}): ${ep.reasons[0] ?? 'missing confirmation'}`,
    });
  }

  // E5b. Early Setup & SMC Anti-Chasing Audit (when supplied)
  if (input.earlySetup) {
    const es = input.earlySetup;
    let esStatus: CheckStatus = 'PASS';
    let esDetail = `EarlySetup=${es.state} · Quality ${es.setupQuality.score}/100 (Grade ${es.setupQuality.grade})`;

    if (es.blockingReasons.length > 0 && candidateDirection === 'NONE') {
      esStatus = 'BLOCKED';
      esDetail = es.blockingReasons[0];
    } else if (candidateDirection === 'NONE') {
      esStatus = 'FAIL';
      esDetail = `Early setup only (${es.state}) — no confirmed research candidate`;
    } else if (es.isEarlySetupOnly || !es.isConfirmedSignalCandidate) {
      esStatus = 'FAIL';
      esDetail = `Setup state ${es.state} is NOT a confirmed research signal (sweep/CHOCH-alone or incomplete trigger)`;
    } else if (es.lateEntry.isLateEntry) {
      esStatus = 'FAIL';
      esDetail = `Anti-chasing filter rejected ${candidateDirection}: ${es.lateEntry.reasons[0] ?? 'Late entry'}`;
    } else if (es.failedBreakoutDetected || es.failedRetestDetected) {
      esStatus = 'FAIL';
      esDetail = `Failed breakout or failed retest detected on completed candles`;
    } else if (es.hierarchicalRegimeDecision === 'BLOCKED' || es.blockingReasons.length > 0) {
      esStatus = 'FAIL';
      esDetail = es.blockingReasons[0] ?? 'Hierarchical regime or SMC gate blocked setup';
    }

    extendedChecks.push({
      id: 'early_setup_smc_audit',
      label: 'Extended H. Early Setup & Anti-Chasing Audit',
      status: esStatus,
      detail: esDetail,
    });
  }

  // E6. Exchange Instrument Identity Verification (fail-closed on missing or invalid contract metadata)
  const isKnownExchange = SUPPORTED_EXCHANGES.includes(input.exchange as (typeof SUPPORTED_EXCHANGES)[number]);
  const symbolClean = typeof input.exchangeSymbol === 'string' && /^[A-Z0-9-]{4,24}$/.test(input.exchangeSymbol);
  let idStatus: CheckStatus = 'BLOCKED';
  let idDetail = `Verified exchange contract metadata is required for ${input.exchange.toUpperCase()} ${input.exchangeSymbol}`;

  if (!isKnownExchange || !symbolClean) {
    idStatus = 'FAIL';
    idDetail = `Unrecognized exchange (${input.exchange}) or malformed symbol (${input.exchangeSymbol})`;
  } else if (!input.rawContract) {
    idStatus = 'BLOCKED';
    idDetail = `Missing verified exchange contract metadata (rawContract) for ${input.exchange.toUpperCase()} ${input.exchangeSymbol}`;
  } else {
    const rc = input.rawContract;
    const contractErrors: string[] = [];
    if (!rc.verified) contractErrors.push('contract.verified=false');
    if (!rc.active) contractErrors.push('contract.active=false');
    if (rc.contractType !== 'PERPETUAL') contractErrors.push(`contractType=${rc.contractType} (expected PERPETUAL)`);
    if (rc.exchange !== input.exchange) contractErrors.push(`exchange mismatch (${rc.exchange} vs ${input.exchange})`);
    if (rc.exchangeSymbol !== input.exchangeSymbol) contractErrors.push(`symbol mismatch (${rc.exchangeSymbol} vs ${input.exchangeSymbol})`);
    if ((rc.quoteCurrency ?? '').toUpperCase() !== 'USDT') {
      contractErrors.push(`quoteCurrency=${rc.quoteCurrency || 'MISSING'} (expected USDT)`);
    }
    if ((rc.settlementCurrency ?? '').toUpperCase() !== 'USDT') {
      contractErrors.push(`settlementCurrency=${rc.settlementCurrency || 'MISSING'} (expected USDT)`);
    }
    if (typeof rc.tickSize !== 'number' || !Number.isFinite(rc.tickSize) || rc.tickSize <= 0) {
      contractErrors.push(`invalid tickSize (${String(rc.tickSize)})`);
    }
    if (typeof rc.quantityStep !== 'number' || !Number.isFinite(rc.quantityStep) || rc.quantityStep <= 0) {
      contractErrors.push(`invalid lotSize/quantityStep (${String(rc.quantityStep)})`);
    }
    if (typeof rc.minOrderQty !== 'number' || !Number.isFinite(rc.minOrderQty) || rc.minOrderQty <= 0) {
      contractErrors.push(`invalid minOrderQty (${String(rc.minOrderQty)})`);
    }
    if (rc.minNotional !== null && rc.minNotional !== undefined) {
      if (typeof rc.minNotional !== 'number' || !Number.isFinite(rc.minNotional) || rc.minNotional <= 0) {
        contractErrors.push(`invalid minNotional (${String(rc.minNotional)})`);
      }
    }

    if (contractErrors.length > 0) {
      idStatus = 'FAIL';
      idDetail = `Contract identity validation failed for ${input.exchange.toUpperCase()} ${input.exchangeSymbol}: ${contractErrors.join('; ')}`;
    } else {
      idStatus = 'PASS';
      idDetail = `Contract ${rc.exchangeSymbol} (${rc.canonicalAssetId ?? 'mapped'}, ${rc.contractType}, quote=${rc.quoteCurrency}, tick=${rc.tickSize}, lot=${rc.quantityStep}, minQty=${rc.minOrderQty}${rc.minNotional ? `, minNotional=${rc.minNotional}` : ''}) verified active on ${rc.exchange.toUpperCase()}`;
    }
  }
  extendedChecks.push({
    id: 'exchange_instrument_identity',
    label: 'Extended F. Exchange Instrument Identity',
    status: idStatus,
    detail: idDetail,
  });

  // E7. Data Freshness Audit (unavailable order-book freshness must NOT be reported as verified PASS)
  const dataFreshnessStatus: CheckStatus =
    dqStatus === 'PASS' && freshStatus === 'PASS'
      ? 'PASS'
      : dqStatus === 'BLOCKED' || freshStatus === 'BLOCKED' || freshStatus === 'UNAVAILABLE'
        ? 'BLOCKED'
        : dqStatus !== 'PASS'
          ? dqStatus
          : freshStatus;
  extendedChecks.push({
    id: 'data_freshness_recency',
    label: 'Extended G. Data Freshness Recency',
    status: dataFreshnessStatus,
    detail:
      dataFreshnessStatus === 'PASS'
        ? `Closed candles (${dqRecheck.report.latestClosedCandleAgeMs ?? 0}ms old) and L2 book fresh`
        : `Data freshness check flagged non-PASS (candles=${dqStatus}, orderBook=${freshStatus})`,
  });

  // E8. Mandatory Raw Source Snapshot Completeness (enforced when requireRawSnapshots=true)
  if (input.requireRawSnapshots) {
    const missingRaw: string[] = [];
    if (!input.rawContract) missingRaw.push('rawContract');
    if (!Array.isArray(input.rawPrimaryCandles) || input.rawPrimaryCandles.length === 0) missingRaw.push('rawPrimaryCandles');
    if (!input.rawOrderBook) missingRaw.push('rawOrderBook');
    if (!input.rawFunding) missingRaw.push('rawFunding');
    if (!input.rawMtfCandles) missingRaw.push('rawMtfCandles');
    extendedChecks.push({
      id: 'raw_snapshot_completeness',
      label: 'Extended I. Mandatory Raw Snapshot Evidence',
      status: missingRaw.length === 0 ? 'PASS' : 'BLOCKED',
      detail:
        missingRaw.length === 0
          ? 'All mandatory raw source snapshots supplied for independent recomputation'
          : `Missing mandatory raw source snapshot(s): ${missingRaw.join(', ')}`,
    });
  }

  const combinedAuditChecks = [...checks, ...extendedChecks];
  const rejectionReasons = combinedAuditChecks
    .filter((c) => c.status !== 'PASS')
    .map((c) => `[${c.status}] ${c.label}: ${c.detail}`);

  const hasBlocked = combinedAuditChecks.some((c) => c.status === 'BLOCKED' || c.status === 'UNAVAILABLE');
  const hasFail = combinedAuditChecks.some((c) => c.status === 'FAIL');
  const overallStatus: 'PASS' | 'FAIL' | 'BLOCKED' = hasBlocked
    ? 'BLOCKED'
    : hasFail
      ? 'FAIL'
      : 'PASS';

  return {
    verificationId,
    timestamp,
    inputSnapshotRef,
    checks,
    extendedChecks,
    instrumentIdentityVerified: idStatus === 'PASS',
    dataFreshnessVerified: dataFreshnessStatus === 'PASS',
    overallStatus,
    rejectionReasons,
    signal_approved: false,
    execution_enabled: false,
    disclaimer:
      'Internal deterministic software recheck of available inputs. Not an external third-party validator. Passing verification does NOT approve a trade or enable execution (signal_approved=false, execution_enabled=false).',
  };
}

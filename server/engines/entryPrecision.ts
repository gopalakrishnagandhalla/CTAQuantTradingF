import type {
  AutoSignalConfig,
  CandidateDirection,
  CheckStatus,
  EarlySetupState,
  EntryConfirmationItem,
  EntryPrecisionResult,
  EntryPrecisionState,
  FairValueGap,
  HierarchicalMarketRegimeResult,
  LateEntryDetectionResult,
  LiquidityIntelligenceResult,
  MarketRegimeAssessment,
  MarketStructureResult,
  MtfConfirmationResult,
  MtfLiquidityAlignmentResult,
  MultiTargetRiskPlan,
  OhlcvCandle,
  OrderBlockCandidate,
  SmcConfig,
  TechnicalAnalysisResult,
  Timeframe,
} from '../../src/types/market.ts';
import { TIMEFRAME_MS } from '../../src/types/market.ts';
import { evaluateRsiPullback } from './rsiPullback.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../storage/signalConfigStore.ts';
import {
  evaluateMarketRegime,
  isDirectionAllowedInHierarchicalRegime,
  isDirectionAllowedInRegime,
} from './marketRegime.ts';

export interface EntryPrecisionInput {
  candidateDirection: CandidateDirection;
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  mtf: MtfConfirmationResult | null;
  marketRegime?: MarketRegimeAssessment | null;
  hierarchicalRegime?: HierarchicalMarketRegimeResult | null;
  liquidityIntelligence?: LiquidityIntelligenceResult | null;
  mtfLiquidity?: MtfLiquidityAlignmentResult | null;
  riskPlan?: MultiTargetRiskPlan | null;
  minRiskReward?: number;
  currentMarketPrice?: number | null;
  timeframe?: Timeframe;
  config?: AutoSignalConfig;
  nowMs?: number;
}

function priceDecimals(v: number): number {
  if (v >= 1000) return 2;
  if (v >= 10) return 4;
  if (v >= 0.1) return 6;
  return 8;
}

function roundPrice(v: number): number {
  if (!Number.isFinite(v)) return v;
  return Number(v.toFixed(priceDecimals(v)));
}

export function resolveSmcConfig(cfg?: AutoSignalConfig): SmcConfig {
  const d = DEFAULT_AUTO_SIGNAL_CONFIG.strategy.smc!;
  const incoming = cfg?.strategy?.smc;
  return {
    pivotLookback: incoming?.pivotLookback ?? d.pivotLookback,
    equalLevelTolerancePct: incoming?.equalLevelTolerancePct ?? d.equalLevelTolerancePct,
    displacementMinBodyAtr: incoming?.displacementMinBodyAtr ?? d.displacementMinBodyAtr,
    displacementMinBodyRatio: incoming?.displacementMinBodyRatio ?? d.displacementMinBodyRatio,
    sweepLookbackBars: incoming?.sweepLookbackBars ?? d.sweepLookbackBars,
    sweepMinWickToBodyRatio: incoming?.sweepMinWickToBodyRatio ?? d.sweepMinWickToBodyRatio,
    retestMaxWaitBars: incoming?.retestMaxWaitBars ?? d.retestMaxWaitBars,
    requirePremiumDiscountAlignment:
      incoming?.requirePremiumDiscountAlignment ?? d.requirePremiumDiscountAlignment,
    requireDisplacementForChoch:
      incoming?.requireDisplacementForChoch ?? d.requireDisplacementForChoch,
    minSetupQualityScore: incoming?.minSetupQualityScore ?? d.minSetupQualityScore,
    maxLateEntryChaseAtr: incoming?.maxLateEntryChaseAtr ?? d.maxLateEntryChaseAtr,
    earlySetupExpiryBars: incoming?.earlySetupExpiryBars ?? d.earlySetupExpiryBars,
    structuralExtension: incoming?.structuralExtension ?? d.structuralExtension,
  };
}

/**
 * Evaluates late-entry / missed-entry chasing conditions deterministically:
 *  1. Price already moved too far from the entry zone (ATR / % extension)
 *  2. Entry deviation exceeds configured limit
 *  3. Reward/risk from current price vs stop-loss / target is no longer valid
 *  4. Market structure becomes invalid
 *  5. Price already ran too far from the breakout level or the protective swing. The entry zone is
 *     centred on the latest close, so checks 1-2 cannot see a rally that finished before this bar.
 *     In WARN mode this is reported without rejecting the setup.
 */
export function detectLateEntry(params: {
  direction: CandidateDirection;
  currentMarketPrice: number | null;
  referenceEntry: number | null;
  entryZoneLow: number | null;
  entryZoneHigh: number | null;
  stopLossReference: number | null;
  targetReference: number | null;
  atr14: number | null;
  maxEntryDeviationPct: number;
  maxLateEntryChaseAtr: number;
  minRiskReward: number;
  structuralInvalidated: boolean;
  breakoutLevel?: number | null;
  swingAnchorPrice?: number | null;
  structuralExtension?: SmcConfig['structuralExtension'];
}): LateEntryDetectionResult {
  const reasons: string[] = [];
  const dir = params.direction;
  const price = params.currentMarketPrice;
  const zLow = params.entryZoneLow;
  const zHigh = params.entryZoneHigh;
  const ref = params.referenceEntry;

  if (dir === 'NONE') {
    return {
      isLateEntry: false,
      priceMovedTooFarFromZone: false,
      entryDeviationExceeded: false,
      rewardRiskInvalid: false,
      structureInvalidated: false,
      distanceFromZonePct: null,
      distanceFromZoneAtr: null,
      projectedRiskReward: null,
      minRequiredRiskReward: params.minRiskReward,
      reasons: [],
    };
  }

  let distanceFromZonePct: number | null = null;
  let distanceFromZoneAtr: number | null = null;
  let entryDeviationExceeded = false;
  let priceMovedTooFarFromZone = false;

  if (price !== null && Number.isFinite(price) && price > 0 && ref !== null && ref > 0) {
    const devPct = (Math.abs(price - ref) / ref) * 100;
    if (devPct > params.maxEntryDeviationPct + 1e-6) {
      entryDeviationExceeded = true;
      reasons.push(
        `Entry deviation ${devPct.toFixed(3)}% exceeds configured max ${params.maxEntryDeviationPct}%`
      );
    }
  }

  if (price !== null && Number.isFinite(price) && zLow !== null && zHigh !== null && zHigh > 0) {
    // Directional chase beyond favorable side of zone
    const beyondZone =
      dir === 'LONG'
        ? Math.max(0, price - zHigh)
        : Math.max(0, zLow - price);
    const zoneMid = (zLow + zHigh) / 2;
    distanceFromZonePct = zoneMid > 0 ? Number(((beyondZone / zoneMid) * 100).toFixed(4)) : null;
    distanceFromZoneAtr =
      params.atr14 !== null && params.atr14 > 0
        ? Number((beyondZone / params.atr14).toFixed(2))
        : null;

    if (
      (distanceFromZoneAtr !== null && distanceFromZoneAtr > params.maxLateEntryChaseAtr) ||
      (distanceFromZonePct !== null && distanceFromZonePct > params.maxEntryDeviationPct)
    ) {
      priceMovedTooFarFromZone = true;
      reasons.push(
        `Price moved too far from entry zone [${roundPrice(zLow)}–${roundPrice(zHigh)}] (${distanceFromZonePct?.toFixed(2) ?? 'n/a'}% / ${distanceFromZoneAtr?.toFixed(2) ?? 'n/a'} ATR beyond zone)`
      );
    }
  }

  let projectedRiskReward: number | null = null;
  let rewardRiskInvalid = false;
  if (
    price !== null &&
    params.stopLossReference !== null &&
    params.targetReference !== null &&
    Number.isFinite(price) &&
    Number.isFinite(params.stopLossReference) &&
    Number.isFinite(params.targetReference)
  ) {
    const risk =
      dir === 'LONG'
        ? price - params.stopLossReference
        : params.stopLossReference - price;
    const reward =
      dir === 'LONG'
        ? params.targetReference - price
        : price - params.targetReference;

    if (risk <= 0 || reward <= 0) {
      rewardRiskInvalid = true;
      projectedRiskReward = 0;
      reasons.push('Live price crossed invalidation stop or already reached target (0R remaining)');
    } else {
      projectedRiskReward = Number((reward / risk).toFixed(2));
      if (projectedRiskReward + 0.01 < params.minRiskReward) {
        rewardRiskInvalid = true;
        reasons.push(
          `Effective R:R at current price degraded to 1:${projectedRiskReward.toFixed(2)} (below min 1:${params.minRiskReward.toFixed(2)})`
        );
      }
    }
  }

  const structureInvalidated = params.structuralInvalidated;
  if (structureInvalidated) {
    reasons.push('Market structure became invalid against setup direction');
  }

  const extensionAtr = (level: number | null | undefined): number | null =>
    price !== null && Number.isFinite(price) && level != null && Number.isFinite(level) && params.atr14 !== null && params.atr14 > 0
      ? Number(((dir === 'LONG' ? price - level : level - price) / params.atr14).toFixed(2))
      : null;
  const breakoutExtensionAtr = extensionAtr(params.breakoutLevel);
  const swingExtensionAtr = extensionAtr(params.swingAnchorPrice);
  const ext = params.structuralExtension;
  const structurallyExtended = Boolean(
    ext &&
      ((breakoutExtensionAtr !== null && breakoutExtensionAtr > ext.maxBreakoutAtr) ||
        (swingExtensionAtr !== null && swingExtensionAtr > ext.maxSwingAtr))
  );
  const extensionBlocks = structurallyExtended && ext?.mode === 'BLOCK';
  if (extensionBlocks) {
    reasons.push(
      `Price already extended ${breakoutExtensionAtr ?? 'n/a'} ATR from breakout / ${swingExtensionAtr ?? 'n/a'} ATR from swing (max ${ext?.maxBreakoutAtr} / ${ext?.maxSwingAtr})`
    );
  }

  const isLateEntry =
    extensionBlocks ||
    priceMovedTooFarFromZone || entryDeviationExceeded || rewardRiskInvalid || structureInvalidated;

  return {
    isLateEntry,
    priceMovedTooFarFromZone,
    entryDeviationExceeded,
    rewardRiskInvalid,
    structureInvalidated,
    distanceFromZonePct,
    distanceFromZoneAtr,
    breakoutExtensionAtr,
    swingExtensionAtr,
    structurallyExtended,
    projectedRiskReward,
    minRequiredRiskReward: params.minRiskReward,
    reasons,
  };
}

export interface DirectionalStructureEvaluation {
  anchorSwingPrice: number | null;
  alignedEventLevel: number | null;
  structuralBreached: boolean;
  opposingChoch: boolean;
  bosConfirmed: boolean;
  chochConfirmed: boolean;
  structureConfirmed: boolean;
  displacementObserved: boolean;
  orderBlockCandidate: OrderBlockCandidate | null;
  activeFvg: FairValueGap | null;
  failedBreakoutDetected: boolean;
  failedBreakoutReason: string | null;
  breakoutConfirmed: boolean;
  retestConfirmed: boolean;
  failedRetestDetected: boolean;
  retestDetail: string;
  alignedSweepPresent: boolean;
  barsSinceEvent: number | null;
}

export function inspectDirectionalStructureAndSmc(params: {
  direction: 'LONG' | 'SHORT';
  closedCandles: OhlcvCandle[];
  structure: MarketStructureResult;
  liquidityIntelligence?: LiquidityIntelligenceResult | null;
  atr14: number | null;
  smc: SmcConfig;
}): DirectionalStructureEvaluation {
  const { direction, closedCandles, structure, liquidityIntelligence, atr14, smc } = params;
  const isLong = direction === 'LONG';
  const expectedBias = isLong ? 'BULLISH' : 'BEARISH';
  const opposingBias = isLong ? 'BEARISH' : 'BULLISH';
  const n = closedCandles.length;
  const latestClose = closedCandles[n - 1]?.close ?? 0;

  const anchorSwing = isLong ? structure.recentSwingLow : structure.recentSwingHigh;
  const anchorSwingPrice = anchorSwing?.price ?? null;
  const structuralBreached =
    !anchorSwing || (isLong ? latestClose <= anchorSwing.price : latestClose >= anchorSwing.price);

  const alignedEvents = structure.events.filter((e) => e.direction === expectedBias);
  const latestAlignedEvent = alignedEvents.length > 0 ? alignedEvents[alignedEvents.length - 1] : null;
  const latestEvent = structure.latestEvent;
  const opposingChoch =
    latestEvent !== null && latestEvent.type === 'CHOCH' && latestEvent.direction === opposingBias;

  const barsSinceEvent = latestAlignedEvent ? n - 1 - latestAlignedEvent.index : null;

  const bosConfirmed = alignedEvents.some((e) => e.type === 'BOS') && latestEvent?.direction === expectedBias;
  const chochConfirmed = alignedEvents.some((e) => e.type === 'CHOCH') && latestEvent?.direction === expectedBias;

  // Displacement near or after latest aligned event (or in last 10 closed bars)
  const displacementEvents = structure.displacementEvents ?? [];
  const recentDispFloor = latestAlignedEvent
    ? Math.max(0, latestAlignedEvent.index - 2)
    : Math.max(0, n - 10);
  const displacementObserved = displacementEvents.some(
    (d) => d.direction === expectedBias && d.candleIndex >= recentDispFloor
  );

  // Active Order Block candidate (prefer unmitigated / retested / mitigated, reject if invalidated)
  const alignedObs = (structure.orderBlocks ?? []).filter((ob) => ob.direction === expectedBias);
  const latestOb = alignedObs.length > 0 ? alignedObs[alignedObs.length - 1] : null;
  const orderBlockInvalidated = latestOb?.status === 'INVALIDATED';
  const orderBlockCandidate = latestOb;

  // Active FVG
  const alignedFvgs = structure.fairValueGaps.filter((f) => f.direction === expectedBias);
  const activeFvg =
    [...alignedFvgs].reverse().find((f) => f.status !== 'INVALIDATED') ?? null;

  // False breakout detection: recent failed breakout at or above/below latest aligned level without stronger reclaim
  const recentFailedBreakouts = (structure.failedBreakouts ?? []).filter(
    (fb) => fb.direction === expectedBias && fb.candleIndex >= n - 5
  );
  const latestFailedBreakout =
    recentFailedBreakouts.length > 0 ? recentFailedBreakouts[recentFailedBreakouts.length - 1] : null;
  const failedBreakoutNotReclaimed =
    latestFailedBreakout !== null &&
    (isLong ? latestClose <= latestFailedBreakout.level : latestClose >= latestFailedBreakout.level);
  const failedBreakoutDetected =
    latestFailedBreakout !== null &&
    (failedBreakoutNotReclaimed ||
      (latestAlignedEvent !== null && latestFailedBreakout.candleIndex > latestAlignedEvent.index));

  // If CHOCH only (no BOS) and config requires displacement for CHOCH reversal, track whether reversal displacement occurred
  const chochFollowThroughOk =
    bosConfirmed || !smc.requireDisplacementForChoch || displacementObserved;

  const structureConfirmed =
    (bosConfirmed || chochConfirmed) &&
    !opposingChoch &&
    !orderBlockInvalidated;

  // Breakout confirmation: latest close holds past aligned level AND no unresolved false breakout
  const breakoutConfirmed =
    Boolean(latestAlignedEvent) &&
    !failedBreakoutDetected &&
    (isLong
      ? latestClose > (latestAlignedEvent?.level ?? Infinity)
      : latestClose < (latestAlignedEvent?.level ?? -Infinity));

  // Retest & Reclaim/Rejection confirmation + Failed Retest detection
  let retestConfirmed = false;
  let failedRetestDetected = false;
  let retestDetail = 'No post-break retest bar observed on closed candles yet.';

  if (latestAlignedEvent) {
    const postBars = closedCandles.slice(latestAlignedEvent.index + 1);
    const tol =
      atr14 !== null && Number.isFinite(atr14) && atr14 > 0
        ? Math.min(atr14 * 0.55, latestAlignedEvent.level * 0.008)
        : latestAlignedEvent.level * 0.005;

    for (let k = 0; k < postBars.length; k += 1) {
      const bar = postBars[k];
      if (isLong) {
        const touched =
          bar.low <= latestAlignedEvent.level + tol &&
          bar.low >= latestAlignedEvent.level - tol * 2.5;
        if (touched && bar.close > latestAlignedEvent.level) {
          retestConfirmed = true;
          failedRetestDetected = false;
          retestDetail = `Bullish retest & reclaim confirmed near ${roundPrice(latestAlignedEvent.level)}.`;
        } else if (bar.low <= latestAlignedEvent.level + tol && bar.close < latestAlignedEvent.level - tol * 0.25) {
          failedRetestDetected = true;
          retestConfirmed = false;
        }
      } else {
        const touched =
          bar.high >= latestAlignedEvent.level - tol &&
          bar.high <= latestAlignedEvent.level + tol * 2.5;
        if (touched && bar.close < latestAlignedEvent.level) {
          retestConfirmed = true;
          failedRetestDetected = false;
          retestDetail = `Bearish retest & rejection confirmed near ${roundPrice(latestAlignedEvent.level)}.`;
        } else if (bar.high >= latestAlignedEvent.level - tol && bar.close > latestAlignedEvent.level + tol * 0.25) {
          failedRetestDetected = true;
          retestConfirmed = false;
        }
      }
    }

    // If retest touched wrong side & price has NOT reclaimed yet, invalidate retest
    if (!retestConfirmed && failedRetestDetected) {
      retestDetail = `Failed retest: price tapped ${roundPrice(latestAlignedEvent.level)} and closed back on wrong side without ${isLong ? 'reclaim' : 'rejection'}.`;
    }

    if (!retestConfirmed && !failedRetestDetected) {
      const heldFvg = structure.fairValueGaps.find(
        (f) =>
          f.direction === expectedBias &&
          f.createdIndex >= latestAlignedEvent.index - 2 &&
          (f.status === 'PARTIALLY_FILLED' || f.status === 'MITIGATED') &&
          (isLong ? latestClose > f.low : latestClose < f.high)
      );
      if (heldFvg) {
        retestConfirmed = true;
        retestDetail = `${expectedBias} Fair Value Gap (${roundPrice(heldFvg.low)}–${roundPrice(heldFvg.high)}) retested and held.`;
      } else if (
        orderBlockCandidate &&
        (orderBlockCandidate.status === 'RETESTED' || orderBlockCandidate.status === 'MITIGATED') &&
        (isLong ? latestClose > orderBlockCandidate.zoneHigh : latestClose < orderBlockCandidate.zoneLow)
      ) {
        retestConfirmed = true;
        retestDetail = `${expectedBias} Order Block (${orderBlockCandidate.zoneLow}–${orderBlockCandidate.zoneHigh}) mitigated and held.`;
      }
    }
  }

  // Sweeps aligned with this direction
  const alignedSweepPresent = Boolean(
    liquidityIntelligence?.sweeps.some((s) =>
      isLong ? s.side === 'SELL_SIDE' && s.reclaimed : s.side === 'BUY_SIDE' && s.reclaimed
    )
  );

  // If structural break exists ONLY via CHOCH and displacement failed, note it in chochFollowThroughOk
  void chochFollowThroughOk;

  return {
    anchorSwingPrice,
    alignedEventLevel: latestAlignedEvent?.level ?? null,
    structuralBreached: structuralBreached || orderBlockInvalidated,
    opposingChoch,
    bosConfirmed,
    chochConfirmed,
    structureConfirmed,
    displacementObserved,
    orderBlockCandidate,
    activeFvg,
    failedBreakoutDetected,
    failedBreakoutReason: latestFailedBreakout?.reason ?? null,
    breakoutConfirmed,
    retestConfirmed,
    failedRetestDetected,
    retestDetail,
    alignedSweepPresent,
    barsSinceEvent,
  };
}

export function evaluateEntryPrecision(input: EntryPrecisionInput): EntryPrecisionResult {
  const nowMs = input.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const cfg = input.config ?? DEFAULT_AUTO_SIGNAL_CONFIG;
  const smc = resolveSmcConfig(cfg);
  const closedCandles = input.closedCandles.filter((c) => c.isClosed);
  const latestCandle = closedCandles[closedCandles.length - 1] ?? null;
  const currentMarketPrice =
    input.currentMarketPrice !== undefined &&
    input.currentMarketPrice !== null &&
    Number.isFinite(input.currentMarketPrice) &&
    input.currentMarketPrice > 0
      ? input.currentMarketPrice
      : latestCandle?.close ?? null;

  const emptyFailure = (
    state: EntryPrecisionState,
    earlySetupState: EarlySetupState,
    reason: string,
    status: CheckStatus
  ): EntryPrecisionResult => ({
    state,
    earlySetupState,
    candidateDirection: input.candidateDirection,
    entryReady: false,
    status,
    referenceEntry: null,
    entryZoneLow: null,
    entryZoneHigh: null,
    currentMarketPrice,
    entryDeviationPct: null,
    maxEntryDeviationPct: cfg.risk.maxEntryDeviationPct,
    confirmations: [],
    breakoutConfirmed: false,
    retestConfirmed: false,
    bosConfirmed: false,
    chochConfirmed: false,
    volumeConfirmed: false,
    momentumConfirmed: false,
    htfBiasAligned: false,
    entryZoneValid: false,
    entryDeviationValid: false,
    reasons: [reason],
    evaluatedAt,
  });

  if (input.candidateDirection === 'NONE') {
    return emptyFailure(
      'WAITING_FOR_SETUP',
      'NO_SETUP',
      'No active directional candidate; awaiting valid trend setup.',
      'UNAVAILABLE'
    );
  }

  if (!input.technical || !input.structure || closedCandles.length < 60 || !latestCandle) {
    return emptyFailure(
      'WAITING_FOR_SETUP',
      'NO_SETUP',
      'Insufficient closed candle data, technical indicators, or structure for entry precision evaluation.',
      'BLOCKED'
    );
  }

  const direction = input.candidateDirection;
  const isLong = direction === 'LONG';
  const expectedBias = isLong ? 'BULLISH' : 'BEARISH';
  const opposingBias = isLong ? 'BEARISH' : 'BULLISH';
  const { technical, structure, mtf } = input;
  const atr = technical.volatility.atr14;
  const latestClose = technical.latestClose;

  // Single-TF & Hierarchical Market Regime suitability gates
  const regime =
    input.marketRegime ??
    evaluateMarketRegime({
      closedCandles,
      technical,
      structure,
      timeframe: input.timeframe ?? cfg.scanning.primaryTimeframe,
      nowMs,
      enforceFreshness: false,
    });
  const singleRegimeGate = isDirectionAllowedInRegime(regime, direction);
  const hierRegimeGate = input.hierarchicalRegime
    ? isDirectionAllowedInHierarchicalRegime(input.hierarchicalRegime, direction)
    : null;
  const regimeAllowed = singleRegimeGate.allowed && (hierRegimeGate ? hierRegimeGate.allowed : true);
  const regimeReason =
    hierRegimeGate && !hierRegimeGate.allowed ? hierRegimeGate.reason : singleRegimeGate.reason;

  // Directional SMC & Structure audit (only completed candles)
  const smcEval = inspectDirectionalStructureAndSmc({
    direction,
    closedCandles,
    structure,
    liquidityIntelligence: input.liquidityIntelligence,
    atr14: atr,
    smc,
  });

  const {
    structuralBreached,
    opposingChoch,
    bosConfirmed,
    chochConfirmed,
    displacementObserved,
    failedBreakoutDetected,
    failedBreakoutReason,
    breakoutConfirmed,
    retestConfirmed,
    failedRetestDetected,
    retestDetail,
    alignedSweepPresent,
    barsSinceEvent,
  } = smcEval;

  // A CHOCH alone without displacement cannot auto-promote when requireDisplacementForChoch is enabled
  const chochOnlyWithoutDisplacement =
    chochConfirmed && !bosConfirmed && smc.requireDisplacementForChoch && !displacementObserved;
  const structureConfirmed = smcEval.structureConfirmed && !chochOnlyWithoutDisplacement;

  // Higher Timeframe Bias alignment
  const htfBiasAligned =
    Boolean(mtf) &&
    mtf?.higher.dataQualityStatus === 'PASS' &&
    mtf?.primary.dataQualityStatus === 'PASS' &&
    mtf?.higher.bias === expectedBias &&
    mtf?.primary.bias === expectedBias &&
    mtf?.status === 'ALIGNED';

  // Volume confirmation
  const rvol = technical.volume.relativeVolume;
  const volumeConfirmed =
    rvol !== null && Number.isFinite(rvol) && rvol >= cfg.strategy.minRelativeVolume;

  // Momentum confirmation (RSI pullback & recovery + MACD + ADX/DI)
  const rsiCheck = evaluateRsiPullback(
    technical,
    direction,
    cfg.strategy.rsiLongMaxExclusive,
    cfg.strategy.rsiShortMinExclusive
  );
  const rsiOk = rsiCheck.status === 'PASS';
  const { macd, macdSignal, macdHistogram, adx14, plusDi14, minusDi14 } = technical.momentum;
  const macdOk =
    !cfg.strategy.requireMacdAlignment ||
    (macd !== null &&
      macdSignal !== null &&
      macdHistogram !== null &&
      (isLong ? macdHistogram > 0 && macd > macdSignal : macdHistogram < 0 && macd < macdSignal));
  const adxOk =
    adx14 !== null &&
    plusDi14 !== null &&
    minusDi14 !== null &&
    adx14 >= cfg.strategy.minAdx &&
    (isLong ? plusDi14 > minusDi14 : minusDi14 > plusDi14);
  const momentumConfirmed = rsiOk && macdOk && adxOk;

  // Premium & Discount alignment (strict block if configured; otherwise logged)
  const pd = structure.premiumDiscount ?? null;
  const pdAligned = !pd ? true : isLong ? pd.alignedForLong : pd.alignedForShort;
  const pdGateOk = smc.requirePremiumDiscountAlignment ? pdAligned : true;

  // Bounded Entry Zone & Max Entry Deviation
  let referenceEntry: number | null = null;
  let entryZoneLow: number | null = null;
  let entryZoneHigh: number | null = null;
  let entryDeviationPct: number | null = null;
  let entryZoneValid = false;
  let entryDeviationValid = false;

  if (smcEval.anchorSwingPrice !== null && !structuralBreached && atr !== null && atr > 0) {
    referenceEntry = roundPrice(latestClose);
    const inv = roundPrice(smcEval.anchorSwingPrice);
    const devBand = referenceEntry * (cfg.risk.maxEntryDeviationPct / 100) * 0.5;
    const atrBand = atr * 0.25;
    const invCushion = Math.abs(referenceEntry - inv) * 0.35;
    const halfZone = Math.max(0, Math.min(devBand, atrBand, invCushion));

    entryZoneLow = roundPrice(referenceEntry - halfZone);
    entryZoneHigh = roundPrice(referenceEntry + halfZone);
    entryZoneValid =
      entryZoneLow > 0 &&
      entryZoneHigh > 0 &&
      entryZoneLow <= referenceEntry &&
      referenceEntry <= entryZoneHigh &&
      (isLong ? entryZoneLow > inv : entryZoneHigh < inv);

    if (currentMarketPrice !== null && referenceEntry > 0) {
      entryDeviationPct = Number(
        ((Math.abs(currentMarketPrice - referenceEntry) / referenceEntry) * 100).toFixed(4)
      );
      entryDeviationValid = entryDeviationPct <= cfg.risk.maxEntryDeviationPct + 1e-6;
    }
  }

  // Late-entry / anti-chasing check
  const minRr = input.minRiskReward ?? cfg.risk.minRiskReward;
  const targetForRrCheck =
    input.riskPlan?.primaryTargetPrice ??
    (isLong
      ? structure.recentSwingHigh && structure.recentSwingHigh.price > latestClose
        ? structure.recentSwingHigh.price
        : null
      : structure.recentSwingLow && structure.recentSwingLow.price < latestClose
        ? structure.recentSwingLow.price
        : null);
  const stopForRrCheck = input.riskPlan?.stopLossReference ?? smcEval.anchorSwingPrice;

  const lateEntry = detectLateEntry({
    breakoutLevel: smcEval.alignedEventLevel,
    swingAnchorPrice: smcEval.anchorSwingPrice,
    structuralExtension: smc.structuralExtension,
    direction,
    currentMarketPrice,
    referenceEntry,
    entryZoneLow,
    entryZoneHigh,
    stopLossReference: stopForRrCheck,
    targetReference: targetForRrCheck,
    atr14: atr,
    maxEntryDeviationPct: cfg.risk.maxEntryDeviationPct,
    maxLateEntryChaseAtr: smc.maxLateEntryChaseAtr,
    minRiskReward: minRr,
    structuralInvalidated: structuralBreached || opposingChoch,
  });

  // Expiry check
  const tfMs = TIMEFRAME_MS[input.timeframe ?? cfg.scanning.primaryTimeframe];
  const maxStaleBars = Math.max(
    smc.earlySetupExpiryBars,
    Math.round((cfg.risk.signalExpiryMinutes * 60_000) / Math.max(60_000, tfMs))
  );
  const eventStale = barsSinceEvent !== null && barsSinceEvent > maxStaleBars;
  const chasedFarAway =
    (entryDeviationPct !== null && entryDeviationPct > cfg.risk.maxEntryDeviationPct * 1.5) ||
    lateEntry.priceMovedTooFarFromZone ||
    lateEntry.entryDeviationExceeded ||
    (lateEntry.structurallyExtended && lateEntry.isLateEntry) ||
    lateEntry.rewardRiskInvalid;

  const retestRequired = cfg.strategy.structureConfirmationMode === 'RETEST_REQUIRED';
  const retestGateOk = retestRequired ? retestConfirmed && !failedRetestDetected : !failedRetestDetected;
  const liqZoneOk = input.liquidityIntelligence
    ? input.liquidityIntelligence.zoneValidation.status === 'PASS'
    : true;
  const mtfLiqOk = input.mtfLiquidity ? input.mtfLiquidity.status !== 'FAIL' : true;

  const confirmations: EntryConfirmationItem[] = [
    {
      id: 'regime_suitability',
      label: 'Market Regime Suitability',
      passed: regimeAllowed,
      status: hierRegimeGate && hierRegimeGate.status === 'BLOCKED' ? 'BLOCKED' : regimeAllowed ? 'PASS' : 'FAIL',
      detail: regimeReason,
    },
    {
      id: 'htf_bias',
      label: 'Higher Timeframe Bias',
      passed: htfBiasAligned,
      status: !mtf || mtf.higher.dataQualityStatus === 'BLOCKED' ? 'BLOCKED' : htfBiasAligned ? 'PASS' : 'FAIL',
      detail: mtf
        ? `Primary=${mtf.primary.bias}, Higher=${mtf.higher.bias} (expected ${expectedBias})`
        : 'MTF context unavailable',
    },
    {
      id: 'bos',
      label: 'BOS Confirmation',
      passed: bosConfirmed,
      status: bosConfirmed ? 'PASS' : 'FAIL',
      detail: bosConfirmed
        ? `Confirmed ${expectedBias} Break of Structure active.`
        : `No dominant ${expectedBias} BOS confirmation.`,
    },
    {
      id: 'choch',
      label: 'CHOCH Confirmation',
      passed: !chochOnlyWithoutDisplacement && (chochConfirmed || (!opposingChoch && bosConfirmed)),
      status: opposingChoch || chochOnlyWithoutDisplacement ? 'FAIL' : chochConfirmed || bosConfirmed ? 'PASS' : 'FAIL',
      detail: opposingChoch
        ? `Opposing ${opposingBias} CHOCH detected — prior structure invalidated.`
        : chochOnlyWithoutDisplacement
          ? `CHOCH observed without required displacement expansion — reversal not confirmed.`
          : chochConfirmed
            ? `Confirmed ${expectedBias} Change of Character reversal with displacement.`
            : 'Trend continuation active with no opposing CHOCH.',
    },
    {
      id: 'breakout',
      label: 'Breakout Confirmation',
      passed: breakoutConfirmed && structureConfirmed,
      status: breakoutConfirmed && structureConfirmed ? 'PASS' : 'FAIL',
      detail: failedBreakoutDetected
        ? failedBreakoutReason ?? 'False breakout detected on closed candles.'
        : breakoutConfirmed && structure.latestEvent
          ? `Closed price ${roundPrice(latestClose)} holds past ${structure.latestEvent.type} @ ${roundPrice(structure.latestEvent.level)}.`
          : 'Closed candle has not confirmed breakout past structure level.',
    },
    {
      id: 'retest',
      label: 'Retest Confirmation',
      passed: retestConfirmed && !failedRetestDetected,
      status: failedRetestDetected ? 'FAIL' : retestConfirmed ? 'PASS' : retestRequired ? 'FAIL' : 'PASS',
      detail: retestDetail,
    },
    {
      id: 'volume',
      label: 'Volume Confirmation',
      passed: volumeConfirmed,
      status: rvol === null ? 'BLOCKED' : volumeConfirmed ? 'PASS' : 'FAIL',
      detail:
        rvol !== null
          ? `Relative volume ${rvol.toFixed(2)}x vs min ${cfg.strategy.minRelativeVolume.toFixed(2)}x.`
          : 'Relative volume unavailable.',
    },
    {
      id: 'momentum',
      label: 'Momentum & RSI Pullback Confirmation',
      passed: momentumConfirmed,
      status: rsiCheck.status === 'BLOCKED' || adx14 === null || !Number.isFinite(adx14) ? 'BLOCKED' : momentumConfirmed ? 'PASS' : 'FAIL',
      detail: `${rsiCheck.detail} [${rsiCheck.status}], ADX=${adx14 !== null && Number.isFinite(adx14) ? adx14.toFixed(1) : 'n/a'}, MACD hist=${macdHistogram !== null && Number.isFinite(macdHistogram) ? macdHistogram.toFixed(5) : 'n/a'}.`,
    },
    {
      id: 'entry_zone',
      label: 'Entry Zone Validation',
      passed: entryZoneValid && liqZoneOk && mtfLiqOk,
      status: entryZoneValid && liqZoneOk && mtfLiqOk ? 'PASS' : 'FAIL',
      detail: !mtfLiqOk
        ? `1H liquidity conflict: ${input.mtfLiquidity?.reasons.join(' ')}`
        : entryZoneValid
          ? liqZoneOk
            ? `Valid entry zone [${entryZoneLow}, ${entryZoneHigh}] anchored above invalidation.`
            : `Opposing liquidity cluster obstructs entry zone: ${input.liquidityIntelligence?.zoneValidation.notes.join(' ')}`
          : 'Unable to construct valid bounded entry zone away from structural invalidation.',
    },
    {
      id: 'entry_deviation',
      label: 'Maximum Entry Deviation',
      passed: entryDeviationValid && !lateEntry.isLateEntry,
      status: entryDeviationPct === null ? 'BLOCKED' : entryDeviationValid && !lateEntry.isLateEntry ? 'PASS' : 'FAIL',
      detail:
        lateEntry.isLateEntry
          ? lateEntry.reasons[0] ?? 'Late entry / price chasing rejected'
          : entryDeviationPct !== null
            ? `Deviation ${entryDeviationPct.toFixed(3)}% vs max ${cfg.risk.maxEntryDeviationPct}%.`
            : 'Live price deviation unavailable.',
    },
    {
      id: 'premium_discount',
      label: 'Premium / Discount Zone',
      passed: pdGateOk,
      status: pdGateOk ? 'PASS' : 'FAIL',
      detail: pd
        ? `${pd.zone} (${pd.positionPct}% of dealing range)${smc.requirePremiumDiscountAlignment ? (pdAligned ? ' — aligned' : ' — mispriced for direction') : ''}`
        : 'Dealing range unavailable.',
    },
    {
      id: 'late_entry_guard',
      label: 'Anti-Chasing / Late Entry Guard',
      passed: !lateEntry.isLateEntry,
      status: lateEntry.isLateEntry ? 'FAIL' : 'PASS',
      detail: lateEntry.isLateEntry
        ? lateEntry.reasons.join('; ')
        : `${lateEntry.structurallyExtended ? 'WARNING: extended move — ' : 'Within entry window — '}${lateEntry.breakoutExtensionAtr ?? 'n/a'} ATR from breakout, ${lateEntry.swingExtensionAtr ?? 'n/a'} ATR from swing.`,
    },
  ];

  // Determine exact legacy EntryPrecisionState AND 11-state EarlySetupState
  let state: EntryPrecisionState;
  let earlySetupState: EarlySetupState;
  const reasons: string[] = [];

  if (
    structuralBreached ||
    opposingChoch ||
    failedRetestDetected ||
    failedBreakoutDetected
  ) {
    state = 'INVALIDATED';
    earlySetupState = 'INVALIDATED';
    if (structuralBreached) {
      reasons.push(
        `Structural invalidation level breached by latest close (${roundPrice(latestClose)} vs anchor ${smcEval.anchorSwingPrice !== null ? roundPrice(smcEval.anchorSwingPrice) : 'none'}).`
      );
    }
    if (opposingChoch) {
      reasons.push(`Opposing ${opposingBias} CHOCH invalidated ${direction} thesis.`);
    }
    if (failedRetestDetected) {
      reasons.push(retestDetail);
    }
    if (failedBreakoutDetected && failedBreakoutReason) {
      reasons.push(failedBreakoutReason);
    }
  } else if (eventStale || chasedFarAway) {
    state = 'ENTRY_EXPIRED';
    earlySetupState = 'EXPIRED';
    if (eventStale) {
      reasons.push(`Structure trigger occurred ${barsSinceEvent} bars ago (> ${maxStaleBars} window); setup expired.`);
    }
    if (lateEntry.reasons.length > 0) {
      reasons.push(...lateEntry.reasons);
    } else if (chasedFarAway) {
      reasons.push(
        `Market price moved ${entryDeviationPct?.toFixed(3)}% beyond entry zone (> max deviation); setup expired.`
      );
    }
  } else if (
    !regimeAllowed ||
    !htfBiasAligned ||
    !structureConfirmed ||
    !breakoutConfirmed ||
    !retestGateOk ||
    !volumeConfirmed ||
    !momentumConfirmed ||
    !entryZoneValid ||
    !entryDeviationValid ||
    !liqZoneOk ||
    !mtfLiqOk ||
    !pdGateOk ||
    lateEntry.isLateEntry
  ) {
    state =
      regimeAllowed && htfBiasAligned && structureConfirmed
        ? 'WAITING_FOR_CONFIRMATION'
        : 'WAITING_FOR_SETUP';

    // Map granular 11-state EarlySetupState
    if (failedRetestDetected) {
      earlySetupState = 'INVALIDATED';
    } else if (chochConfirmed && !bosConfirmed) {
      earlySetupState = 'CHOCH_OBSERVED';
    } else if (bosConfirmed && !breakoutConfirmed) {
      earlySetupState = 'BOS_CONFIRMED';
    } else if (breakoutConfirmed && !retestConfirmed) {
      earlySetupState = retestRequired || (barsSinceEvent !== null && barsSinceEvent >= 1)
        ? 'WAITING_FOR_RETEST'
        : 'BREAKOUT_CONFIRMED';
    } else if (retestConfirmed && (!volumeConfirmed || !momentumConfirmed || !entryZoneValid || !entryDeviationValid || !pdGateOk)) {
      earlySetupState =
        regimeAllowed && htfBiasAligned
          ? 'WAITING_FOR_ENTRY_TRIGGER'
          : 'RETEST_CONFIRMED';
    } else if (retestConfirmed) {
      earlySetupState = 'RETEST_CONFIRMED';
    } else if (alignedSweepPresent) {
      earlySetupState = 'LIQUIDITY_EVENT_DETECTED';
    } else if (!regimeAllowed || !htfBiasAligned) {
      earlySetupState = 'WAITING_FOR_ENTRY_TRIGGER';
    } else {
      earlySetupState = 'NO_SETUP';
    }

    for (const item of confirmations) {
      if (!item.passed || (item.id === 'retest' && retestRequired && !retestConfirmed)) {
        reasons.push(`${item.label}: ${item.detail}`);
      }
    }
  } else {
    state = 'ENTRY_READY';
    earlySetupState = 'ENTRY_READY';
    reasons.push(
      `All entry precision confirmations satisfied (${bosConfirmed ? 'BOS' : 'CHOCH'}${retestConfirmed ? '+Retest' : ''}${displacementObserved ? '+Displacement' : ''}, Volume, Momentum, HTF Regime & Liquidity, Zone [${entryZoneLow}–${entryZoneHigh}]).`
    );
  }

  const entryReady = state === 'ENTRY_READY' && earlySetupState === 'ENTRY_READY';
  const hasBlocked = confirmations.some((c) => c.status === 'BLOCKED');
  const status: CheckStatus = entryReady ? 'PASS' : hasBlocked ? 'BLOCKED' : 'FAIL';

  return {
    state,
    earlySetupState,
    candidateDirection: direction,
    entryReady,
    status,
    referenceEntry,
    entryZoneLow,
    entryZoneHigh,
    currentMarketPrice,
    entryDeviationPct,
    maxEntryDeviationPct: cfg.risk.maxEntryDeviationPct,
    confirmations,
    breakoutConfirmed,
    retestConfirmed,
    bosConfirmed,
    chochConfirmed,
    volumeConfirmed,
    momentumConfirmed,
    htfBiasAligned,
    entryZoneValid: entryZoneValid && liqZoneOk && mtfLiqOk,
    entryDeviationValid,
    lateEntry,
    reasons,
    evaluatedAt,
  };
}


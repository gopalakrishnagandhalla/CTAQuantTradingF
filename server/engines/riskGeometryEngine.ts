import type {
  AutoSignalRiskConfig,
  CandidateDirection,
  CheckStatus,
  LiquidityIntelligenceResult,
  MarketStructureResult,
  MultiTargetLevel,
  MultiTargetRiskChecks,
  MultiTargetRiskPlan,
  OhlcvCandle,
  PortfolioExposureSummary,
  PositionSizingPlan,
  PublishedResearchSignal,
  RiskTargetBasis,
  TechnicalAnalysisResult,
} from '../../src/types/market.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../storage/signalConfigStore.ts';
import { computeAtrSeries } from './indicators.ts';
import {
  MAX_RISK_REWARD_REFERENCE,
  MIN_RISK_REWARD_REFERENCE,
  validateRiskGeometryAndReward,
} from './riskSetup.ts';

/**
 * Documented repository-wide taker fee assumption (5 bps per side) reused from
 * executionSimulator.ts, researchStore.ts, and api.ts. Not an exchange-API fee query.
 */
export const DEFAULT_TAKER_FEE_BPS_PER_SIDE = 5;

/**
 * Converts order-book slippage-vs-mid (as returned by evaluateLiquidityAndSlippage)
 * into per-side market impact beyond the top-of-book quote so spread is never double-counted.
 *
 * liquidity.spreadBps = (bestAsk - bestBid) / mid * 10_000 (full round-trip spread)
 * liquidity.estimatedSlippageBps = |vwap - mid| / mid * 10_000 (includes half-spread on entry)
 * => per-side depth impact beyond best bid/ask = max(0, estimatedSlippageBps - spreadBps / 2)
 */
export function derivePerSideSlippageFromMidQuote(
  spreadBps: number | null | undefined,
  slippageVsMidBps: number | null | undefined
): number | null {
  if (
    spreadBps === null ||
    spreadBps === undefined ||
    !Number.isFinite(spreadBps) ||
    spreadBps < 0 ||
    slippageVsMidBps === null ||
    slippageVsMidBps === undefined ||
    !Number.isFinite(slippageVsMidBps) ||
    slippageVsMidBps < 0
  ) {
    return null;
  }
  return Math.max(0, slippageVsMidBps - spreadBps / 2);
}

export interface MultiTargetRiskPlanInput {
  direction: CandidateDirection;
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  liquidityIntelligence?: LiquidityIntelligenceResult | null;
  closedCandles?: OhlcvCandle[];
  /** Live mid-price / venue quote to check maxEntryDeviationPct; defaults to latest closed candle */
  currentMarketPrice?: number | null;
  riskConfig?: Partial<AutoSignalRiskConfig>;
  activeSignals?: PublishedResearchSignal[];
  candidateAssetId?: string;
  /** Per-side fee in bps (round-trip = feeBpsPerSide * 2). Missing/null fails closed. */
  feeBpsPerSide?: number | null;
  /** Full bid-ask spread in bps (= round-trip spread cost). Missing/null fails closed. */
  spreadBps?: number | null;
  /** Per-side slippage beyond top-of-book in bps (round-trip = slippageBps * 2). Missing/null fails closed. */
  slippageBps?: number | null;
  maxLeverage?: number;
  availableMarginUsdt?: number;
  maxGrossNotionalPct?: number;
  maintenanceMarginRate?: number;
  minLiquidationBufferPct?: number;
  contract?: {
    contractMultiplier?: number | null;
    quantityStep?: number | null;
    minOrderQty?: number | null;
    maxOrderQty?: number | null;
    minNotional?: number | null;
  } | null;
  autoResizeToCaps?: boolean;
  nowMs?: number;
}

export interface MultiTargetValidationResult {
  valid: boolean;
  overallStatus: CheckStatus;
  checks: MultiTargetRiskChecks;
  recomputedPrimaryRr: number | null;
  recomputedStopDistancePct: number | null;
  recomputedEntryDeviationPct: number | null;
  reasons: string[];
}

interface StructuralPriceCandidate {
  price: number;
  basis: RiskTargetBasis;
  label: string;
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

function resolveRiskConfig(overrides?: Partial<AutoSignalRiskConfig>): Required<AutoSignalRiskConfig> {
  const def = DEFAULT_AUTO_SIGNAL_CONFIG.risk;
  return {
    minRiskReward: overrides?.minRiskReward ?? def.minRiskReward,
    maxEntryDeviationPct: overrides?.maxEntryDeviationPct ?? def.maxEntryDeviationPct,
    maxStopDistancePct: overrides?.maxStopDistancePct ?? def.maxStopDistancePct,
    signalExpiryMinutes: overrides?.signalExpiryMinutes ?? def.signalExpiryMinutes,
    cooldownMinutes: overrides?.cooldownMinutes ?? def.cooldownMinutes,
    accountCapitalUsdt: overrides?.accountCapitalUsdt ?? def.accountCapitalUsdt ?? 10000,
    riskPerTradePct: overrides?.riskPerTradePct ?? def.riskPerTradePct ?? 1.0,
    maxPortfolioExposurePct: overrides?.maxPortfolioExposurePct ?? def.maxPortfolioExposurePct ?? 5.0,
    maxConcurrentSignals: overrides?.maxConcurrentSignals ?? def.maxConcurrentSignals ?? 5,
    requireStructuralTargets: overrides?.requireStructuralTargets ?? def.requireStructuralTargets ?? true,
  };
}

function isValidRiskConfig(cfg: Required<AutoSignalRiskConfig>): string[] {
  const errors: string[] = [];
  if (
    !Number.isFinite(cfg.minRiskReward) ||
    cfg.minRiskReward < MIN_RISK_REWARD_REFERENCE ||
    cfg.minRiskReward > MAX_RISK_REWARD_REFERENCE
  ) {
    errors.push(
      `minRiskReward (${cfg.minRiskReward}) must be between ${MIN_RISK_REWARD_REFERENCE} and ${MAX_RISK_REWARD_REFERENCE}`
    );
  }
  if (!Number.isFinite(cfg.maxEntryDeviationPct) || cfg.maxEntryDeviationPct < 0.05 || cfg.maxEntryDeviationPct > 5) {
    errors.push(`maxEntryDeviationPct (${cfg.maxEntryDeviationPct}) must be between 0.05% and 5%`);
  }
  if (!Number.isFinite(cfg.maxStopDistancePct) || cfg.maxStopDistancePct < 0.2 || cfg.maxStopDistancePct > 20) {
    errors.push(`maxStopDistancePct (${cfg.maxStopDistancePct}) must be between 0.2% and 20%`);
  }
  if (
    !Number.isFinite(cfg.signalExpiryMinutes) ||
    cfg.signalExpiryMinutes < 15 ||
    cfg.signalExpiryMinutes > 10080
  ) {
    errors.push(`signalExpiryMinutes (${cfg.signalExpiryMinutes}) must be between 15 and 10080`);
  }
  if (!Number.isFinite(cfg.accountCapitalUsdt) || cfg.accountCapitalUsdt <= 0) {
    errors.push('accountCapitalUsdt must be positive');
  }
  if (!Number.isFinite(cfg.riskPerTradePct) || cfg.riskPerTradePct <= 0 || cfg.riskPerTradePct > 10) {
    errors.push('riskPerTradePct must be between 0% and 10%');
  }
  if (
    !Number.isFinite(cfg.maxPortfolioExposurePct) ||
    cfg.maxPortfolioExposurePct <= 0 ||
    cfg.maxPortfolioExposurePct > 50
  ) {
    errors.push('maxPortfolioExposurePct must be between 0% and 50%');
  }
  return errors;
}

const CORRELATED_MAJOR_CLUSTER = new Set(['BTC', 'ETH', 'WBTC', 'STETH', 'SOL']);

function roundDownToStep(value: number, step: number | null | undefined): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (!step || !Number.isFinite(step) || step <= 0) return Number(value.toFixed(6));
  const units = Math.floor((value + 1e-12) / step);
  const decimals = Math.min(10, Math.max(0, Math.ceil(-Math.log10(step))));
  return Number((units * step).toFixed(decimals));
}

export function evaluatePortfolioExposure(params: {
  activeSignals?: PublishedResearchSignal[];
  accountCapitalUsdt?: number;
  riskPerTradePct?: number;
  maxPortfolioExposurePct?: number;
  maxConcurrentSignals?: number;
  maxGrossNotionalPct?: number;
  maxClusterRiskPct?: number;
  maxCorrelatedPositions?: number;
  candidateAssetId?: string;
  candidateDirection?: 'LONG' | 'SHORT';
}): PortfolioExposureSummary {
  const def = DEFAULT_AUTO_SIGNAL_CONFIG.risk;
  const accountCapitalUsdt =
    Number.isFinite(params.accountCapitalUsdt) && (params.accountCapitalUsdt ?? 0) > 0
      ? (params.accountCapitalUsdt as number)
      : def.accountCapitalUsdt ?? 10000;
  const riskPerTradePct =
    Number.isFinite(params.riskPerTradePct) && (params.riskPerTradePct ?? 0) > 0
      ? (params.riskPerTradePct as number)
      : def.riskPerTradePct ?? 1.0;
  const maxPortfolioExposurePct =
    Number.isFinite(params.maxPortfolioExposurePct) && (params.maxPortfolioExposurePct ?? 0) > 0
      ? (params.maxPortfolioExposurePct as number)
      : def.maxPortfolioExposurePct ?? 5.0;
  const maxConcurrentSignals =
    Number.isFinite(params.maxConcurrentSignals) && (params.maxConcurrentSignals ?? 0) > 0
      ? Math.floor(params.maxConcurrentSignals as number)
      : def.maxConcurrentSignals ?? 5;
  const maxGrossNotionalPct =
    Number.isFinite(params.maxGrossNotionalPct) && (params.maxGrossNotionalPct ?? 0) > 0
      ? (params.maxGrossNotionalPct as number)
      : 500;
  const maxClusterRiskPct =
    Number.isFinite(params.maxClusterRiskPct) && (params.maxClusterRiskPct ?? 0) > 0
      ? (params.maxClusterRiskPct as number)
      : Math.min(maxPortfolioExposurePct, Math.max(riskPerTradePct * 2, 3.0));
  const maxCorrelatedPositions =
    Number.isFinite(params.maxCorrelatedPositions) && (params.maxCorrelatedPositions ?? 0) > 0
      ? Math.floor(params.maxCorrelatedPositions as number)
      : 2;

  const active = params.activeSignals ?? [];
  const activeCount = active.length;

  const currentRiskExposurePct = active.reduce((acc, sig) => {
    const pct = sig.researchMeta?.riskPerTradePct ?? riskPerTradePct;
    return acc + (Number.isFinite(pct) && pct > 0 ? pct : 0);
  }, 0);

  const currentNotionalExposurePct = active.reduce((acc, sig) => {
    const posUsdt =
      sig.researchMeta?.recommendedPositionUsdt ??
      (sig.stopDistancePct > 0
        ? (accountCapitalUsdt * ((sig.researchMeta?.riskPerTradePct ?? riskPerTradePct) / 100)) /
          (sig.stopDistancePct / 100)
        : 0);
    return acc + (accountCapitalUsdt > 0 && Number.isFinite(posUsdt) ? (posUsdt / accountCapitalUsdt) * 100 : 0);
  }, 0);

  const candidateAsset = (params.candidateAssetId ?? '').toUpperCase().trim();
  const candidateInMajorCluster = candidateAsset.length > 0 && CORRELATED_MAJOR_CLUSTER.has(candidateAsset);
  let clusterRiskExposurePct = 0;
  let btcEthCorrelatedCount = 0;
  for (const sig of active) {
    const sym = sig.canonicalAssetId.toUpperCase().trim();
    if (CORRELATED_MAJOR_CLUSTER.has(sym)) {
      const sameSide = !params.candidateDirection || sig.direction === params.candidateDirection;
      if (sameSide) {
        clusterRiskExposurePct += sig.researchMeta?.riskPerTradePct ?? riskPerTradePct;
        if (sym === 'BTC' || sym === 'ETH' || candidateAsset === 'BTC' || candidateAsset === 'ETH') {
          btcEthCorrelatedCount += 1;
        }
      }
    }
  }

  const remainingRiskBudgetPct = Math.max(0, maxPortfolioExposurePct - currentRiskExposurePct);
  const blockingReasons: string[] = [];

  if (activeCount >= maxConcurrentSignals) {
    blockingReasons.push(
      `Concurrent active signals (${activeCount}) reached maximum portfolio limit (${maxConcurrentSignals})`
    );
  }
  if (currentRiskExposurePct + riskPerTradePct > maxPortfolioExposurePct + 1e-6) {
    blockingReasons.push(
      `Adding ${riskPerTradePct.toFixed(2)}% trade risk would exceed max portfolio risk exposure (${maxPortfolioExposurePct.toFixed(2)}%, active=${currentRiskExposurePct.toFixed(2)}%)`
    );
  }
  if (currentNotionalExposurePct >= maxGrossNotionalPct) {
    blockingReasons.push(
      `Current gross notional exposure (${currentNotionalExposurePct.toFixed(1)}%) reached cap (${maxGrossNotionalPct.toFixed(1)}%)`
    );
  }
  if (candidateInMajorCluster && clusterRiskExposurePct + riskPerTradePct > maxClusterRiskPct + 1e-6) {
    blockingReasons.push(
      `Major BTC/ETH cluster risk (${(clusterRiskExposurePct + riskPerTradePct).toFixed(2)}%) would exceed max cluster cap (${maxClusterRiskPct.toFixed(2)}%)`
    );
  }
  if (
    (candidateAsset === 'BTC' || candidateAsset === 'ETH') &&
    btcEthCorrelatedCount >= maxCorrelatedPositions
  ) {
    blockingReasons.push(
      `Correlated BTC/ETH same-direction positions (${btcEthCorrelatedCount}) reached limit (${maxCorrelatedPositions})`
    );
  }

  let recommendedResizeFactor = 1;
  if (activeCount < maxConcurrentSignals && riskPerTradePct > 0) {
    if (remainingRiskBudgetPct < riskPerTradePct) {
      recommendedResizeFactor = Math.min(recommendedResizeFactor, remainingRiskBudgetPct / riskPerTradePct);
    }
    if (candidateInMajorCluster) {
      const clusterRem = Math.max(0, maxClusterRiskPct - clusterRiskExposurePct);
      if (clusterRem < riskPerTradePct) {
        recommendedResizeFactor = Math.min(recommendedResizeFactor, clusterRem / riskPerTradePct);
      }
    }
  } else {
    recommendedResizeFactor = 0;
  }

  return {
    accountCapitalUsdt,
    activeSignalsCount: activeCount,
    maxConcurrentSignals,
    currentRiskExposurePct: Number(currentRiskExposurePct.toFixed(3)),
    maxPortfolioExposurePct,
    currentNotionalExposurePct: Number(currentNotionalExposurePct.toFixed(2)),
    remainingRiskBudgetPct: Number(remainingRiskBudgetPct.toFixed(3)),
    canOpenNewSignal: blockingReasons.length === 0,
    blockingReasons,
    maxGrossNotionalPct,
    clusterRiskExposurePct: Number(clusterRiskExposurePct.toFixed(3)),
    maxClusterRiskPct,
    btcEthCorrelatedCount,
    maxCorrelatedPositions,
    recommendedResizeFactor: Number(Math.max(0, Math.min(1, recommendedResizeFactor)).toFixed(4)),
  };
}

export function computePositionSizing(params: {
  entryPrice: number;
  stopLossPrice: number;
  direction?: 'LONG' | 'SHORT';
  accountCapitalUsdt?: number;
  riskPerTradePct?: number;
  maxPortfolioExposurePct?: number;
  maxConcurrentSignals?: number;
  maxGrossNotionalPct?: number;
  maxLeverage?: number;
  availableMarginUsdt?: number;
  feeBpsPerSide?: number | null;
  spreadBps?: number | null;
  slippageBps?: number | null;
  /** Optional expected funding reserve in bps (separate from realized funding; defaults to 0 so actual funding is never double-counted) */
  fundingReserveBps?: number | null;
  estimatedHoldingHours?: number | null;
  maintenanceMarginRate?: number;
  minLiquidationBufferPct?: number;
  contract?: {
    contractMultiplier?: number | null;
    quantityStep?: number | null;
    minOrderQty?: number | null;
    maxOrderQty?: number | null;
    minNotional?: number | null;
  } | null;
  /** When true, missing or unverified contract metadata fails closed instead of assuming multiplier=1 */
  requireVerifiedContractMetadata?: boolean;
  autoResizeToCaps?: boolean;
  candidateAssetId?: string;
  activeSignals?: PublishedResearchSignal[];
}): PositionSizingPlan {
  const def = DEFAULT_AUTO_SIGNAL_CONFIG.risk;
  const accountCapitalUsdt = params.accountCapitalUsdt ?? def.accountCapitalUsdt ?? 10000;
  const riskPerTradePct = params.riskPerTradePct ?? def.riskPerTradePct ?? 1.0;
  const maxPortfolioExposurePct = params.maxPortfolioExposurePct ?? def.maxPortfolioExposurePct ?? 5.0;
  const maxConcurrentSignals = params.maxConcurrentSignals ?? def.maxConcurrentSignals ?? 5;
  const rawMaxLeverage = params.maxLeverage;
  const maxLeverage = rawMaxLeverage === undefined ? 5 : rawMaxLeverage;
  const rawAvailableMargin = params.availableMarginUsdt;
  const availableMarginUsdt = rawAvailableMargin === undefined ? accountCapitalUsdt : rawAvailableMargin;

  const isValidCostBps = (v: number | null | undefined): v is number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0;

  const feeValid = isValidCostBps(params.feeBpsPerSide);
  const spreadValid = isValidCostBps(params.spreadBps);
  const slippageValid = isValidCostBps(params.slippageBps);
  const costInputsComplete = feeValid && spreadValid && slippageValid;

  const feeBpsPerSide: number | null = feeValid ? (params.feeBpsPerSide as number) : null;
  const spreadBps: number | null = spreadValid ? (params.spreadBps as number) : null;
  const slippageBps: number | null = slippageValid ? (params.slippageBps as number) : null;
  const fundingReserveBps =
    typeof params.fundingReserveBps === 'number' &&
    Number.isFinite(params.fundingReserveBps) &&
    params.fundingReserveBps >= 0
      ? params.fundingReserveBps
      : 0;
  const estimatedHoldingHours =
    typeof params.estimatedHoldingHours === 'number' &&
    Number.isFinite(params.estimatedHoldingHours) &&
    params.estimatedHoldingHours >= 0
      ? params.estimatedHoldingHours
      : undefined;
  const roundTripCostBps: number | null =
    feeBpsPerSide !== null && spreadBps !== null && slippageBps !== null
      ? feeBpsPerSide * 2 + spreadBps + slippageBps * 2 + fundingReserveBps
      : null;

  const maintenanceMarginRate = Math.max(
    0.004,
    Math.min(0.1, Number.isFinite(params.maintenanceMarginRate) ? (params.maintenanceMarginRate as number) : 0.005)
  );
  const minLiquidationBufferPct = Math.max(
    0.2,
    Number.isFinite(params.minLiquidationBufferPct) ? (params.minLiquidationBufferPct as number) : 1.0
  );
  const hasExplicitContract = params.contract !== undefined && params.contract !== null;
  const rawMultiplier = params.contract?.contractMultiplier;
  const multiplierExplicitlyInvalid =
    hasExplicitContract &&
    'contractMultiplier' in (params.contract as object) &&
    (rawMultiplier === null || rawMultiplier === undefined || !Number.isFinite(rawMultiplier) || rawMultiplier <= 0);
  const multiplierRequiredAndMissing = Boolean(params.requireVerifiedContractMetadata) && (!hasExplicitContract || rawMultiplier === null || rawMultiplier === undefined || !Number.isFinite(rawMultiplier) || rawMultiplier <= 0);
  const contractMultiplier =
    rawMultiplier !== null && rawMultiplier !== undefined && Number.isFinite(rawMultiplier) && rawMultiplier > 0
      ? rawMultiplier
      : 1;
  const qtyStep = params.contract?.quantityStep ?? null;

  const inputBlockingReasons: string[] = [];
  if (!Number.isFinite(params.entryPrice) || params.entryPrice <= 0) {
    inputBlockingReasons.push('entryPrice must be a finite positive number');
  }
  if (!Number.isFinite(params.stopLossPrice) || params.stopLossPrice <= 0) {
    inputBlockingReasons.push('stopLossPrice must be a finite positive number');
  }
  if (
    Number.isFinite(params.entryPrice) &&
    Number.isFinite(params.stopLossPrice) &&
    Math.abs(params.entryPrice - params.stopLossPrice) <= 0
  ) {
    inputBlockingReasons.push('stopLossPrice must differ from entryPrice');
  }
  if (
    Number.isFinite(params.entryPrice) &&
    Number.isFinite(params.stopLossPrice) &&
    params.entryPrice > 0 &&
    params.stopLossPrice > 0
  ) {
    if (params.direction === 'LONG' && params.stopLossPrice >= params.entryPrice) {
      inputBlockingReasons.push('LONG stopLossPrice must be strictly below entryPrice');
    } else if (params.direction === 'SHORT' && params.stopLossPrice <= params.entryPrice) {
      inputBlockingReasons.push('SHORT stopLossPrice must be strictly above entryPrice');
    }
  }
  if (!Number.isFinite(accountCapitalUsdt) || accountCapitalUsdt <= 0) {
    inputBlockingReasons.push('accountCapitalUsdt must be a finite positive number');
  }
  if (!Number.isFinite(riskPerTradePct) || riskPerTradePct <= 0 || riskPerTradePct > 10) {
    inputBlockingReasons.push('riskPerTradePct must be between 0% and 10%');
  }
  if (!Number.isFinite(maxLeverage) || maxLeverage <= 0) {
    inputBlockingReasons.push('maxLeverage must be a finite positive number');
  }
  if (!Number.isFinite(availableMarginUsdt) || availableMarginUsdt < 0) {
    inputBlockingReasons.push('availableMarginUsdt must be a finite non-negative number');
  }
  if (!feeValid) {
    inputBlockingReasons.push(
      'Missing or invalid execution cost input: feeBpsPerSide must be a finite non-negative number'
    );
  }
  if (!spreadValid) {
    inputBlockingReasons.push(
      'Missing or invalid execution cost input: spreadBps (round-trip) must be a finite non-negative number'
    );
  }
  if (!slippageValid) {
    inputBlockingReasons.push(
      'Missing or invalid execution cost input: slippageBps (per-side beyond top-of-book) must be a finite non-negative number'
    );
  }
  if (multiplierExplicitlyInvalid || multiplierRequiredAndMissing) {
    inputBlockingReasons.push(
      `Missing or invalid contract metadata: contractMultiplier must be a finite positive number (got ${String(rawMultiplier)})`
    );
  }

  const exposure = evaluatePortfolioExposure({
    activeSignals: params.activeSignals,
    accountCapitalUsdt: Number.isFinite(accountCapitalUsdt) && accountCapitalUsdt > 0 ? accountCapitalUsdt : 10000,
    riskPerTradePct: Number.isFinite(riskPerTradePct) && riskPerTradePct > 0 ? riskPerTradePct : 1,
    maxPortfolioExposurePct,
    maxConcurrentSignals,
    maxGrossNotionalPct: params.maxGrossNotionalPct,
    candidateAssetId: params.candidateAssetId,
    candidateDirection: params.direction,
  });

  if (inputBlockingReasons.length > 0 || roundTripCostBps === null) {
    return {
      accountCapitalUsdt: Number.isFinite(accountCapitalUsdt) ? Number(accountCapitalUsdt.toFixed(2)) : 0,
      riskPerTradePct: Number.isFinite(riskPerTradePct) ? Number(riskPerTradePct.toFixed(3)) : 0,
      riskAmountUsdt: 0,
      recommendedPositionUsdt: 0,
      recommendedBaseQty: 0,
      effectiveLeverage: 0,
      portfolioExposureAfterPct: exposure.currentRiskExposurePct,
      maxPortfolioExposurePct,
      withinExposureCap: false,
      activeSignalsCount: exposure.activeSignalsCount,
      maxConcurrentSignals,
      availableMarginUsdt: Number.isFinite(availableMarginUsdt) ? Number(availableMarginUsdt.toFixed(2)) : 0,
      requiredMarginUsdt: 0,
      maxLeverage: Number.isFinite(maxLeverage) ? maxLeverage : 0,
      estimatedExecutionCostUsdt: 0,
      estimatedPriceLossUsdt: 0,
      totalEstimatedStopRiskUsdt: 0,
      sizingStatus: 'BLOCKED',
      costInputsComplete,
      feeBpsPerSide,
      spreadBps,
      slippageBps,
      roundTripCostBps,
      estimatedLiquidationPrice: null,
      liquidationBufferPct: null,
      liquidationBufferOk: false,
      contractMultiplier,
      roundedQtyStep: qtyStep,
      resizedByCap: false,
      resizeFactor: 0,
      blockingReasons: inputBlockingReasons,
      contractQty: 0,
      baseUnitQty: 0,
      quoteNotionalUsdt: 0,
      quantityUnitLabel: contractMultiplier !== 1 ? 'CONTRACTS' : 'BASE_UNITS',
      fundingReserveBps,
      fundingReserveUsdt: 0,
      estimatedHoldingHours,
    };
  }

  const blockingReasons: string[] = [];
  const priceRiskFraction = Math.abs(params.entryPrice - params.stopLossPrice) / params.entryPrice;
  const roundTripCostFraction = roundTripCostBps / 10_000;
  const effectiveRiskFraction = priceRiskFraction + roundTripCostFraction;

  const targetRiskAmountUsdt = accountCapitalUsdt * (riskPerTradePct / 100);
  let rawPositionUsdt = effectiveRiskFraction > 0 ? targetRiskAmountUsdt / effectiveRiskFraction : 0;

  let resizedByCap = false;
  const initialPositionUsdt = rawPositionUsdt;

  // Enforce concurrent signal cap up front so it cannot be bypassed by sizing math
  if (exposure.activeSignalsCount >= maxConcurrentSignals) {
    blockingReasons.push(
      `Concurrent active signals (${exposure.activeSignalsCount}) reached maximum portfolio limit (${maxConcurrentSignals})`
    );
  }

  // Cap by maxLeverage and availableMarginUsdt
  const maxNotionalByLeverage = accountCapitalUsdt * maxLeverage;
  const maxNotionalByMargin = availableMarginUsdt * maxLeverage;
  const hardNotionalCap = Math.min(maxNotionalByLeverage, maxNotionalByMargin);

  if (rawPositionUsdt > hardNotionalCap + 1e-6) {
    if (params.autoResizeToCaps) {
      rawPositionUsdt = hardNotionalCap;
      resizedByCap = true;
    } else {
      blockingReasons.push(
        `Position notional ($${rawPositionUsdt.toFixed(2)}) exceeds leverage/margin cap ($${hardNotionalCap.toFixed(2)} at ${maxLeverage}x max leverage)`
      );
    }
  }

  // Optional resize for portfolio/cluster risk cap when autoResizeToCaps=true
  if (
    params.autoResizeToCaps &&
    exposure.activeSignalsCount < maxConcurrentSignals &&
    exposure.recommendedResizeFactor !== undefined &&
    exposure.recommendedResizeFactor < 1
  ) {
    rawPositionUsdt *= exposure.recommendedResizeFactor;
    resizedByCap = true;
  }

  // Convert to base quantity accounting for contract multiplier & floor step rounding so risk never exceeds budget
  let recommendedBaseQty = rawPositionUsdt / (params.entryPrice * contractMultiplier);
  if (qtyStep && qtyStep > 0) {
    recommendedBaseQty = roundDownToStep(recommendedBaseQty, qtyStep);
  } else {
    recommendedBaseQty = roundDownToStep(recommendedBaseQty, 1e-6);
  }

  if (params.contract?.maxOrderQty && recommendedBaseQty > params.contract.maxOrderQty) {
    if (params.autoResizeToCaps) {
      recommendedBaseQty = roundDownToStep(params.contract.maxOrderQty, qtyStep);
      resizedByCap = true;
    } else {
      blockingReasons.push(
        `Quantity (${recommendedBaseQty}) exceeds exchange maxOrderQty (${params.contract.maxOrderQty})`
      );
    }
  }

  const recommendedPositionUsdt = recommendedBaseQty * params.entryPrice * contractMultiplier;
  if (recommendedBaseQty <= 0 || recommendedPositionUsdt <= 0) {
    blockingReasons.push('Sized position quantity rounded to zero or portfolio budget is exhausted');
  }
  if (params.contract?.minOrderQty && recommendedBaseQty < params.contract.minOrderQty) {
    blockingReasons.push(
      `Rounded quantity (${recommendedBaseQty}) is below exchange minOrderQty (${params.contract.minOrderQty})`
    );
  }
  if (params.contract?.minNotional && recommendedPositionUsdt < params.contract.minNotional) {
    blockingReasons.push(
      `Position notional ($${recommendedPositionUsdt.toFixed(2)}) is below exchange minNotional ($${params.contract.minNotional})`
    );
  }

  const effectiveLeverage = accountCapitalUsdt > 0 ? recommendedPositionUsdt / accountCapitalUsdt : 0;
  const requiredMarginUsdt = maxLeverage > 0 ? recommendedPositionUsdt / maxLeverage : recommendedPositionUsdt;
  if (requiredMarginUsdt > availableMarginUsdt + 1e-6) {
    blockingReasons.push(
      `Required margin ($${requiredMarginUsdt.toFixed(2)}) exceeds available margin ($${availableMarginUsdt.toFixed(2)})`
    );
  }

  // Liquidation buffer check (isolated margin approximation)
  const inferredDirection: 'LONG' | 'SHORT' =
    params.direction ?? (params.stopLossPrice < params.entryPrice ? 'LONG' : 'SHORT');
  const invLev = effectiveLeverage > 0 ? 1 / effectiveLeverage : 1;
  const liqDistanceFraction = Math.max(0, invLev - maintenanceMarginRate);
  const estimatedLiquidationPrice =
    effectiveLeverage > 0
      ? inferredDirection === 'LONG'
        ? params.entryPrice * (1 - liqDistanceFraction)
        : params.entryPrice * (1 + liqDistanceFraction)
      : null;

  let liquidationBufferPct: number | null = null;
  let liquidationBufferOk = true;
  if (estimatedLiquidationPrice !== null && effectiveLeverage > 1) {
    const bufferFromStop =
      inferredDirection === 'LONG'
        ? ((params.stopLossPrice - estimatedLiquidationPrice) / params.entryPrice) * 100
        : ((estimatedLiquidationPrice - params.stopLossPrice) / params.entryPrice) * 100;
    liquidationBufferPct = Number(bufferFromStop.toFixed(3));
    liquidationBufferOk = bufferFromStop >= minLiquidationBufferPct;
    if (!liquidationBufferOk) {
      blockingReasons.push(
        `Liquidation buffer (${bufferFromStop.toFixed(2)}%) is below minimum safe buffer (${minLiquidationBufferPct.toFixed(2)}%) relative to stop-loss`
      );
    }
  }

  const estimatedPriceLossUsdt = recommendedPositionUsdt * priceRiskFraction;
  const estimatedExecutionCostUsdt = recommendedPositionUsdt * roundTripCostFraction;
  const totalEstimatedStopRiskUsdt = estimatedPriceLossUsdt + estimatedExecutionCostUsdt;

  if (totalEstimatedStopRiskUsdt > targetRiskAmountUsdt + 1e-6) {
    blockingReasons.push(
      `Estimated total stop-loss loss ($${totalEstimatedStopRiskUsdt.toFixed(2)}) exceeds risk budget ($${targetRiskAmountUsdt.toFixed(2)})`
    );
  }

  const effectiveRiskPct =
    accountCapitalUsdt > 0 ? (totalEstimatedStopRiskUsdt / accountCapitalUsdt) * 100 : 0;
  const portfolioExposureAfterPct = Number(
    (exposure.currentRiskExposurePct + effectiveRiskPct).toFixed(3)
  );
  if (portfolioExposureAfterPct > maxPortfolioExposurePct + 1e-6) {
    blockingReasons.push(
      `Portfolio risk exposure after trade (${portfolioExposureAfterPct.toFixed(3)}%) exceeds max (${maxPortfolioExposurePct.toFixed(2)}%)`
    );
  }

  const withinExposureCap =
    exposure.activeSignalsCount < maxConcurrentSignals &&
    portfolioExposureAfterPct <= maxPortfolioExposurePct + 1e-6 &&
    effectiveLeverage <= maxLeverage + 1e-6 &&
    totalEstimatedStopRiskUsdt <= targetRiskAmountUsdt + 1e-6 &&
    recommendedBaseQty > 0 &&
    blockingReasons.length === 0;

  return {
    accountCapitalUsdt: Number(accountCapitalUsdt.toFixed(2)),
    riskPerTradePct: Number(riskPerTradePct.toFixed(3)),
    riskAmountUsdt: Number(totalEstimatedStopRiskUsdt.toFixed(2)),
    recommendedPositionUsdt: Number(recommendedPositionUsdt.toFixed(2)),
    recommendedBaseQty,
    effectiveLeverage: Number(effectiveLeverage.toFixed(3)),
    portfolioExposureAfterPct,
    maxPortfolioExposurePct,
    withinExposureCap,
    activeSignalsCount: exposure.activeSignalsCount,
    maxConcurrentSignals,
    availableMarginUsdt: Number(availableMarginUsdt.toFixed(2)),
    requiredMarginUsdt: Number(requiredMarginUsdt.toFixed(2)),
    maxLeverage,
    estimatedExecutionCostUsdt: Number(estimatedExecutionCostUsdt.toFixed(2)),
    estimatedPriceLossUsdt: Number(estimatedPriceLossUsdt.toFixed(2)),
    totalEstimatedStopRiskUsdt: Number(totalEstimatedStopRiskUsdt.toFixed(2)),
    sizingStatus: withinExposureCap ? 'PASS' : 'FAIL',
    costInputsComplete: true,
    feeBpsPerSide,
    spreadBps,
    slippageBps,
    roundTripCostBps: Number(roundTripCostBps.toFixed(4)),
    estimatedLiquidationPrice:
      estimatedLiquidationPrice !== null ? Number(estimatedLiquidationPrice.toFixed(6)) : null,
    liquidationBufferPct,
    liquidationBufferOk,
    contractMultiplier,
    roundedQtyStep: qtyStep,
    resizedByCap,
    resizeFactor:
      initialPositionUsdt > 0 ? Number(Math.min(1, recommendedPositionUsdt / initialPositionUsdt).toFixed(4)) : 1,
    blockingReasons,
    contractQty: recommendedBaseQty,
    baseUnitQty: Number((recommendedBaseQty * contractMultiplier).toFixed(8)),
    quoteNotionalUsdt: Number(recommendedPositionUsdt.toFixed(2)),
    quantityUnitLabel: contractMultiplier !== 1 ? 'CONTRACTS' : 'BASE_UNITS',
    fundingReserveBps,
    fundingReserveUsdt: Number(((recommendedPositionUsdt * fundingReserveBps) / 10_000).toFixed(2)),
    estimatedHoldingHours,
  };
}

/**
 * Measures genuine recent swing-to-swing impulse amplitudes on the chart.
 * Used exclusively to derive historical Fibonacci impulse extensions — NEVER uses risk * targetRR.
 */
function measureHistoricalImpulseAmplitude(
  direction: 'LONG' | 'SHORT',
  structure: MarketStructureResult
): { amplitude: number; label: string } | null {
  const ordered = [...structure.swingPoints].sort((a, b) => a.index - b.index);
  const legs: number[] = [];

  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1];
    const curr = ordered[i];
    if (direction === 'LONG' && prev.type === 'LOW' && curr.type === 'HIGH' && curr.price > prev.price) {
      legs.push(curr.price - prev.price);
    } else if (direction === 'SHORT' && prev.type === 'HIGH' && curr.type === 'LOW' && prev.price > curr.price) {
      legs.push(prev.price - curr.price);
    }
  }

  if (legs.length === 0 && structure.recentSwingHigh && structure.recentSwingLow) {
    const span = Math.abs(structure.recentSwingHigh.price - structure.recentSwingLow.price);
    if (span > 0) legs.push(span);
  }

  if (legs.length === 0) return null;
  const recentLegs = legs.slice(-4).sort((a, b) => a - b);
  const medianLeg = recentLegs[Math.floor(recentLegs.length / 2)];
  if (!Number.isFinite(medianLeg) || medianLeg <= 0) return null;

  return {
    amplitude: medianLeg,
    label: `Measured ${direction === 'LONG' ? 'bullish' : 'bearish'} swing leg (${roundPrice(medianLeg)})`,
  };
}

function collectStructuralTargetCandidates(
  direction: 'LONG' | 'SHORT',
  entry: number,
  structure: MarketStructureResult,
  liquidityIntelligence?: LiquidityIntelligenceResult | null
): StructuralPriceCandidate[] {
  const out: StructuralPriceCandidate[] = [];

  for (const sp of structure.swingPoints) {
    if (direction === 'LONG' && sp.type === 'HIGH' && sp.price > entry) {
      out.push({
        price: sp.price,
        basis: 'STRUCTURAL_CONFLUENCE',
        label: `Confirmed swing high (${sp.label}) @ ${roundPrice(sp.price)}`,
      });
    } else if (direction === 'SHORT' && sp.type === 'LOW' && sp.price < entry && sp.price > 0) {
      out.push({
        price: sp.price,
        basis: 'STRUCTURAL_CONFLUENCE',
        label: `Confirmed swing low (${sp.label}) @ ${roundPrice(sp.price)}`,
      });
    }
  }

  for (const obs of structure.liquidityObservations) {
    if (direction === 'LONG' && (obs.type === 'EQUAL_HIGHS' || obs.type === 'RESISTANCE_ZONE')) {
      if (obs.priceHigh > entry) {
        out.push({
          price: obs.priceHigh,
          basis: 'STRUCTURAL_LIQUIDITY_POOL',
          label: `${obs.type} @ ${roundPrice(obs.priceHigh)}`,
        });
      }
    } else if (direction === 'SHORT' && (obs.type === 'EQUAL_LOWS' || obs.type === 'SUPPORT_ZONE')) {
      if (obs.priceLow < entry && obs.priceLow > 0) {
        out.push({
          price: obs.priceLow,
          basis: 'STRUCTURAL_LIQUIDITY_POOL',
          label: `${obs.type} @ ${roundPrice(obs.priceLow)}`,
        });
      }
    }
  }

  if (liquidityIntelligence) {
    const pools =
      direction === 'LONG'
        ? liquidityIntelligence.buySideLiquidity
        : liquidityIntelligence.sellSideLiquidity;
    for (const pool of pools) {
      if (!pool.swept && ((direction === 'LONG' && pool.referencePrice > entry) || (direction === 'SHORT' && pool.referencePrice < entry && pool.referencePrice > 0))) {
        out.push({
          price: pool.referencePrice,
          basis: 'STRUCTURAL_LIQUIDITY_POOL',
          label: `${pool.kind} (${pool.side}) @ ${roundPrice(pool.referencePrice)}`,
        });
      }
    }
  }

  for (const fvg of structure.fairValueGaps) {
    if (fvg.status === 'INVALIDATED' || fvg.status === 'MITIGATED') continue;
    if (direction === 'LONG' && fvg.direction === 'BEARISH' && fvg.low > entry) {
      out.push({
        price: fvg.low,
        basis: 'STRUCTURAL_FVG',
        label: `Unmitigated Bearish FVG @ ${roundPrice(fvg.low)}`,
      });
    } else if (direction === 'SHORT' && fvg.direction === 'BULLISH' && fvg.high < entry && fvg.high > 0) {
      out.push({
        price: fvg.high,
        basis: 'STRUCTURAL_FVG',
        label: `Unmitigated Bullish FVG @ ${roundPrice(fvg.high)}`,
      });
    }
  }

  // Also include genuine measured impulse swing Fibonacci extensions (derived ONLY from historical impulse waves)
  const impulse = measureHistoricalImpulseAmplitude(direction, structure);
  if (impulse) {
    const sign = direction === 'LONG' ? 1 : -1;
    const fibMults = [0.382, 0.5, 0.618, 0.786, 1.0, 1.272, 1.618, 2.0, 2.618, 3.618];
    for (const mult of fibMults) {
      const targetPrice = entry + sign * impulse.amplitude * mult;
      if (targetPrice > 0) {
        out.push({
          price: targetPrice,
          basis: 'MEASURED_SWING_EXTENSION',
          label: `${mult}x ${impulse.label}`,
        });
      }
    }
  }

  return out;
}

/**
 * Selects a genuine structural target inside [minAllowedRr, maxAllowedRr].
 * Strictly refuses artificial target stretching: if no genuine structural candidate or measured
 * historical swing extension satisfies the bound, returns null so the caller rejects the trade.
 */
function selectGenuineStructuralTarget(params: {
  direction: 'LONG' | 'SHORT';
  entry: number;
  risk: number;
  minAllowedRr: number;
  maxAllowedRr: number;
  preferredMidRr: number;
  candidates: StructuralPriceCandidate[];
}): { price: number; rrMultiple: number; basis: RiskTargetBasis; structuralRef: string } | null {
  const { direction, entry, risk, minAllowedRr, maxAllowedRr, preferredMidRr, candidates } = params;

  const matching: Array<StructuralPriceCandidate & { rr: number; priority: number }> = [];

  for (const cand of candidates) {
    if (cand.price <= 0) continue;
    const rr = direction === 'LONG' ? (cand.price - entry) / risk : (entry - cand.price) / risk;
    if (rr < minAllowedRr - 1e-4 || rr > maxAllowedRr + 1e-4) continue;

    // Prioritize direct chart swings/liquidity/FVGs over measured impulse extensions
    const priority =
      cand.basis === 'STRUCTURAL_CONFLUENCE'
        ? 0
        : cand.basis === 'STRUCTURAL_LIQUIDITY_POOL'
          ? 1
          : cand.basis === 'STRUCTURAL_FVG'
            ? 2
            : cand.basis === 'STRUCTURAL_SWING'
              ? 3
              : 4;
    matching.push({ ...cand, rr, priority });
  }

  if (matching.length === 0) return null;

  matching.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return Math.abs(a.rr - preferredMidRr) - Math.abs(b.rr - preferredMidRr);
  });

  const best = matching[0];
  const exactPrice = roundPrice(best.price);
  const exactRr =
    direction === 'LONG' ? (exactPrice - entry) / risk : (entry - exactPrice) / risk;

  return {
    price: exactPrice,
    rrMultiple: Number(exactRr.toFixed(3)),
    basis: best.basis,
    structuralRef: best.label,
  };
}

/**
 * Pure deterministic independent validator for a Phase 5 MultiTargetRiskPlan.
 * Recomputes ordering, entry zone bounds, live entry deviation, stop distance %,
 * monotonic T1/T2/T3 target ladder, genuine structural target provenance, and primary R:R.
 */
export function validateMultiTargetRiskGeometry(
  plan: {
    direction: CandidateDirection;
    referenceEntry: number | null;
    currentMarketPrice: number | null;
    entryZoneLow: number | null;
    entryZoneHigh: number | null;
    invalidationPrice: number | null;
    stopLossReference: number | null;
    targets: MultiTargetLevel[];
  },
  thresholds: {
    minRiskReward: number;
    maxEntryDeviationPct: number;
    maxStopDistancePct: number;
    requireStructuralTargets?: boolean;
  }
): MultiTargetValidationResult {
  const reasons: string[] = [];

  if (plan.direction === 'NONE') {
    return {
      valid: false,
      overallStatus: 'UNAVAILABLE',
      checks: {
        entryZone: 'UNAVAILABLE',
        entryDeviation: 'UNAVAILABLE',
        stopGeometry: 'UNAVAILABLE',
        stopDistance: 'UNAVAILABLE',
        targetLadder: 'UNAVAILABLE',
        riskReward: 'UNAVAILABLE',
      },
      recomputedPrimaryRr: null,
      recomputedStopDistancePct: null,
      recomputedEntryDeviationPct: null,
      reasons: ['No directional candidate selected for multi-target risk geometry validation'],
    };
  }

  const {
    direction,
    referenceEntry: entry,
    currentMarketPrice,
    entryZoneLow,
    entryZoneHigh,
    invalidationPrice: inv,
    stopLossReference: stop,
    targets,
  } = plan;

  // 1. Entry Zone Check
  let entryZone: CheckStatus = 'PASS';
  if (
    entry === null ||
    entryZoneLow === null ||
    entryZoneHigh === null ||
    !Number.isFinite(entry) ||
    !Number.isFinite(entryZoneLow) ||
    !Number.isFinite(entryZoneHigh) ||
    entry <= 0 ||
    entryZoneLow <= 0 ||
    entryZoneHigh <= 0
  ) {
    entryZone = 'FAIL';
    reasons.push('Missing or non-positive reference entry or entry zone bounds');
  } else if (!(entryZoneLow <= entry && entry <= entryZoneHigh)) {
    entryZone = 'FAIL';
    reasons.push(
      `Reference entry (${entry}) falls outside entry zone [${entryZoneLow}, ${entryZoneHigh}]`
    );
  } else if (
    inv !== null &&
    Number.isFinite(inv) &&
    ((direction === 'LONG' && entryZoneLow <= inv) || (direction === 'SHORT' && entryZoneHigh >= inv))
  ) {
    entryZone = 'FAIL';
    reasons.push(
      `Entry zone [${entryZoneLow}, ${entryZoneHigh}] overlaps structural invalidation (${inv})`
    );
  }

  // 2. Entry Deviation Check (live/current quote vs reference entry)
  let entryDeviation: CheckStatus = 'PASS';
  let recomputedEntryDeviationPct: number | null = null;
  if (entry === null || !Number.isFinite(entry) || entry <= 0) {
    entryDeviation = 'UNAVAILABLE';
  } else {
    const comparePrice =
      currentMarketPrice !== null && Number.isFinite(currentMarketPrice) && currentMarketPrice > 0
        ? currentMarketPrice
        : entry;
    recomputedEntryDeviationPct = Number(((Math.abs(comparePrice - entry) / entry) * 100).toFixed(4));
    if (recomputedEntryDeviationPct > thresholds.maxEntryDeviationPct + 1e-6) {
      entryDeviation = 'FAIL';
      reasons.push(
        `Entry deviation ${recomputedEntryDeviationPct.toFixed(3)}% exceeds maximum ${thresholds.maxEntryDeviationPct}% (market=${comparePrice}, ref=${entry})`
      );
    }
  }

  // 3. Stop Geometry & Stop Distance Check
  let stopGeometry: CheckStatus = 'PASS';
  let stopDistance: CheckStatus = 'PASS';
  let recomputedStopDistancePct: number | null = null;

  if (
    entry === null ||
    stop === null ||
    !Number.isFinite(entry) ||
    !Number.isFinite(stop) ||
    entry <= 0 ||
    stop <= 0
  ) {
    stopGeometry = 'FAIL';
    stopDistance = 'UNAVAILABLE';
    reasons.push('Missing or non-positive entry/stop-loss price reference');
  } else {
    if (direction === 'LONG') {
      if (!(stop < entry)) {
        stopGeometry = 'FAIL';
        reasons.push(`Invalid LONG stop ordering: Stop (${stop}) must be strictly below Entry (${entry})`);
      }
      if (inv !== null && Number.isFinite(inv) && !(stop <= inv && inv < entry)) {
        stopGeometry = 'FAIL';
        reasons.push(
          `Invalid LONG invalidation ordering: expected Stop (${stop}) <= Invalidation (${inv}) < Entry (${entry})`
        );
      }
    } else {
      if (!(stop > entry)) {
        stopGeometry = 'FAIL';
        reasons.push(`Invalid SHORT stop ordering: Stop (${stop}) must be strictly above Entry (${entry})`);
      }
      if (inv !== null && Number.isFinite(inv) && !(entry < inv && inv <= stop)) {
        stopGeometry = 'FAIL';
        reasons.push(
          `Invalid SHORT invalidation ordering: expected Entry (${entry}) < Invalidation (${inv}) <= Stop (${stop})`
        );
      }
    }

    if (stopGeometry === 'PASS') {
      const risk = Math.abs(entry - stop);
      recomputedStopDistancePct = Number(((risk / entry) * 100).toFixed(4));
      if (recomputedStopDistancePct > thresholds.maxStopDistancePct + 1e-6) {
        stopDistance = 'FAIL';
        reasons.push(
          `Stop distance ${recomputedStopDistancePct.toFixed(2)}% exceeds maximum ${thresholds.maxStopDistancePct}%`
        );
      }
    } else {
      stopDistance = 'UNAVAILABLE';
    }
  }

  // 4. Target 1-2-3 Ladder Strict Ordering & Structural Integrity Check
  let targetLadder: CheckStatus = 'PASS';
  let riskReward: CheckStatus = 'PASS';
  let recomputedPrimaryRr: number | null = null;

  const t1 = targets.find((t) => t.level === 'T1');
  const t2 = targets.find((t) => t.level === 'T2');
  const t3 = targets.find((t) => t.level === 'T3');

  if (targets.length !== 3 || !t1 || !t2 || !t3) {
    targetLadder = 'FAIL';
    riskReward = 'UNAVAILABLE';
    reasons.push(`Multi-target ladder requires exactly 3 structural targets (T1, T2, T3); found ${targets.length}`);
  } else if (
    !Number.isFinite(t1.price) ||
    !Number.isFinite(t2.price) ||
    !Number.isFinite(t3.price) ||
    t1.price <= 0 ||
    t2.price <= 0 ||
    t3.price <= 0
  ) {
    targetLadder = 'FAIL';
    riskReward = 'FAIL';
    reasons.push(
      `All target prices must be strictly positive finite numbers (T1=${t1.price}, T2=${t2.price}, T3=${t3.price})`
    );
  } else if (thresholds.requireStructuralTargets && targets.some((t) => t.basis === 'RISK_MULTIPLE_PROJECTION')) {
    targetLadder = 'FAIL';
    reasons.push('Targets rely on artificial R-multiple stretching without genuine structural evidence');
  } else if (entry !== null && stop !== null && stopGeometry === 'PASS') {
    const ordered =
      direction === 'LONG'
        ? entryZoneHigh !== null && entryZoneHigh < t1.price && t1.price < t2.price && t2.price < t3.price
        : entryZoneLow !== null && t3.price < t2.price && t2.price < t1.price && t1.price < entryZoneLow;

    if (!ordered) {
      targetLadder = 'FAIL';
      reasons.push(
        direction === 'LONG'
          ? `Invalid LONG target progression: expected EntryZoneHigh (${entryZoneHigh}) < T1 (${t1.price}) < T2 (${t2.price}) < T3 (${t3.price})`
          : `Invalid SHORT target progression: expected 0 < T3 (${t3.price}) < T2 (${t2.price}) < T1 (${t1.price}) < EntryZoneLow (${entryZoneLow})`
      );
    }

    const baseValidation = validateRiskGeometryAndReward({
      direction,
      referenceEntry: entry,
      stopLossReference: stop,
      targetReference: t3.price,
      invalidationPrice: inv,
      requiredRiskReward: thresholds.minRiskReward,
    });
    recomputedPrimaryRr = baseValidation.riskRewardRatio;

    const risk = Math.abs(entry - stop);
    const rr1 = Math.abs(t1.price - entry) / risk;
    const rr2 = Math.abs(t2.price - entry) / risk;
    const rr3 = Math.abs(t3.price - entry) / risk;

    if (!(rr1 > 0 && rr1 < rr2 && rr2 < rr3)) {
      targetLadder = 'FAIL';
      reasons.push(
        `Non-monotonic target R:R multiples (T1=${rr1.toFixed(2)}R, T2=${rr2.toFixed(2)}R, T3=${rr3.toFixed(2)}R)`
      );
    }

    if (
      Math.abs(rr1 - t1.rrMultiple) > 0.05 ||
      Math.abs(rr2 - t2.rrMultiple) > 0.05 ||
      Math.abs(rr3 - t3.rrMultiple) > 0.05
    ) {
      targetLadder = 'FAIL';
      reasons.push('Reported target R:R multiples do not match recomputed prices');
    }

    if (baseValidation.riskRewardStatus !== 'PASS') {
      riskReward = 'FAIL';
      reasons.push(...baseValidation.reasons);
    }
  } else {
    targetLadder = 'UNAVAILABLE';
    riskReward = 'UNAVAILABLE';
  }

  const checks: MultiTargetRiskChecks = {
    entryZone,
    entryDeviation,
    stopGeometry,
    stopDistance,
    targetLadder,
    riskReward,
  };

  const allStatuses = Object.values(checks);
  const overallStatus: CheckStatus = allStatuses.includes('BLOCKED')
    ? 'BLOCKED'
    : allStatuses.includes('FAIL')
      ? 'FAIL'
      : allStatuses.includes('UNAVAILABLE')
        ? 'UNAVAILABLE'
        : 'PASS';

  return {
    valid: overallStatus === 'PASS' && reasons.length === 0,
    overallStatus,
    checks,
    recomputedPrimaryRr,
    recomputedStopDistancePct,
    recomputedEntryDeviationPct,
    reasons,
  };
}

function emptyPlan(params: {
  direction: CandidateDirection;
  status: CheckStatus;
  cfg: Required<AutoSignalRiskConfig>;
  evaluatedAt: string;
  currentMarketPrice: number | null;
  checks: MultiTargetRiskChecks;
  rejectionReasons?: string[];
  blockingReasons?: string[];
}): MultiTargetRiskPlan {
  return {
    direction: params.direction,
    status: params.status,
    validGeometry: false,
    referenceEntry: null,
    currentMarketPrice: params.currentMarketPrice,
    entryZoneLow: null,
    entryZoneHigh: null,
    entryDeviationPct: null,
    maxEntryDeviationPct: params.cfg.maxEntryDeviationPct,
    entryTrigger: null,
    invalidationPrice: null,
    stopLossReference: null,
    stopDistancePrice: null,
    stopDistancePct: null,
    stopDistanceAtr: null,
    maxStopDistancePct: params.cfg.maxStopDistancePct,
    targets: [],
    primaryTargetPrice: null,
    riskRewardRatio: null,
    minRiskReward: params.cfg.minRiskReward,
    signalExpiryMinutes: params.cfg.signalExpiryMinutes,
    expiresAt: null,
    checks: params.checks,
    structuralTargetsOnly: true,
    rationale: [],
    invalidationConditions: [],
    rejectionReasons: params.rejectionReasons ?? [],
    blockingReasons: params.blockingReasons ?? [],
    evaluatedAt: params.evaluatedAt,
    signal_approved: false,
    execution_enabled: false,
  };
}

/**
 * Phase 5: Advanced Structural Risk & Portfolio Exposure Engine.
 * - Confirmed swing-based SL + volatility-adjusted ATR buffer + liquidity-aware placement
 * - Structural T1 / T2 / T3 targets strictly from chart/liquidity/FVG/measured impulse evidence (never stretched)
 * - Position sizing & portfolio exposure caps
 */
export function buildMultiTargetRiskPlan(input: MultiTargetRiskPlanInput): MultiTargetRiskPlan {
  const nowMs = input.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const cfg = resolveRiskConfig(input.riskConfig);
  const currentMarketPrice =
    input.currentMarketPrice !== undefined &&
    input.currentMarketPrice !== null &&
    Number.isFinite(input.currentMarketPrice) &&
    input.currentMarketPrice > 0
      ? input.currentMarketPrice
      : null;

  const cfgErrors = isValidRiskConfig(cfg);
  if (cfgErrors.length > 0) {
    return emptyPlan({
      direction: input.direction,
      status: 'BLOCKED',
      cfg,
      evaluatedAt,
      currentMarketPrice,
      checks: {
        entryZone: 'BLOCKED',
        entryDeviation: 'BLOCKED',
        stopGeometry: 'BLOCKED',
        stopDistance: 'BLOCKED',
        targetLadder: 'BLOCKED',
        riskReward: 'BLOCKED',
      },
      blockingReasons: cfgErrors,
    });
  }

  if (input.direction === 'NONE') {
    return emptyPlan({
      direction: 'NONE',
      status: 'UNAVAILABLE',
      cfg,
      evaluatedAt,
      currentMarketPrice,
      checks: {
        entryZone: 'UNAVAILABLE',
        entryDeviation: 'UNAVAILABLE',
        stopGeometry: 'UNAVAILABLE',
        stopDistance: 'UNAVAILABLE',
        targetLadder: 'UNAVAILABLE',
        riskReward: 'UNAVAILABLE',
      },
      rejectionReasons: ['No directional candidate selected; refusing to construct synthetic Entry/SL/Target plan'],
    });
  }

  if (!input.technical || !input.structure) {
    return emptyPlan({
      direction: input.direction,
      status: 'BLOCKED',
      cfg,
      evaluatedAt,
      currentMarketPrice,
      checks: {
        entryZone: 'BLOCKED',
        entryDeviation: 'BLOCKED',
        stopGeometry: 'BLOCKED',
        stopDistance: 'BLOCKED',
        targetLadder: 'BLOCKED',
        riskReward: 'BLOCKED',
      },
      blockingReasons: ['Technical indicators or market structure unavailable for Entry/SL/Target calculation'],
    });
  }

  const { technical, structure, direction } = input;
  const atr = technical.volatility.atr14;
  const entry = technical.latestClose;

  if (atr === null || !Number.isFinite(atr) || atr <= 0 || !Number.isFinite(entry) || entry <= 0) {
    return emptyPlan({
      direction,
      status: 'BLOCKED',
      cfg,
      evaluatedAt,
      currentMarketPrice,
      checks: {
        entryZone: 'BLOCKED',
        entryDeviation: 'BLOCKED',
        stopGeometry: 'BLOCKED',
        stopDistance: 'BLOCKED',
        targetLadder: 'BLOCKED',
        riskReward: 'BLOCKED',
      },
      blockingReasons: ['ATR 14 or latest closed candle price unavailable for structural stop-loss calculation'],
    });
  }

  const anchorSwing = direction === 'LONG' ? structure.recentSwingLow : structure.recentSwingHigh;
  if (!anchorSwing || !Number.isFinite(anchorSwing.price) || anchorSwing.price <= 0) {
    return emptyPlan({
      direction,
      status: 'BLOCKED',
      cfg,
      evaluatedAt,
      currentMarketPrice,
      checks: {
        entryZone: 'UNAVAILABLE',
        entryDeviation: 'UNAVAILABLE',
        stopGeometry: 'BLOCKED',
        stopDistance: 'UNAVAILABLE',
        targetLadder: 'UNAVAILABLE',
        riskReward: 'UNAVAILABLE',
      },
      blockingReasons: [
        direction === 'LONG'
          ? 'No confirmed recent swing low available to anchor LONG structural invalidation'
          : 'No confirmed recent swing high available to anchor SHORT structural invalidation',
      ],
    });
  }

  // Volatility-adjusted stop buffer (widens slightly during high ATR percentile regimes)
  let atrBufferMult = 0.25;
  if (input.closedCandles && input.closedCandles.length >= 40) {
    const closed = input.closedCandles.filter((c) => c.isClosed);
    const atrSeries = computeAtrSeries(closed, 14).filter((v): v is number => v !== null);
    if (atrSeries.length >= 15) {
      const rank = atrSeries.filter((a) => a <= atr).length / atrSeries.length;
      if (rank >= 0.85) atrBufferMult = 0.35;
    }
  }

  // Liquidity-aware structural anchor: protect stop beyond nearby equal-low/high or recent sweep extreme when within 0.5 ATR
  let invalidationBase = anchorSwing.price;
  let invalidationRef = `Confirmed ${anchorSwing.label} @ ${roundPrice(anchorSwing.price)}`;
  if (input.liquidityIntelligence) {
    const matchingSweep = [...input.liquidityIntelligence.sweeps]
      .reverse()
      .find((s) => (direction === 'LONG' ? s.side === 'SELL_SIDE' : s.side === 'BUY_SIDE') && s.reclaimed);

    if (matchingSweep) {
      const sweepDiff = Math.abs(matchingSweep.wickExtreme - anchorSwing.price);
      if (sweepDiff <= atr * 0.65) {
        if (direction === 'LONG' && matchingSweep.wickExtreme < invalidationBase && matchingSweep.wickExtreme > 0) {
          invalidationBase = matchingSweep.wickExtreme;
          invalidationRef = `Reclaimed SSL sweep extreme @ ${roundPrice(invalidationBase)}`;
        } else if (direction === 'SHORT' && matchingSweep.wickExtreme > invalidationBase) {
          invalidationBase = matchingSweep.wickExtreme;
          invalidationRef = `Reclaimed BSL sweep extreme @ ${roundPrice(invalidationBase)}`;
        }
      }
    }
  }

  const invalidationPrice = roundPrice(invalidationBase);
  const stopLossReference = roundPrice(
    direction === 'LONG' ? invalidationPrice - atrBufferMult * atr : invalidationPrice + atrBufferMult * atr
  );
  const referenceEntry = roundPrice(entry);

  // Entry Zone: half-width bounded by min(0.25 * ATR, 50% of maxEntryDeviationPct, 35% of invalidation cushion)
  const devBand = referenceEntry * (cfg.maxEntryDeviationPct / 100) * 0.5;
  const atrBand = atr * 0.25;
  const invCushion = Math.abs(referenceEntry - invalidationPrice) * 0.35;
  const halfZone = Math.max(0, Math.min(devBand, atrBand, invCushion));

  const entryZoneLow = roundPrice(referenceEntry - halfZone);
  const entryZoneHigh = roundPrice(referenceEntry + halfZone);

  const alignedEvent = [...structure.events]
    .reverse()
    .find((e) => e.direction === (direction === 'LONG' ? 'BULLISH' : 'BEARISH'));

  const entryTrigger =
    direction === 'LONG'
      ? `LONG entry zone [${entryZoneLow} – ${entryZoneHigh}]${
          alignedEvent ? ` holding above ${alignedEvent.type} level ${roundPrice(alignedEvent.level)}` : ''
        }; invalidated on closed bar below ${invalidationPrice}.`
      : `SHORT entry zone [${entryZoneLow} – ${entryZoneHigh}]${
          alignedEvent ? ` holding below ${alignedEvent.type} level ${roundPrice(alignedEvent.level)}` : ''
        }; invalidated on closed bar above ${invalidationPrice}.`;

  const riskDistance =
    direction === 'LONG' ? referenceEntry - stopLossReference : stopLossReference - referenceEntry;

  if (riskDistance <= 0 || stopLossReference <= 0) {
    return emptyPlan({
      direction,
      status: 'FAIL',
      cfg,
      evaluatedAt,
      currentMarketPrice,
      checks: {
        entryZone: 'FAIL',
        entryDeviation: 'UNAVAILABLE',
        stopGeometry: 'FAIL',
        stopDistance: 'UNAVAILABLE',
        targetLadder: 'UNAVAILABLE',
        riskReward: 'UNAVAILABLE',
      },
      rejectionReasons: [
        `Invalid ${direction} structural ordering: reference entry (${referenceEntry}), invalidation (${invalidationPrice}), stop (${stopLossReference})`,
      ],
    });
  }

  // Compute Portfolio Exposure & Cost-Aware Position Sizing (forward all available cost, cap, and contract inputs)
  const positionSizing = computePositionSizing({
    entryPrice: referenceEntry,
    stopLossPrice: stopLossReference,
    direction,
    accountCapitalUsdt: cfg.accountCapitalUsdt,
    riskPerTradePct: cfg.riskPerTradePct,
    maxPortfolioExposurePct: cfg.maxPortfolioExposurePct,
    maxConcurrentSignals: cfg.maxConcurrentSignals,
    maxGrossNotionalPct: input.maxGrossNotionalPct,
    maxLeverage: input.maxLeverage,
    availableMarginUsdt: input.availableMarginUsdt,
    feeBpsPerSide: input.feeBpsPerSide,
    spreadBps: input.spreadBps,
    slippageBps: input.slippageBps,
    maintenanceMarginRate: input.maintenanceMarginRate,
    minLiquidationBufferPct: input.minLiquidationBufferPct,
    contract: input.contract,
    autoResizeToCaps: input.autoResizeToCaps,
    candidateAssetId: input.candidateAssetId,
    activeSignals: input.activeSignals,
  });

  // Collect ONLY genuine structural targets (swings, liquidity pools, FVGs, and verified historical swing impulse extensions)
  const structuralCandidates = collectStructuralTargetCandidates(
    direction,
    referenceEntry,
    structure,
    input.liquidityIntelligence
  );

  const reqRr = cfg.minRiskReward;
  const t1TargetPref = Number(Math.max(0.6, reqRr * 0.5).toFixed(3));
  const t2TargetPref = Number(Math.max(t1TargetPref + 0.4, reqRr * 0.75).toFixed(3));

  const t1Raw = selectGenuineStructuralTarget({
    direction,
    entry: referenceEntry,
    risk: riskDistance,
    minAllowedRr: 0.4,
    maxAllowedRr: Math.max(0.8, reqRr - 0.8),
    preferredMidRr: t1TargetPref,
    candidates: structuralCandidates,
  });

  const t2Min = t1Raw ? Math.max(t1Raw.rrMultiple + 0.2, 0.8) : 0.8;
  const t2Raw = t1Raw
    ? selectGenuineStructuralTarget({
        direction,
        entry: referenceEntry,
        risk: riskDistance,
        minAllowedRr: t2Min,
        maxAllowedRr: Math.max(t2Min + 0.2, reqRr * 0.96),
        preferredMidRr: t2TargetPref,
        candidates: structuralCandidates,
      })
    : null;

  const t3Min = Math.max(reqRr, t2Raw ? t2Raw.rrMultiple + 0.2 : reqRr);
  const t3Raw =
    t1Raw && t2Raw
      ? selectGenuineStructuralTarget({
          direction,
          entry: referenceEntry,
          risk: riskDistance,
          minAllowedRr: t3Min,
          maxAllowedRr: Math.max(t3Min + 1.5, reqRr * 1.6),
          preferredMidRr: reqRr * 1.05,
          candidates: structuralCandidates,
        })
      : null;

  if (!t1Raw || !t2Raw || !t3Raw) {
    const stopDistPct = Number(((riskDistance / referenceEntry) * 100).toFixed(4));
    const entryDevPct =
      currentMarketPrice !== null
        ? Number(((Math.abs(currentMarketPrice - referenceEntry) / referenceEntry) * 100).toFixed(4))
        : 0;
    const reason =
      'Insufficient genuine structural evidence or verified swing-impulse room to achieve configured minRiskReward without artificial target projection; rejecting candidate.';
    return {
      direction,
      status: 'FAIL',
      validGeometry: false,
      referenceEntry,
      currentMarketPrice: currentMarketPrice ?? referenceEntry,
      entryZoneLow,
      entryZoneHigh,
      entryDeviationPct: entryDevPct,
      maxEntryDeviationPct: cfg.maxEntryDeviationPct,
      entryTrigger,
      invalidationPrice,
      stopLossReference,
      stopDistancePrice: Number(riskDistance.toFixed(8)),
      stopDistancePct: stopDistPct,
      stopDistanceAtr: Number((riskDistance / atr).toFixed(3)),
      maxStopDistancePct: cfg.maxStopDistancePct,
      targets: [],
      primaryTargetPrice: null,
      riskRewardRatio: null,
      minRiskReward: cfg.minRiskReward,
      signalExpiryMinutes: cfg.signalExpiryMinutes,
      expiresAt: null,
      checks: {
        entryZone: 'PASS',
        entryDeviation: entryDevPct <= cfg.maxEntryDeviationPct + 1e-6 ? 'PASS' : 'FAIL',
        stopGeometry: 'PASS',
        stopDistance: stopDistPct <= cfg.maxStopDistancePct + 1e-6 ? 'PASS' : 'FAIL',
        targetLadder: 'FAIL',
        riskReward: 'FAIL',
      },
      stopPlacementBasis: 'SWING_ATR_LIQUIDITY',
      volatilityAdjustedStopMult: atrBufferMult,
      structuralInvalidationRef: invalidationRef,
      positionSizing,
      structuralTargetsOnly: true,
      rationale: [],
      invalidationConditions: [],
      rejectionReasons: [reason],
      blockingReasons: [],
      evaluatedAt,
      signal_approved: false,
      execution_enabled: false,
    };
  }

  const makeTarget = (
    level: 'T1' | 'T2' | 'T3',
    label: string,
    raw: { price: number; rrMultiple: number; basis: RiskTargetBasis; structuralRef: string }
  ): MultiTargetLevel => ({
    level,
    label,
    price: raw.price,
    rrMultiple: raw.rrMultiple,
    distancePct: Number(((Math.abs(raw.price - referenceEntry) / referenceEntry) * 100).toFixed(3)),
    basis: raw.basis,
    structuralRef: raw.structuralRef,
    verified:
      raw.price > 0 &&
      (direction === 'LONG' ? raw.price > entryZoneHigh : raw.price < entryZoneLow) &&
      (level !== 'T3' || raw.rrMultiple + 1e-4 >= reqRr),
  });

  const targets: MultiTargetLevel[] = [
    makeTarget('T1', 'Target 1 (Structural Milestone)', t1Raw),
    makeTarget('T2', 'Target 2 (Intermediate Structural Objective)', t2Raw),
    makeTarget('T3', `Target 3 (Full Structural 1:${reqRr}+ Objective)`, t3Raw),
  ];

  const validation = validateMultiTargetRiskGeometry(
    {
      direction,
      referenceEntry,
      currentMarketPrice: currentMarketPrice ?? referenceEntry,
      entryZoneLow,
      entryZoneHigh,
      invalidationPrice,
      stopLossReference,
      targets,
    },
    {
      minRiskReward: cfg.minRiskReward,
      maxEntryDeviationPct: cfg.maxEntryDeviationPct,
      maxStopDistancePct: cfg.maxStopDistancePct,
      requireStructuralTargets: cfg.requireStructuralTargets,
    }
  );

  const sizingBlockedByInputs =
    positionSizing.sizingStatus === 'BLOCKED' || positionSizing.costInputsComplete === false;
  const portfolioCapExceeded = !positionSizing.withinExposureCap;
  const valid = validation.valid && !portfolioCapExceeded;
  const finalStatus: CheckStatus =
    validation.overallStatus === 'FAIL'
      ? 'FAIL'
      : sizingBlockedByInputs
        ? 'BLOCKED'
        : portfolioCapExceeded && validation.overallStatus === 'PASS'
          ? 'FAIL'
          : validation.overallStatus;
  const stopDistancePrice = Number(riskDistance.toFixed(8));
  const stopDistancePct = validation.recomputedStopDistancePct;
  const stopDistanceAtr = Number((riskDistance / atr).toFixed(3));
  const expiresAt = new Date(nowMs + cfg.signalExpiryMinutes * 60_000).toISOString();

  const sizingReasons = positionSizing.blockingReasons ?? [];
  const rejectionReasons = [...(finalStatus === 'FAIL' ? validation.reasons : [])];
  const blockingReasons = [...(finalStatus === 'BLOCKED' ? validation.reasons : [])];
  if (sizingBlockedByInputs) {
    const reasons =
      sizingReasons.length > 0
        ? sizingReasons
        : ['Position sizing incomplete: missing or invalid execution cost inputs.'];
    if (finalStatus === 'BLOCKED') {
      blockingReasons.push(...reasons);
    } else {
      rejectionReasons.push(...reasons);
    }
  } else if (portfolioCapExceeded) {
    if (sizingReasons.length > 0) {
      rejectionReasons.push(...sizingReasons);
    } else {
      rejectionReasons.push(
        `Portfolio risk exposure limit reached (${positionSizing.portfolioExposureAfterPct}% > ${positionSizing.maxPortfolioExposurePct}% or ${positionSizing.activeSignalsCount}/${positionSizing.maxConcurrentSignals} signals).`
      );
    }
  }

  const rationale: string[] = valid
    ? [
        `${direction} reference entry ${referenceEntry} inside bounded zone [${entryZoneLow} – ${entryZoneHigh}] (deviation ${validation.recomputedEntryDeviationPct?.toFixed(3)}% <= ${cfg.maxEntryDeviationPct}%).`,
        `Liquidity-aware invalidation (${invalidationRef}) + ${atrBufferMult} ATR buffer -> SL ${stopLossReference} (${stopDistancePct?.toFixed(2)}% / ${stopDistanceAtr.toFixed(2)} ATR <= ${cfg.maxStopDistancePct}%).`,
        `Structural 3-target ladder: T1=${targets[0].price} (${targets[0].rrMultiple.toFixed(2)}R), T2=${targets[1].price} (${targets[1].rrMultiple.toFixed(2)}R), T3=${targets[2].price} (${targets[2].rrMultiple.toFixed(2)}R >= 1:${reqRr}).`,
        `Position sizing: budget ${positionSizing.riskPerTradePct}%, est. total stop loss $${positionSizing.totalEstimatedStopRiskUsdt ?? positionSizing.riskAmountUsdt} (incl. $${positionSizing.estimatedExecutionCostUsdt ?? 0} RT cost) -> notional $${positionSizing.recommendedPositionUsdt} (${positionSizing.effectiveLeverage.toFixed(2)}x lev).`,
      ]
    : [];

  const invalidationConditions: string[] = [
    direction === 'LONG'
      ? `Closed candle below structural swing-low invalidation (${invalidationPrice}) or stop-loss reference (${stopLossReference})`
      : `Closed candle above structural swing-high invalidation (${invalidationPrice}) or stop-loss reference (${stopLossReference})`,
    direction === 'LONG'
      ? 'Bearish CHOCH or fast EMA crossing below mid EMA before entry trigger'
      : 'Bullish CHOCH or fast EMA crossing above mid EMA before entry trigger',
    `Signal expires automatically if untriggered after ${cfg.signalExpiryMinutes} minutes (${expiresAt})`,
  ];

  return {
    direction,
    status: finalStatus,
    validGeometry: valid,
    referenceEntry,
    currentMarketPrice: currentMarketPrice ?? referenceEntry,
    entryZoneLow,
    entryZoneHigh,
    entryDeviationPct: validation.recomputedEntryDeviationPct,
    maxEntryDeviationPct: cfg.maxEntryDeviationPct,
    entryTrigger,
    invalidationPrice,
    stopLossReference,
    stopDistancePrice,
    stopDistancePct,
    stopDistanceAtr,
    maxStopDistancePct: cfg.maxStopDistancePct,
    targets,
    primaryTargetPrice: targets[2]?.price ?? null,
    riskRewardRatio: validation.recomputedPrimaryRr,
    minRiskReward: cfg.minRiskReward,
    signalExpiryMinutes: cfg.signalExpiryMinutes,
    expiresAt: valid ? expiresAt : null,
    checks: validation.checks,
    stopPlacementBasis: 'SWING_ATR_LIQUIDITY',
    volatilityAdjustedStopMult: atrBufferMult,
    structuralInvalidationRef: invalidationRef,
    positionSizing,
    structuralTargetsOnly: true,
    rationale,
    invalidationConditions,
    rejectionReasons: finalStatus === 'FAIL' ? rejectionReasons : [],
    blockingReasons: finalStatus === 'BLOCKED' ? blockingReasons : [],
    evaluatedAt,
    signal_approved: false,
    execution_enabled: false,
  };
}

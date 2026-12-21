import type {
  AutoSignalConfig,
  DataQualityReport,
  LiquidityIntelligenceResult,
  MarketRegimeAssessment,
  MarketSnapshot,
  MarketStructureResult,
  ModularStrategyId,
  MtfConfirmationResult,
  PositionSizingPlan,
  ReversalIntelligenceResult,
  SnapshotDataCompleteness,
  StrategyCoordinationResult,
  StrategyOosPerformanceRecord,
  TechnicalAnalysisResult,
  TrendArchitectureAssessment,
  TrendPolicyMode,
} from '../../src/types/market.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../storage/signalConfigStore.ts';
import { validateMarketDataQuality } from './dataQuality.ts';
import { runTechnicalAnalysis } from './indicators.ts';
import { analyzeLiquidityIntelligence } from './liquidity.ts';
import { evaluateMarketRegime } from './marketRegime.ts';
import { evaluateMtfConfirmation, MTF_STACKS } from './mtf.ts';
import { evaluateReversalIntelligence } from './reversalIntelligence.ts';
import { computePositionSizing } from './riskGeometryEngine.ts';
import { coordinateStrategies } from './strategies/strategyCoordinator.ts';
import { analyzeMarketStructure } from './structure.ts';
import { evaluateTrendArchitecture } from './trendArchitecture.ts';

export interface UnifiedSnapshotEvaluation {
  snapshotMeta: {
    exchange: MarketSnapshot['exchange'];
    exchangeSymbol: string;
    canonicalAssetId: string;
    timeframe: MarketSnapshot['timeframe'];
    dataSource: MarketSnapshot['dataSource'];
    latestClosedBarTime: number | null;
    nowMs: number;
  };
  dataCompleteness: SnapshotDataCompleteness;
  missingFields: string[];
  dataQuality: DataQualityReport;
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  marketRegime: MarketRegimeAssessment | null;
  trendArchitecture?: TrendArchitectureAssessment | null;
  mtf: MtfConfirmationResult | null;
  liquidityIntelligence: LiquidityIntelligenceResult | null;
  reversalIntelligence: ReversalIntelligenceResult | null;
  strategyCoordination: StrategyCoordinationResult;
  positionSizing: PositionSizingPlan | null;
  blockingReasons: string[];
  signal_approved: false;
  execution_enabled: false;
}

function classifyCompleteness(snapshot: MarketSnapshot, missingFields: string[]): SnapshotDataCompleteness {
  if (snapshot.dataCompleteness) return snapshot.dataCompleteness;
  const hasHtf = (snapshot.higherCandles?.length ?? 0) >= 30 || (snapshot.candles4h?.length ?? 0) >= 30;
  const hasFunding = snapshot.funding?.fundingRate !== undefined && snapshot.funding?.fundingRate !== null;
  const hasBook =
    snapshot.orderBook?.spreadBps !== undefined &&
    snapshot.orderBook?.spreadBps !== null &&
    Number.isFinite(snapshot.orderBook.spreadBps);
  const hasContract = snapshot.contract?.verified === true;
  if (snapshot.closedCandles.length < 30) return 'INCOMPLETE';
  if (hasHtf && hasFunding && hasBook && hasContract && missingFields.length === 0) {
    return 'FULL_MULTI_SOURCE';
  }
  if (hasHtf) return 'PARTIAL_OHLCV_PLUS_HTF';
  return 'PARTIAL_OHLCV_ONLY';
}

/**
 * Shared Deterministic Evaluation Engine (Phase 3B).
 *
 * Accepts a frozen MarketSnapshot from EITHER the live research pipeline OR
 * the historical backtester. Never fabricates missing funding, order-book,
 * contract metadata, or HTF candles — explicitly records dataCompleteness and
 * missingFields, and strictly filters lower/higher candles causally against
 * latestClosedBarTime to prevent any lookahead leakage.
 */
export function evaluateMarketSnapshot(
  snapshot: MarketSnapshot,
  options?: {
    config?: AutoSignalConfig;
    feeBpsPerSide?: number | null;
    spreadBpsOverride?: number | null;
    slippageBpsOverride?: number | null;
    accountCapitalUsdt?: number;
    riskPerTradePct?: number;
    maxLeverage?: number;
    enabledStrategies?: ModularStrategyId[];
    oosRecords?: StrategyOosPerformanceRecord[];
    recentEventKeys?: Set<string>;
    enforceFreshness?: boolean;
    minClosedCandles?: number;
    minRiskReward?: number;
    trendPolicy?: TrendPolicyMode;
  }
): UnifiedSnapshotEvaluation {
  const config = options?.config ?? DEFAULT_AUTO_SIGNAL_CONFIG;
  const nowMs = snapshot.nowMs;
  const enforceFreshness = options?.enforceFreshness ?? snapshot.dataSource === 'LIVE_EXCHANGE';
  const missingFields: string[] = [];

  if (!snapshot.funding || snapshot.funding.fundingRate === null || snapshot.funding.fundingRate === undefined) {
    missingFields.push('funding');
  }
  if (!snapshot.orderBook || snapshot.orderBook.spreadBps === null || snapshot.orderBook.spreadBps === undefined) {
    missingFields.push('orderBook');
  }
  if (!snapshot.contract) {
    missingFields.push('contract');
  }

  const { report: dataQuality, validClosedCandles } = validateMarketDataQuality(snapshot.closedCandles, {
    timeframe: snapshot.timeframe,
    minClosedCandles: options?.minClosedCandles ?? 60,
    nowMs,
  });

  const latestClosedBarTime =
    validClosedCandles.length > 0 ? validClosedCandles[validClosedCandles.length - 1].closeTime : null;

  // Strict causal filtering for LTF/HTF candles — future bars > latestClosedBarTime are dropped
  const causalLower =
    latestClosedBarTime !== null
      ? (snapshot.lowerCandles ?? []).filter((c) => c.isClosed && c.closeTime <= latestClosedBarTime)
      : [];
  const causalHigher =
    latestClosedBarTime !== null
      ? (snapshot.higherCandles ?? []).filter((c) => c.isClosed && c.closeTime <= latestClosedBarTime)
      : [];

  if (causalLower.length === 0) missingFields.push('lowerCandles');
  if (causalHigher.length === 0) missingFields.push('higherCandles');

  const dataCompleteness = classifyCompleteness(
    { ...snapshot, closedCandles: validClosedCandles, higherCandles: causalHigher, lowerCandles: causalLower },
    missingFields
  );

  if (!dataQuality.passed || validClosedCandles.length < 30 || latestClosedBarTime === null) {
    const emptyCoord = coordinateStrategies({
      assetId: snapshot.canonicalAssetId,
      timeframe: snapshot.timeframe,
      closedCandles: [],
      technical: null,
      structure: null,
      marketRegime: null,
      enabledStrategies: options?.enabledStrategies,
      dataCompleteness: 'INCOMPLETE',
    });
    return {
      snapshotMeta: {
        exchange: snapshot.exchange,
        exchangeSymbol: snapshot.exchangeSymbol,
        canonicalAssetId: snapshot.canonicalAssetId,
        timeframe: snapshot.timeframe,
        dataSource: snapshot.dataSource,
        latestClosedBarTime,
        nowMs,
      },
      dataCompleteness: 'INCOMPLETE',
      missingFields,
      dataQuality,
      technical: null,
      structure: null,
      marketRegime: null,
      mtf: null,
      liquidityIntelligence: null,
      reversalIntelligence: null,
      strategyCoordination: emptyCoord,
      positionSizing: null,
      blockingReasons: dataQuality.blockingReasons.length > 0 ? dataQuality.blockingReasons : ['Insufficient valid closed candles'],
      signal_approved: false,
      execution_enabled: false,
    };
  }

  const technical = runTechnicalAnalysis(validClosedCandles);
  const structure = analyzeMarketStructure(validClosedCandles);
  const marketRegime = evaluateMarketRegime({
    closedCandles: validClosedCandles,
    technical,
    structure,
    timeframe: snapshot.timeframe,
    nowMs,
    enforceFreshness,
  });

  const liquidityIntelligence = analyzeLiquidityIntelligence({
    closedCandles: validClosedCandles,
    structure,
    nowMs,
  });

  const stack = MTF_STACKS[snapshot.timeframe as keyof typeof MTF_STACKS];
  const provisionalDir: 'LONG' | 'SHORT' | 'NONE' =
    marketRegime.allowedDirections.length === 1
      ? marketRegime.allowedDirections[0]
      : technical?.trend.directionalBias === 'BULLISH'
        ? 'LONG'
        : technical?.trend.directionalBias === 'BEARISH'
          ? 'SHORT'
          : 'NONE';

  const causal15m =
    latestClosedBarTime !== null
      ? (snapshot.candles15m ?? (snapshot.timeframe === '15m' ? validClosedCandles : snapshot.timeframe === '1h' ? causalLower : []))
          .filter((c) => c.isClosed && c.closeTime <= latestClosedBarTime)
      : [];
  const causal1h =
    latestClosedBarTime !== null
      ? (snapshot.candles1h ?? (snapshot.timeframe === '1h' ? validClosedCandles : snapshot.timeframe === '15m' ? causalHigher : []))
          .filter((c) => c.isClosed && c.closeTime <= latestClosedBarTime)
      : [];
  const causal4h =
    latestClosedBarTime !== null
      ? (snapshot.candles4h ?? (snapshot.timeframe === '4h' ? validClosedCandles : snapshot.timeframe === '1h' ? causalHigher : []))
          .filter((c) => c.isClosed && c.closeTime <= latestClosedBarTime)
      : [];

  const trendPolicy: TrendPolicyMode = options?.trendPolicy ?? 'PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H';
  const trendArchitecture =
    causal15m.length > 0 || causal1h.length > 0
      ? evaluateTrendArchitecture({
          candles15m: causal15m,
          candles1h: causal1h,
          candles4h: causal4h,
          nowMs: latestClosedBarTime,
          enforceFreshness,
          trendPolicy,
        })
      : null;

  const mtf =
    stack && causalHigher.length >= 20 && provisionalDir !== 'NONE'
      ? evaluateMtfConfirmation({
          primaryTimeframe: snapshot.timeframe as '5m' | '15m' | '1h' | '4h' | '1d',
          candidateDirection: provisionalDir,
          lowerCandles: causalLower,
          primaryCandles: validClosedCandles,
          higherCandles: causalHigher,
          optionalHigherTimeframe: snapshot.timeframe === '1h' && trendPolicy !== 'LEGACY_MANDATORY_4H',
          nowMs,
        })
      : null;

  const reversalIntelligence = evaluateReversalIntelligence({
    closedCandles: validClosedCandles,
    technical,
    structure,
    timeframe: snapshot.timeframe,
    candidateDirection: provisionalDir !== 'NONE' ? provisionalDir : undefined,
    nowMs,
  });

  const strategyCoordination = coordinateStrategies({
    assetId: snapshot.canonicalAssetId,
    timeframe: snapshot.timeframe,
    closedCandles: validClosedCandles,
    technical,
    structure,
    marketRegime,
    liquidityIntelligence,
    reversalIntelligence,
    mtf,
    oosRecords: options?.oosRecords,
    minRiskReward: options?.minRiskReward ?? config.risk.minRiskReward,
    minAdx: config.strategy.minAdx,
    minRelativeVolume: config.strategy.minRelativeVolume,
    requireEmaSlope: config.strategy.requireEmaSlope,
    rsiLongMaxExclusive: config.strategy.rsiLongMaxExclusive,
    rsiShortMinExclusive: config.strategy.rsiShortMinExclusive,
    enabledStrategies: options?.enabledStrategies,
    recentEventKeys: options?.recentEventKeys,
    dataCompleteness,
  });

  const blockingReasons: string[] = [];
  let positionSizing: PositionSizingPlan | null = null;

  if (
    strategyCoordination.status === 'SELECTED' &&
    strategyCoordination.selectedEvaluation &&
    strategyCoordination.selectedEvaluation.referenceEntry !== null &&
    strategyCoordination.selectedEvaluation.stopLossReference !== null &&
    (strategyCoordination.candidateDirection === 'LONG' || strategyCoordination.candidateDirection === 'SHORT')
  ) {
    const feeBps = options?.feeBpsPerSide;
    const spreadBps = options?.spreadBpsOverride ?? snapshot.orderBook?.spreadBps ?? null;
    const slippageBps = options?.slippageBpsOverride ?? snapshot.orderBook?.estimatedSlippageBps ?? null;
    const sel = strategyCoordination.selectedEvaluation;
    const entryPrice = strategyCoordination.selectedEvaluation.referenceEntry;
    const stopLossPrice = strategyCoordination.selectedEvaluation.stopLossReference;

    positionSizing = computePositionSizing({
      entryPrice,
      stopLossPrice,
      direction: strategyCoordination.candidateDirection,
      accountCapitalUsdt: options?.accountCapitalUsdt ?? config.risk.accountCapitalUsdt ?? 10000,
      riskPerTradePct: options?.riskPerTradePct ?? config.risk.riskPerTradePct ?? 1.0,
      maxPortfolioExposurePct: config.risk.maxPortfolioExposurePct ?? 5.0,
      maxConcurrentSignals: config.risk.maxConcurrentSignals ?? 5,
      maxLeverage: options?.maxLeverage ?? snapshot.contract?.maxLeverage ?? 5,
      feeBpsPerSide: feeBps,
      spreadBps,
      slippageBps,
      contract: snapshot.contract
        ? {
            contractMultiplier: snapshot.contract.contractMultiplier,
            quantityStep: snapshot.contract.quantityStep,
            minOrderQty: snapshot.contract.minOrderQty,
            maxOrderQty: snapshot.contract.maxOrderQty,
            minNotional: snapshot.contract.minNotional,
          }
        : null,
      autoResizeToCaps: true,
    });

    if (positionSizing.sizingStatus !== 'PASS') {
      blockingReasons.push(...(positionSizing.blockingReasons ?? ['Cost-aware position sizing blocked']));
    }
  }

  return {
    snapshotMeta: {
      exchange: snapshot.exchange,
      exchangeSymbol: snapshot.exchangeSymbol,
      canonicalAssetId: snapshot.canonicalAssetId,
      timeframe: snapshot.timeframe,
      dataSource: snapshot.dataSource,
      latestClosedBarTime,
      nowMs,
    },
    dataCompleteness,
    missingFields,
    dataQuality,
    technical,
    structure,
    marketRegime,
    trendArchitecture,
    mtf,
    liquidityIntelligence,
    reversalIntelligence,
    strategyCoordination,
    positionSizing,
    blockingReasons,
    signal_approved: false,
    execution_enabled: false,
  };
}

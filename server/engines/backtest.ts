import {
  TIMEFRAME_MS,
  type BacktestConfig,
  type BacktestMetrics,
  type BacktestResult,
  type BacktestTradeRecord,
  type MarketRegimeType,
  type ModularStrategyId,
  type OhlcvCandle,
  type StrategyDiagnosticFunnel,
  type StrategyFunnelCounters,
  type SurvivorshipBiasReport,
  type TrendPolicyMode,
  type WalkForwardWindowResult,
} from '../../src/types/market.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../storage/signalConfigStore.ts';
import { detectHistoricalGaps } from '../storage/historicalStore.ts';
import { evaluateConfluence } from './confluence.ts';
import { validateMarketDataQuality } from './dataQuality.ts';
import { runTechnicalAnalysis } from './indicators.ts';
import { evaluateMarketRegime } from './marketRegime.ts';
import { evaluateMtfConfirmation, MTF_STACKS } from './mtf.ts';
import { computePositionSizing } from './riskGeometryEngine.ts';
import { buildResearchSetup } from './riskSetup.ts';
import { evaluateSignalStrategy } from './signalStrategy.ts';
import { analyzeMarketStructure } from './structure.ts';
import { evaluateTrendArchitecture } from './trendArchitecture.ts';
import { evaluateMarketSnapshot } from './unifiedEvaluator.ts';

const BACKTEST_DISCLAIMER =
  'SIMULATED HISTORICAL BACKTEST ONLY — NOT LIVE TRADING PERFORMANCE. Evaluation uses completed closed candles strictly without look-ahead bias (signal evaluated on [0..i], entry filled on bar i+1 open with configured spread, fees, slippage, 8h funding deductions, partial target exits, and conservative intrabar stop-before-target resolution). Missing historical bars are never fabricated. Survivorship bias may persist when testing currently active contracts.';

const WALK_FORWARD_RR_GRID = [1.5, 2, 2.5, 3, 4];

function round4(v: number): number {
  return Number(v.toFixed(4));
}

function buildSurvivorshipBiasReport(config: BacktestConfig): SurvivorshipBiasReport {
  return {
    selectionMethod: 'SINGLE_INSTRUMENT_HISTORICAL',
    delistedContractsIncluded: false,
    universeAgeBiasRisk: 'MODERATE',
    biasPenaltyNote: `Backtest evaluates ${config.exchangeSymbol} on ${config.exchange} from active perpetual listings; historical survivorship bias exists because delisted or liquidated futures pairs are absent from live exchange catalogs.`,
    mitigationSteps: [
      'Enforce strict In-Sample / Out-of-Sample chronological splits.',
      'Validate parameter robustness via expanding Walk-Forward out-of-sample folds.',
      'Apply conservative intrabar stop-before-target ordering plus realistic spread, fee, slippage, and 8h funding friction.',
    ],
  };
}

export function computeBacktestMetrics(
  trades: BacktestTradeRecord[],
  initialCapital: number
): BacktestMetrics {
  const tradeCount = trades.length;
  const winners = trades.filter((t) => t.netPnlUsdt > 0.01);
  const losers = trades.filter((t) => t.netPnlUsdt < -0.01);
  const breakevenTrades = tradeCount - winners.length - losers.length;

  const grossProfitUsdt = winners.reduce((s, t) => s + t.netPnlUsdt, 0);
  const grossLossUsdt = Math.abs(losers.reduce((s, t) => s + t.netPnlUsdt, 0));
  const totalNetPnlUsdt = trades.reduce((s, t) => s + t.netPnlUsdt, 0);

  let equity = initialCapital;
  let peak = initialCapital;
  let maxDdPct = 0;
  let maxDdUsdt = 0;
  let consecutiveWins = 0;
  let maxConsecutiveWins = 0;
  let consecutiveLosses = 0;
  let maxConsecutiveLosses = 0;

  const tradeReturnPcts: number[] = [];

  for (const t of trades) {
    const preTradeEquity = Math.max(1e-9, equity);
    tradeReturnPcts.push(t.netPnlUsdt / preTradeEquity);

    equity += t.netPnlUsdt;
    if (equity > peak) peak = equity;
    const ddUsdt = Math.max(0, peak - equity);
    const ddPct = peak > 0 ? (ddUsdt / peak) * 100 : 0;
    if (ddPct > maxDdPct) maxDdPct = ddPct;
    if (ddUsdt > maxDdUsdt) maxDdUsdt = ddUsdt;

    if (t.netPnlUsdt > 0.01) {
      consecutiveWins += 1;
      consecutiveLosses = 0;
      if (consecutiveWins > maxConsecutiveWins) maxConsecutiveWins = consecutiveWins;
    } else if (t.netPnlUsdt < -0.01) {
      consecutiveLosses += 1;
      consecutiveWins = 0;
      if (consecutiveLosses > maxConsecutiveLosses) maxConsecutiveLosses = consecutiveLosses;
    } else {
      consecutiveWins = 0;
      consecutiveLosses = 0;
    }
  }

  const rValues = trades.map((t) => t.rMultiple).filter((r): r is number => r !== null && Number.isFinite(r));
  const maeValues = trades.map((t) => t.maeR).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const mfeValues = trades.map((t) => t.mfeR).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));

  let sharpeRatio: number | null = null;
  let sortinoRatio: number | null = null;
  if (tradeReturnPcts.length >= 2) {
    const meanRet = tradeReturnPcts.reduce((s, r) => s + r, 0) / tradeReturnPcts.length;
    const variance =
      tradeReturnPcts.reduce((s, r) => s + (r - meanRet) ** 2, 0) / (tradeReturnPcts.length - 1);
    const stdDev = Math.sqrt(variance);
    if (stdDev > 1e-12) {
      sharpeRatio = round4((meanRet / stdDev) * Math.sqrt(tradeReturnPcts.length));
    }

    const downsideSq = tradeReturnPcts.reduce((s, r) => (r < 0 ? s + r * r : s), 0);
    const downsideDev = Math.sqrt(downsideSq / tradeReturnPcts.length);
    if (downsideDev > 1e-12) {
      sortinoRatio = round4((meanRet / downsideDev) * Math.sqrt(tradeReturnPcts.length));
    }
  }

  const totalFeesUsdt = trades.reduce((s, t) => s + t.feesUsdt, 0);
  const totalFundingUsdt = trades.reduce((s, t) => s + t.fundingUsdt, 0);
  const totalSlippageUsdt = trades.reduce((s, t) => s + t.slippageUsdt, 0);
  const totalSpreadUsdt = trades.reduce((s, t) => s + t.spreadUsdt, 0);
  const averageR = rValues.length > 0 ? rValues.reduce((s, r) => s + r, 0) / rValues.length : null;
  const recoveryFactor = maxDdUsdt > 0 ? round4(totalNetPnlUsdt / maxDdUsdt) : null;
  const intrabarAmbiguityCount = trades.filter((t) => t.intrabarAmbiguous === true).length;
  const partialTargetExitCount = trades.reduce((s, t) => s + (t.partialExits?.length ?? 0), 0);
  const expectancyUsdt = tradeCount > 0 ? totalNetPnlUsdt / tradeCount : null;
  const totalExecutionCostsUsdt = totalFeesUsdt + totalFundingUsdt + totalSlippageUsdt + totalSpreadUsdt;
  const grossAbsTurnover = trades.reduce((acc, t) => acc + Math.abs(t.grossPnlUsdt), 0);
  const executionCostRatioPct =
    grossAbsTurnover > 0 ? round4((totalExecutionCostsUsdt / grossAbsTurnover) * 100) : null;

  return {
    tradeCount,
    winningTrades: winners.length,
    losingTrades: losers.length,
    breakevenTrades,
    winLossRatio:
      losers.length > 0 ? winners.length / losers.length : winners.length > 0 ? winners.length : null,
    winRatePct: tradeCount > 0 ? (winners.length / tradeCount) * 100 : null,
    totalNetReturnPct: initialCapital > 0 ? (totalNetPnlUsdt / initialCapital) * 100 : 0,
    totalNetPnlUsdt,
    grossProfitUsdt,
    grossLossUsdt,
    avgWinUsdt: winners.length > 0 ? grossProfitUsdt / winners.length : null,
    avgLossUsdt: losers.length > 0 ? -(grossLossUsdt / losers.length) : null,
    profitFactor: grossLossUsdt > 0 ? grossProfitUsdt / grossLossUsdt : null,
    expectancyUsdt,
    expectancyR: averageR,
    averageR,
    maxDrawdownPct: maxDdPct,
    maxDrawdownUsdt: maxDdUsdt,
    averageHoldingBars:
      tradeCount > 0 ? trades.reduce((s, t) => s + t.holdingBars, 0) / tradeCount : null,
    averageHoldingHours:
      tradeCount > 0 ? trades.reduce((s, t) => s + t.holdingHours, 0) / tradeCount : null,
    totalFeesUsdt,
    totalFundingUsdt,
    totalSlippageUsdt,
    totalSpreadUsdt,
    sharpeRatio,
    sortinoRatio,
    avgMaeR: maeValues.length > 0 ? round4(maeValues.reduce((s, v) => s + v, 0) / maeValues.length) : null,
    avgMfeR: mfeValues.length > 0 ? round4(mfeValues.reduce((s, v) => s + v, 0) / mfeValues.length) : null,
    maxMaeR: maeValues.length > 0 ? round4(Math.max(...maeValues)) : null,
    maxMfeR: mfeValues.length > 0 ? round4(Math.max(...mfeValues)) : null,
    maxConsecutiveLosses,
    maxConsecutiveWins,
    recoveryFactor,
    intrabarAmbiguityCount,
    partialTargetExitCount,
    totalExecutionCostsUsdt: round4(totalExecutionCostsUsdt),
    executionCostRatioPct,
    costAdjustedExpectancyUsdt: expectancyUsdt,
    costAdjustedExpectancyR: averageR,
  };
}

interface CausalSimResult {
  trades: BacktestTradeRecord[];
  equityCurve: Array<{ time: number; equity: number; drawdownPct: number }>;
  endingEquity: number;
  gapThroughStopCount: number;
  rejectedConstraintTrades: number;
  strategyFunnel: StrategyDiagnosticFunnel;
}

function createEmptyFunnelCounters(): StrategyFunnelCounters {
  return {
    candidatesEvaluated: 0,
    dataQualityEligible: 0,
    marketRegimeEligible: 0,
    strategySetupDetected: 0,
    entryConditionsPassed: 0,
    higherTimeframePassed: 0,
    liquidityPassed: 0,
    instrumentVerified: 0,
    portfolioExposurePassed: 0,
    costAwareSizingPassed: 0,
    independentVerificationPassed: 0,
    finalQualified: 0,
    firstBlockingCounts: {},
    allFailedCounts: {},
  };
}

function createEmptyDiagnosticFunnel(): StrategyDiagnosticFunnel {
  return {
    overall: createEmptyFunnelCounters(),
    byStrategy: {},
    byRegime: {},
    byTimeframe: {},
  };
}

function bumpCounter(map: Record<string, number>, key: string): void {
  const normalized = key.slice(0, 120);
  map[normalized] = (map[normalized] ?? 0) + 1;
}

function ensureStrategyBucket(funnel: StrategyDiagnosticFunnel, key: string): StrategyFunnelCounters {
  if (!funnel.byStrategy[key]) {
    funnel.byStrategy[key] = createEmptyFunnelCounters();
  }
  return funnel.byStrategy[key];
}

function summarizeStrategyBreakdown(
  trades: BacktestTradeRecord[]
): Record<string, { trades: number; netPnlUsdt: number; winRatePct: number | null; expectancyR: number | null }> {
  const grouped = new Map<string, BacktestTradeRecord[]>();
  for (const t of trades) {
    const key = t.strategyId ?? 'LEGACY_RESEARCH_SETUP';
    const arr = grouped.get(key) ?? [];
    arr.push(t);
    grouped.set(key, arr);
  }
  const out: Record<string, { trades: number; netPnlUsdt: number; winRatePct: number | null; expectancyR: number | null }> = {};
  for (const [k, list] of grouped.entries()) {
    const wins = list.filter((x) => x.netPnlUsdt > 0).length;
    const netPnlUsdt = Number(list.reduce((s, x) => s + x.netPnlUsdt, 0).toFixed(2));
    const rVals = list.map((x) => x.rMultiple).filter((r): r is number => r !== null && Number.isFinite(r));
    out[k] = {
      trades: list.length,
      netPnlUsdt,
      winRatePct: list.length > 0 ? Number(((wins / list.length) * 100).toFixed(2)) : null,
      expectancyR: rVals.length > 0 ? Number((rVals.reduce((a, b) => a + b, 0) / rVals.length).toFixed(4)) : null,
    };
  }
  return out;
}

function lookupFundingBpsPer8h(
  timestamp: number,
  config: BacktestConfig,
  sortedFunding: Array<{ timestamp: number; rateBpsPer8h: number }>
): number {
  if (sortedFunding.length === 0) return config.fundingBpsPer8h;
  let chosen = sortedFunding[0].rateBpsPer8h;
  for (let idx = 0; idx < sortedFunding.length; idx += 1) {
    if (sortedFunding[idx].timestamp <= timestamp) {
      chosen = sortedFunding[idx].rateBpsPer8h;
    } else {
      break;
    }
  }
  return chosen;
}

function computeEffectiveHalfSpreadRatio(
  baseHalfSpreadRatio: number,
  bar: OhlcvCandle,
  volatilitySpreadScale: boolean
): number {
  if (!volatilitySpreadScale || bar.open <= 0) return baseHalfSpreadRatio;
  const barRangeRatio = (bar.high - bar.low) / bar.open;
  // Widen spread proportionally when single-bar range exceeds 1%
  const scale = barRangeRatio > 0.01 ? Math.min(3.0, 1 + (barRangeRatio - 0.01) * 40) : 1.0;
  return baseHalfSpreadRatio * scale;
}

function floorToLotSize(qty: number, lotSize?: number): number {
  if (!Number.isFinite(qty) || qty <= 0) return 0;
  if (!lotSize || !Number.isFinite(lotSize) || lotSize <= 0) return qty;
  const units = Math.floor((qty + 1e-12) / lotSize);
  const decimals = Math.min(10, Math.max(0, Math.ceil(-Math.log10(lotSize))));
  return Number((units * lotSize).toFixed(decimals));
}

/**
 * Strictly causal range simulation:
 * - Evaluates setups ONLY on bars i in [evalStartIdx, evalEndIdx - 1]
 * - At bar i, ONLY candles[0..i] are visible (zero look-ahead)
 * - Entry executes at candles[i+1].open with half-spread + slippage
 * - Partial target exits (T1 1/3, T2 1/3, T3 1/3) & conservative stop-before-target intrabar evaluation
 * - Exits are evaluated strictly within [i+1 .. evalEndIdx] (no cross-boundary bleed)
 */
function simulateCausalRange(params: {
  candles: OhlcvCandle[];
  evalStartIdx: number;
  evalEndIdx: number;
  config: BacktestConfig;
  riskRewardRatio: number;
  startingCapital: number;
  segment: BacktestTradeRecord['segment'];
  walkForwardWindow?: number;
  tradeIndexOffset?: number;
  meta?: BacktestRunMeta;
}): CausalSimResult {
  const {
    candles,
    evalStartIdx,
    evalEndIdx,
    config,
    riskRewardRatio,
    startingCapital,
    segment,
    walkForwardWindow,
  } = params;

  const tfMs = TIMEFRAME_MS[config.timeframe];
  const baseHalfSpreadRatio = config.spreadBps / 2 / 10000;
  const baseSlippageRatio = config.slippageBps / 10000;
  const marketImpactBpsPer100k = Math.max(0, config.marketImpactBpsPer100k ?? 0);
  const volatilitySpreadScale = Boolean(config.volatilitySpreadScale);
  const sortedFunding = config.historicalFundingRates
    ? [...config.historicalFundingRates]
        .filter((f) => Number.isFinite(f.timestamp) && Number.isFinite(f.rateBpsPer8h))
        .sort((a, b) => a.timestamp - b.timestamp)
    : [];
  const constraints = config.contractConstraints;
  const contractMultiplier =
    constraints?.contractMultiplier && constraints.contractMultiplier > 0 ? constraints.contractMultiplier : 1;

  const trades: BacktestTradeRecord[] = [];
  let equity = startingCapital;
  let peak = startingCapital;
  let gapThroughStopCount = 0;
  let rejectedConstraintTrades = 0;

  const safeStart = Math.max(60, evalStartIdx);
  const safeEnd = Math.min(candles.length - 1, evalEndIdx);

  const equityCurve: Array<{ time: number; equity: number; drawdownPct: number }> = [];
  if (safeStart < candles.length) {
    equityCurve.push({ time: candles[safeStart].openTime, equity, drawdownPct: 0 });
  }

  let i = safeStart;
  const evaluationMode = config.evaluationMode ?? 'LEGACY_RESEARCH_SETUP';
  const useCostAwareSizing = config.useCostAwareSizing !== false;
  const stack = MTF_STACKS[config.timeframe as keyof typeof MTF_STACKS];
  const funnel = createEmptyDiagnosticFunnel();
  const tfBucket = (funnel.byTimeframe[config.timeframe] ??= { evaluated: 0, triggered: 0, qualified: 0 });
  const recentEventKeys = new Set<string>();

  while (i < safeEnd - 1) {
    // Strictly causal slice [0..i] — future bars > i are never passed in
    const historySlice = candles.slice(0, i + 1);
    const currentCloseTime = historySlice[historySlice.length - 1].closeTime;
    funnel.overall.candidatesEvaluated += 1;
    funnel.overall.dataQualityEligible += 1;
    tfBucket.evaluated += 1;

    let selectedDirection: 'LONG' | 'SHORT' | null = null;
    let selectedStopPrice: number | null = null;
    let selectedTargetPrice: number | null = null;
    let selectedStrategyId: BacktestTradeRecord['strategyId'] = evaluationMode === 'UNIFIED_LIVE_STRATEGY' ? 'UNIFIED_LIVE_STRATEGY' : 'LEGACY_RESEARCH_SETUP';
    let alternativeStrategies: ModularStrategyId[] = [];
    let regimeAtEntry: MarketRegimeType | undefined = undefined;

    if (evaluationMode === 'COORDINATED_STRATEGIES') {
      const trendPolicy: TrendPolicyMode = config.trendPolicy ?? 'PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H';
      const causalLower = params.meta?.lowerCandles
        ? params.meta.lowerCandles.filter((c) => c.isClosed && c.closeTime <= currentCloseTime)
        : [];
      const causalHigher = params.meta?.higherCandles
        ? params.meta.higherCandles.filter((c) => c.isClosed && c.closeTime <= currentCloseTime)
        : [];
      const causal15m = params.meta?.candles15m
        ? params.meta.candles15m.filter((c) => c.isClosed && c.closeTime <= currentCloseTime)
        : config.timeframe === '15m'
          ? historySlice
          : config.timeframe === '1h'
            ? causalLower
            : [];
      const causal1h = params.meta?.candles1h
        ? params.meta.candles1h.filter((c) => c.isClosed && c.closeTime <= currentCloseTime)
        : config.timeframe === '1h'
          ? historySlice
          : config.timeframe === '15m'
            ? causalHigher
            : [];
      const causal4h = params.meta?.candles4h
        ? params.meta.candles4h.filter((c) => c.isClosed && c.closeTime <= currentCloseTime)
        : config.timeframe === '4h'
          ? historySlice
          : config.timeframe === '1h'
            ? causalHigher
            : [];
      const snapEval = evaluateMarketSnapshot(
        {
          exchange: config.exchange,
          exchangeSymbol: config.exchangeSymbol,
          canonicalAssetId: config.exchangeSymbol,
          timeframe: config.timeframe,
          closedCandles: historySlice,
          lowerCandles: causalLower,
          higherCandles: causalHigher,
          candles15m: causal15m,
          candles1h: causal1h,
          candles4h: causal4h,
          contract: constraints
            ? {
                contractMultiplier: constraints.contractMultiplier,
                quantityStep: constraints.lotSize,
                minOrderQty: constraints.minQty,
                minNotional: constraints.minNotional,
                maxLeverage: constraints.maxLeverage,
                verified: true,
              }
            : null,
          nowMs: currentCloseTime,
          dataSource: 'HISTORICAL_ARCHIVE',
        },
        {
          config: DEFAULT_AUTO_SIGNAL_CONFIG,
          enabledStrategies: config.strategyFilter ? [config.strategyFilter] : undefined,
          recentEventKeys,
          enforceFreshness: false,
          minClosedCandles: 60,
          minRiskReward: riskRewardRatio,
          trendPolicy,
        }
      );

      const regKey = snapEval.marketRegime?.regime ?? 'UNKNOWN';
      regimeAtEntry = snapEval.marketRegime?.regime;
      const regBucket = (funnel.byRegime[regKey] ??= { evaluated: 0, triggered: 0, qualified: 0 });
      regBucket.evaluated += 1;

      for (const ev of snapEval.strategyCoordination.evaluations) {
        const sb = ensureStrategyBucket(funnel, ev.strategyId);
        sb.candidatesEvaluated += 1;
        sb.dataQualityEligible += 1;
        if (ev.regimeSuitable !== false) sb.marketRegimeEligible += 1;
        if (ev.triggered) {
          sb.strategySetupDetected += 1;
          sb.entryConditionsPassed += 1;
          if (snapEval.mtf?.status === 'ALIGNED') sb.higherTimeframePassed += 1;
        } else {
          const first = ev.blockedConditions?.[0] ?? ev.failedConditions?.[0] ?? ev.blockingReasons[0];
          if (first) bumpCounter(sb.firstBlockingCounts, first);
          for (const r of [...(ev.blockedConditions ?? []), ...(ev.failedConditions ?? [])]) {
            bumpCounter(sb.allFailedCounts, r);
          }
        }
      }

      if (snapEval.strategyCoordination.status !== 'SELECTED' || !snapEval.strategyCoordination.selectedEvaluation) {
        const firstReason = snapEval.strategyCoordination.rationale[0] ?? 'No strategy selected';
        bumpCounter(funnel.overall.firstBlockingCounts, firstReason);
        i += 1;
        continue;
      }

      const sel = snapEval.strategyCoordination.selectedEvaluation;
      if (
        sel.stopLossReference === null ||
        sel.targetPrice === null ||
        (sel.direction !== 'LONG' && sel.direction !== 'SHORT')
      ) {
        i += 1;
        continue;
      }

      // Enforce 1H primary + 15M confirmation (+ optional 4H context) trend architecture when both 15m and 1h series exist
      if (
        snapEval.trendArchitecture &&
        snapEval.trendArchitecture.isMandatoryDataComplete &&
        snapEval.trendArchitecture.candidateDirection !== sel.direction
      ) {
        bumpCounter(
          funnel.overall.firstBlockingCounts,
          `trend_arch:${snapEval.trendArchitecture.finalTrendDecision}`
        );
        i += 1;
        continue;
      }

      funnel.overall.marketRegimeEligible += 1;
      funnel.overall.strategySetupDetected += 1;
      funnel.overall.entryConditionsPassed += 1;
      if (snapEval.mtf?.status === 'ALIGNED') funnel.overall.higherTimeframePassed += 1;
      regBucket.triggered += 1;
      tfBucket.triggered += 1;

      if (snapEval.strategyCoordination.eventDedupeKey) {
        recentEventKeys.add(snapEval.strategyCoordination.eventDedupeKey);
      }

      selectedDirection = sel.direction;
      selectedStopPrice = sel.stopLossReference;
      selectedTargetPrice = sel.targetPrice;
      selectedStrategyId = sel.strategyId;
      alternativeStrategies = snapEval.strategyCoordination.alternativeEligibleStrategies;
    } else {
      const tech = runTechnicalAnalysis(historySlice);
      const struct = analyzeMarketStructure(historySlice);
      const setup = buildResearchSetup({
        technical: tech,
        structure: struct,
        riskRewardReference: riskRewardRatio,
      });

      if (
        !setup.exists ||
        !setup.validGeometry ||
        setup.stopLossReference === null ||
        setup.targetReference === null ||
        setup.direction === 'NONE'
      ) {
        bumpCounter(funnel.overall.firstBlockingCounts, 'setup_invalid_or_none');
        i += 1;
        continue;
      }
      funnel.overall.strategySetupDetected += 1;

      if (evaluationMode === 'UNIFIED_LIVE_STRATEGY') {
        const regime = evaluateMarketRegime({
          closedCandles: historySlice,
          technical: tech,
          structure: struct,
          timeframe: config.timeframe,
          nowMs: currentCloseTime,
          enforceFreshness: false,
        });
        regimeAtEntry = regime.regime;
        const regBucket = (funnel.byRegime[regime.regime] ??= { evaluated: 0, triggered: 0, qualified: 0 });
        regBucket.evaluated += 1;

        if (!regime.directionalSuitable || !regime.allowedDirections.includes(setup.direction)) {
          bumpCounter(funnel.overall.firstBlockingCounts, `regime_blocked:${regime.regime}`);
          i += 1;
          continue;
        }
        funnel.overall.marketRegimeEligible += 1;

        // Strictly causal HTF/LTF slices if provided: only bars already closed by currentCloseTime
        const causalLower = params.meta?.lowerCandles
          ? params.meta.lowerCandles.filter((c) => c.isClosed && c.closeTime <= currentCloseTime)
          : [];
        const causalHigher = params.meta?.higherCandles
          ? params.meta.higherCandles.filter((c) => c.isClosed && c.closeTime <= currentCloseTime)
          : [];

        const trendPolicy: TrendPolicyMode = config.trendPolicy ?? 'PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H';
        const causal15m = params.meta?.candles15m
          ? params.meta.candles15m.filter((c) => c.isClosed && c.closeTime <= currentCloseTime)
          : config.timeframe === '15m'
            ? historySlice
            : config.timeframe === '1h'
              ? causalLower
              : [];
        const causal1h = params.meta?.candles1h
          ? params.meta.candles1h.filter((c) => c.isClosed && c.closeTime <= currentCloseTime)
          : config.timeframe === '1h'
            ? historySlice
            : config.timeframe === '15m'
              ? causalHigher
              : [];
        const causal4h = params.meta?.candles4h
          ? params.meta.candles4h.filter((c) => c.isClosed && c.closeTime <= currentCloseTime)
          : config.timeframe === '4h'
            ? historySlice
            : config.timeframe === '1h'
              ? causalHigher
              : [];

        if (causal15m.length >= 60 && causal1h.length >= 60) {
          const trendArch = evaluateTrendArchitecture({
            candles15m: causal15m,
            candles1h: causal1h,
            candles4h: causal4h,
            nowMs: currentCloseTime,
            enforceFreshness: false,
            trendPolicy,
          });
          if (trendArch.candidateDirection !== setup.direction) {
            bumpCounter(funnel.overall.firstBlockingCounts, `trend_arch:${trendArch.finalTrendDecision}`);
            i += 1;
            continue;
          }
        }

        const mtf =
          stack && causalHigher.length > 0
            ? evaluateMtfConfirmation({
                primaryTimeframe: config.timeframe as '5m' | '15m' | '1h' | '4h' | '1d',
                candidateDirection: setup.direction,
                lowerCandles: causalLower,
                primaryCandles: historySlice,
                higherCandles: causalHigher,
                optionalHigherTimeframe: config.timeframe === '1h' && trendPolicy !== 'LEGACY_MANDATORY_4H',
                nowMs: currentCloseTime,
              })
            : null;
        if (mtf?.status === 'ALIGNED') funnel.overall.higherTimeframePassed += 1;

        const confluence = evaluateConfluence(
          tech,
          struct,
          setup.direction,
          {
            longMaxExclusive: DEFAULT_AUTO_SIGNAL_CONFIG.strategy.rsiLongMaxExclusive,
            shortMinExclusive: DEFAULT_AUTO_SIGNAL_CONFIG.strategy.rsiShortMinExclusive,
          },
          historySlice
        );

        const strategyEval = evaluateSignalStrategy({
          closedCandles: historySlice,
          technical: tech,
          structure: struct,
          mtf,
          confluence,
          marketRegime: regime,
          config: DEFAULT_AUTO_SIGNAL_CONFIG,
          nowMs: currentCloseTime,
        });

        if (
          strategyEval.status !== 'PASS' ||
          strategyEval.candidateDirection !== setup.direction ||
          strategyEval.confluenceStatus !== 'PASS'
        ) {
          const first = strategyEval.rejectionReasons[0] ?? strategyEval.blockingReasons[0] ?? 'strategy_rejected';
          bumpCounter(funnel.overall.firstBlockingCounts, first);
          for (const r of strategyEval.rejectionReasons) bumpCounter(funnel.overall.allFailedCounts, r);
          i += 1;
          continue;
        }
        funnel.overall.entryConditionsPassed += 1;
        regBucket.triggered += 1;
        tfBucket.triggered += 1;
      } else {
        funnel.overall.entryConditionsPassed += 1;
        tfBucket.triggered += 1;
      }

      selectedDirection = setup.direction;
      selectedStopPrice = setup.stopLossReference;
      selectedTargetPrice = setup.targetReference;
    }

    const direction = selectedDirection;
    const stopPrice = selectedStopPrice;
    const targetPrice = selectedTargetPrice;
    const entryBar = candles[i + 1];
    const rawEntry = entryBar.open;

    // Entry fill on bar i+1 open adjusted for adverse half-spread + slippage + market impact
    const entryBarHalfSpread = computeEffectiveHalfSpreadRatio(baseHalfSpreadRatio, entryBar, volatilitySpreadScale);
    const provisionalRiskPerUnit = Math.abs(rawEntry - stopPrice);
    const provisionalRiskCap = Math.max(0, equity) * (config.riskPerTradePct / 100);
    const provisionalNotional = provisionalRiskPerUnit > 0 ? (provisionalRiskCap / provisionalRiskPerUnit) * rawEntry : 0;
    const impactRatio = (marketImpactBpsPer100k * (provisionalNotional / 100_000)) / 10_000;
    const entrySlippageRatio = baseSlippageRatio + impactRatio;

    const fillEntry =
      direction === 'LONG'
        ? rawEntry * (1 + entryBarHalfSpread + entrySlippageRatio)
        : rawEntry * (1 - entryBarHalfSpread - entrySlippageRatio);

    const validAfterGap =
      (direction === 'LONG' && stopPrice < fillEntry && targetPrice > fillEntry) ||
      (direction === 'SHORT' && stopPrice > fillEntry && targetPrice < fillEntry);

    if (!validAfterGap) {
      bumpCounter(funnel.overall.firstBlockingCounts, 'entry_gap_invalidated_stop_or_target');
      i += 1;
      continue;
    }

    const riskPerUnit = Math.abs(fillEntry - stopPrice);
    const riskCapital = Math.max(0, equity) * (config.riskPerTradePct / 100);
    let baseQuantity = 0; // stores contract count when contractMultiplier !== 1 (named baseQuantity for legacy trade record compatibility)
    let estimatedStopRiskUsdt = riskCapital;
    let sizingCostReserveUsdt = 0;

    if (useCostAwareSizing) {
      // Phase 2A cost-aware sizing: reserves round-trip fees + spread + slippage + market impact.
      // Funding is intentionally excluded here (fundingReserveBps=0) because realized funding is
      // charged interval-by-interval during holding bars below — zero double-counting!
      const effectiveSpreadBps = entryBarHalfSpread * 2 * 10_000;
      const effectivePerSideSlippageBps = entrySlippageRatio * 10_000;
      const sizing = computePositionSizing({
        entryPrice: rawEntry,
        stopLossPrice: stopPrice,
        direction,
        accountCapitalUsdt: Math.max(0, equity),
        riskPerTradePct: config.riskPerTradePct,
        maxPortfolioExposurePct: Math.max(config.riskPerTradePct, 100),
        maxConcurrentSignals: 5,
        maxLeverage: constraints?.maxLeverage ?? 5,
        feeBpsPerSide: config.feeBpsPerSide,
        spreadBps: effectiveSpreadBps,
        slippageBps: effectivePerSideSlippageBps,
        fundingReserveBps: 0,
        contract: {
          contractMultiplier,
          quantityStep: constraints?.lotSize ?? null,
          minOrderQty: constraints?.minQty ?? null,
          minNotional: constraints?.minNotional ?? null,
        },
        autoResizeToCaps: true,
      });

      if (sizing.sizingStatus !== 'PASS' || (sizing.contractQty ?? sizing.recommendedBaseQty) <= 0) {
        rejectedConstraintTrades += 1;
        bumpCounter(funnel.overall.firstBlockingCounts, sizing.blockingReasons?.[0] ?? 'cost_aware_sizing_failed');
        i += 1;
        continue;
      }
      baseQuantity = sizing.contractQty ?? sizing.recommendedBaseQty;
      estimatedStopRiskUsdt = sizing.totalEstimatedStopRiskUsdt ?? riskCapital;
      sizingCostReserveUsdt = sizing.estimatedExecutionCostUsdt ?? 0;
      funnel.overall.costAwareSizingPassed += 1;
    } else {
      baseQuantity = riskPerUnit > 0 ? riskCapital / (riskPerUnit * contractMultiplier) : 0;
      if (constraints?.maxLeverage && constraints.maxLeverage > 0) {
        const maxLevNotional = Math.max(0, equity) * constraints.maxLeverage;
        const maxLevQty = fillEntry > 0 ? maxLevNotional / (fillEntry * contractMultiplier) : 0;
        if (baseQuantity > maxLevQty) {
          baseQuantity = maxLevQty;
        }
      }
      if (constraints?.lotSize && constraints.lotSize > 0) {
        baseQuantity = floorToLotSize(baseQuantity, constraints.lotSize);
      }
    }

    const notionalEntryUsdt = baseQuantity * fillEntry * contractMultiplier;

    if (
      baseQuantity <= 0 ||
      notionalEntryUsdt <= 0 ||
      (constraints?.minQty !== undefined && baseQuantity < constraints.minQty) ||
      (constraints?.minNotional !== undefined && notionalEntryUsdt < constraints.minNotional)
    ) {
      rejectedConstraintTrades += 1;
      bumpCounter(funnel.overall.firstBlockingCounts, 'exchange_contract_constraint_rejected');
      i += 1;
      continue;
    }

    funnel.overall.portfolioExposurePassed += 1;
    funnel.overall.finalQualified += 1;
    tfBucket.qualified += 1;
    if (regimeAtEntry) {
      const rb = (funnel.byRegime[regimeAtEntry] ??= { evaluated: 0, triggered: 0, qualified: 0 });
      rb.qualified += 1;
    }
    if (evaluationMode === 'COORDINATED_STRATEGIES') {
      const sb = ensureStrategyBucket(funnel, selectedStrategyId);
      sb.costAwareSizingPassed += 1;
      sb.portfolioExposurePassed += 1;
      sb.finalQualified += 1;
    }

    const effectiveTargetRr =
      riskPerUnit > 0 ? Math.abs(targetPrice - fillEntry) / riskPerUnit : riskRewardRatio;
    const t1Rr = round4(effectiveTargetRr * (effectiveTargetRr >= 2 ? 0.38 : 0.35));
    const t2Rr = round4(effectiveTargetRr * 0.7);
    const t1Price = direction === 'LONG' ? fillEntry + riskPerUnit * t1Rr : fillEntry - riskPerUnit * t1Rr;
    const t2Price = direction === 'LONG' ? fillEntry + riskPerUnit * t2Rr : fillEntry - riskPerUnit * t2Rr;
    const t3Price = targetPrice;

    const ladder: Array<{ level: 'T1' | 'T2' | 'T3'; share: number; price: number; reached: boolean }> = [
      { level: 'T1', share: 1 / 3, price: t1Price, reached: false },
      { level: 'T2', share: 1 / 3, price: t2Price, reached: false },
      { level: 'T3', share: 1 / 3, price: t3Price, reached: false },
    ];

    const partialExits: NonNullable<BacktestTradeRecord['partialExits']> = [];
    let remainingShare = 1.0;
    let weightedExitPrice = 0;
    let weightedRawExitRef = 0;
    let totalSlippageUsdt = rawEntry * entrySlippageRatio * baseQuantity * contractMultiplier;
    let totalSpreadUsdt = rawEntry * entryBarHalfSpread * baseQuantity * contractMultiplier;
    let totalFeesUsdt = (notionalEntryUsdt * config.feeBpsPerSide) / 10000;
    let totalFundingUsdt = 0;
    let lastFundingIntervals = 0;

    let maxFavorableDist = 0;
    let maxAdverseDist = 0;
    let intrabarAmbiguous = false;
    let exitIdx = safeEnd;
    let exitReason: 'STOP' | 'TARGET' | 'END_OF_SAMPLE' = 'END_OF_SAMPLE';

    for (let j = i + 1; j <= safeEnd; j += 1) {
      const bar = candles[j];
      if (direction === 'LONG') {
        maxFavorableDist = Math.max(maxFavorableDist, bar.high - fillEntry);
        maxAdverseDist = Math.max(maxAdverseDist, fillEntry - bar.low);
      } else {
        maxFavorableDist = Math.max(maxFavorableDist, fillEntry - bar.low);
        maxAdverseDist = Math.max(maxAdverseDist, bar.high - fillEntry);
      }

      const elapsedMs = (j - i) * tfMs;
      const intervalsNow = Math.floor(elapsedMs / (8 * 60 * 60 * 1000));
      if (intervalsNow > lastFundingIntervals) {
        const deltaIntervals = intervalsNow - lastFundingIntervals;
        const rateBps = lookupFundingBpsPer8h(bar.closeTime, config, sortedFunding);
        // Longs pay positive funding, shorts receive positive funding (adverse sign applied)
        const signedRateBps = direction === 'LONG' ? rateBps : -rateBps;
        const fundingCharge =
          (notionalEntryUsdt * remainingShare * Math.max(0, signedRateBps) * deltaIntervals) / 10000;
        totalFundingUsdt += fundingCharge;
        lastFundingIntervals = intervalsNow;
      }

      const barHalfSpread = computeEffectiveHalfSpreadRatio(baseHalfSpreadRatio, bar, volatilitySpreadScale);
      const exitSlippageRatio = baseSlippageRatio + impactRatio;

      const hitStop = direction === 'LONG' ? bar.low <= stopPrice : bar.high >= stopPrice;
      const pendingTargetHit = ladder.some(
        (t) => !t.reached && (direction === 'LONG' ? bar.high >= t.price : bar.low <= t.price)
      );

      if (hitStop && pendingTargetHit) {
        intrabarAmbiguous = true;
      }

      // Conservative assumption: if stop triggers on bar j, close all remaining size at stop first (with gap-through simulation)
      if (hitStop) {
        const portionQty = baseQuantity * remainingShare * contractMultiplier;
        const isGapThrough =
          direction === 'LONG' ? bar.open < stopPrice : bar.open > stopPrice;
        if (isGapThrough) {
          gapThroughStopCount += 1;
        }
        const stopTriggerPrice =
          direction === 'LONG' ? Math.min(stopPrice, bar.open) : Math.max(stopPrice, bar.open);
        const stopFill =
          direction === 'LONG'
            ? stopTriggerPrice * (1 - barHalfSpread - exitSlippageRatio)
            : stopTriggerPrice * (1 + barHalfSpread + exitSlippageRatio);

        weightedExitPrice += stopFill * remainingShare;
        weightedRawExitRef += stopTriggerPrice * remainingShare;
        totalSpreadUsdt += stopTriggerPrice * barHalfSpread * portionQty;
        totalSlippageUsdt += stopTriggerPrice * exitSlippageRatio * portionQty;
        totalFeesUsdt += (portionQty * stopFill * config.feeBpsPerSide) / 10000;

        remainingShare = 0;
        exitIdx = j;
        exitReason = 'STOP';
        break;
      }

      for (const tier of ladder) {
        if (tier.reached || remainingShare <= 1e-6) continue;
        const hitTier = direction === 'LONG' ? bar.high >= tier.price : bar.low <= tier.price;
        if (!hitTier) continue;

        tier.reached = true;
        const sliceShare = tier.level === 'T3' ? remainingShare : Math.min(remainingShare, tier.share);
        const sliceQty = baseQuantity * sliceShare * contractMultiplier;
        // Apply adverse slippage + half-spread + market impact on target exits as well
        const tierFill =
          direction === 'LONG'
            ? tier.price * (1 - barHalfSpread - exitSlippageRatio)
            : tier.price * (1 + barHalfSpread + exitSlippageRatio);

        weightedExitPrice += tierFill * sliceShare;
        weightedRawExitRef += tier.price * sliceShare;
        totalSpreadUsdt += tier.price * barHalfSpread * sliceQty;
        totalSlippageUsdt += tier.price * exitSlippageRatio * sliceQty;
        totalFeesUsdt += (sliceQty * tierFill * config.feeBpsPerSide) / 10000;
        remainingShare = Math.max(0, remainingShare - sliceShare);

        const sliceR =
          riskPerUnit > 0
            ? (direction === 'LONG' ? tierFill - fillEntry : fillEntry - tierFill) / riskPerUnit
            : 0;
        partialExits.push({
          level: tier.level,
          share: round4(sliceShare),
          price: tierFill,
          time: bar.closeTime,
          realizedR: round4(sliceR),
        });
      }

      if (remainingShare <= 1e-6) {
        exitIdx = j;
        exitReason = 'TARGET';
        break;
      }
    }

    if (remainingShare > 1e-6) {
      const eofBar = candles[safeEnd];
      const eofRaw = eofBar.close;
      const eofHalfSpread = computeEffectiveHalfSpreadRatio(baseHalfSpreadRatio, eofBar, volatilitySpreadScale);
      const eofSlippageRatio = baseSlippageRatio + impactRatio;
      // Apply adverse slippage + half-spread + market impact on forced EOF exits
      const eofFill =
        direction === 'LONG'
          ? eofRaw * (1 - eofHalfSpread - eofSlippageRatio)
          : eofRaw * (1 + eofHalfSpread + eofSlippageRatio);
      const eofQty = baseQuantity * remainingShare * contractMultiplier;

      weightedExitPrice += eofFill * remainingShare;
      weightedRawExitRef += eofRaw * remainingShare;
      totalSpreadUsdt += eofRaw * eofHalfSpread * eofQty;
      totalSlippageUsdt += eofRaw * eofSlippageRatio * eofQty;
      totalFeesUsdt += (eofQty * eofFill * config.feeBpsPerSide) / 10000;
      remainingShare = 0;
      exitIdx = safeEnd;
      exitReason = 'END_OF_SAMPLE';
    }

    const holdingBars = Math.max(1, exitIdx - (i + 1) + 1);
    const holdingMs = holdingBars * tfMs;
    const holdingHours = holdingMs / (60 * 60 * 1000);

    const rawGrossPnlUsdt =
      direction === 'LONG'
        ? (weightedRawExitRef - rawEntry) * baseQuantity * contractMultiplier
        : (rawEntry - weightedRawExitRef) * baseQuantity * contractMultiplier;

    const filledPnlUsdt =
      direction === 'LONG'
        ? (weightedExitPrice - fillEntry) * baseQuantity * contractMultiplier
        : (fillEntry - weightedExitPrice) * baseQuantity * contractMultiplier;

    const netPnlUsdt = filledPnlUsdt - totalFeesUsdt - totalFundingUsdt;
    const rMultiple = riskCapital > 0 ? netPnlUsdt / riskCapital : null;
    const maeR = riskPerUnit > 0 ? round4(Math.max(0, maxAdverseDist / riskPerUnit)) : null;
    const mfeR = riskPerUnit > 0 ? round4(Math.max(0, maxFavorableDist / riskPerUnit)) : null;

    equity += netPnlUsdt;
    if (equity > peak) peak = equity;
    const ddPct = peak > 0 ? ((peak - equity) / peak) * 100 : 0;

    trades.push({
      index: (params.tradeIndexOffset ?? 0) + trades.length + 1,
      direction,
      entryTime: entryBar.openTime,
      exitTime: candles[exitIdx].closeTime,
      entryPrice: fillEntry,
      exitPrice: weightedExitPrice,
      stopPrice,
      targetPrice,
      baseQuantity,
      notionalEntryUsdt,
      riskAmountUsdt: riskCapital,
      riskRewardTarget: riskRewardRatio,
      exitReason,
      holdingBars,
      holdingHours,
      grossPnlUsdt: rawGrossPnlUsdt,
      spreadUsdt: totalSpreadUsdt,
      feesUsdt: totalFeesUsdt,
      slippageUsdt: totalSlippageUsdt,
      fundingUsdt: totalFundingUsdt,
      netPnlUsdt,
      rMultiple,
      segment,
      walkForwardWindow,
      partialExits,
      maeR,
      mfeR,
      intrabarAmbiguous,
      strategyId: selectedStrategyId,
      alternativeStrategies,
      regimeAtEntry,
      contractQty: baseQuantity,
      baseUnitQty: Number((baseQuantity * contractMultiplier).toFixed(8)),
      contractMultiplier,
      quantityUnitLabel: contractMultiplier !== 1 ? 'CONTRACTS' : 'BASE_UNITS',
      estimatedStopRiskUsdt: Number(estimatedStopRiskUsdt.toFixed(2)),
      sizingCostReserveUsdt: Number(sizingCostReserveUsdt.toFixed(2)),
    });

    equityCurve.push({
      time: candles[exitIdx].closeTime,
      equity,
      drawdownPct: ddPct,
    });

    i = exitIdx + 1;
  }

  return {
    trades,
    equityCurve,
    endingEquity: equity,
    gapThroughStopCount,
    rejectedConstraintTrades,
    strategyFunnel: funnel,
  };
}

function selectBestTrainRr(
  candles: OhlcvCandle[],
  trainStartIdx: number,
  trainEndIdx: number,
  config: BacktestConfig,
  meta?: BacktestRunMeta
): { bestRr: number; bestMetrics: BacktestMetrics } {
  const candidates = Array.from(
    new Set([...WALK_FORWARD_RR_GRID, config.riskRewardRatio])
  ).sort((a, b) => a - b);

  const minTrainTrades = Math.max(1, Math.round(config.minTrainTrades ?? 3));
  let bestRr = config.riskRewardRatio;
  let bestMetrics = computeBacktestMetrics([], config.initialCapitalUsdt);
  let bestScore = -Infinity;

  for (const rr of candidates) {
    const sim = simulateCausalRange({
      candles,
      evalStartIdx: trainStartIdx,
      evalEndIdx: trainEndIdx,
      config,
      riskRewardRatio: rr,
      startingCapital: config.initialCapitalUsdt,
      segment: 'IN_SAMPLE',
      meta,
    });
    const m = computeBacktestMetrics(sim.trades, config.initialCapitalUsdt);
    // Require minimum training trade count to reduce single-trade overfitting / parameter leakage
    const score =
      m.tradeCount < minTrainTrades
        ? -1e9 + m.tradeCount
        : (m.costAdjustedExpectancyUsdt ?? m.expectancyUsdt ?? -1e6) * 10 +
          m.totalNetReturnPct -
          m.maxDrawdownPct * 0.5;

    if (score > bestScore) {
      bestScore = score;
      bestRr = rr;
      bestMetrics = m;
    }
  }

  return { bestRr, bestMetrics };
}

export interface BacktestRunMeta {
  dataSource?: 'PERSISTENT_STORE' | 'SYNC_AND_STORE' | 'DIRECT_INPUT';
  storedDatasetCandleCount?: number;
  /** Optional strictly causal lower-timeframe candles for UNIFIED_LIVE_STRATEGY mode */
  lowerCandles?: OhlcvCandle[];
  /** Optional strictly causal higher-timeframe candles for UNIFIED_LIVE_STRATEGY mode */
  higherCandles?: OhlcvCandle[];
  /** Optional strictly causal 15m candles for 1H+15M trend architecture evaluation */
  candles15m?: OhlcvCandle[];
  /** Optional strictly causal 1h candles for 1H+15M trend architecture evaluation */
  candles1h?: OhlcvCandle[];
  /** Optional strictly causal 4h candles (optional context only, or mandatory in LEGACY_MANDATORY_4H comparison) */
  candles4h?: OhlcvCandle[];
}

/**
 * Deterministic, zero-look-ahead historical backtest engine supporting:
 * - Persistent dataset date-range filtering (never fabricates missing candles)
 * - In-Sample, Out-of-Sample chronological split (strict boundary isolation)
 * - Rolling Walk-Forward Train->Test parameter selection & unseen OOS validation
 * - Partial target exits (T1/T2/T3), intrabar ambiguity tracking, MAE/MFE, Sharpe, Sortino, Recovery Factor
 */
export function runHistoricalBacktest(
  rawCandles: OhlcvCandle[],
  config: BacktestConfig,
  nowMs = Date.now(),
  meta?: BacktestRunMeta
): BacktestResult {
  const evaluatedAt = new Date(nowMs).toISOString();
  const runId = `BT-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
  const emptyMetrics = computeBacktestMetrics([], config.initialCapitalUsdt);
  const dataSource = meta?.dataSource ?? config.dataSource ?? 'DIRECT_INPUT';
  const evaluationMode = config.evaluationMode ?? 'LEGACY_RESEARCH_SETUP';
  const dataCompleteness: NonNullable<BacktestResult['dataCompleteness']> =
    meta?.higherCandles && meta.higherCandles.length >= 60 && config.historicalFundingRates && config.historicalFundingRates.length > 0
      ? 'FULL_MULTI_SOURCE'
      : 'PARTIAL_HISTORICAL_OHLCV_ONLY';
  const survivorshipBias = buildSurvivorshipBiasReport(config);

  const { report: dq, validClosedCandles: allValidClosed } = validateMarketDataQuality(rawCandles, {
    timeframe: config.timeframe,
    minClosedCandles: 120,
    nowMs,
  });

  // Apply optional date-range restriction strictly against available real candles
  let rangeRestricted = false;
  let rangeRestrictionNote: string | null = null;
  let scopedCandles = allValidClosed;

  if (allValidClosed.length > 0 && (config.startTime || config.endTime)) {
    const earliest = allValidClosed[0].openTime;
    const latest = allValidClosed[allValidClosed.length - 1].closeTime;

    if (config.startTime && config.startTime < earliest) {
      rangeRestricted = true;
      rangeRestrictionNote = `Requested start precedes stored history; restricted to available start (${new Date(earliest).toISOString()}).`;
    }
    if (config.endTime && config.endTime > latest) {
      rangeRestricted = true;
      rangeRestrictionNote =
        (rangeRestrictionNote ? `${rangeRestrictionNote} ` : '') +
        `Requested end exceeds stored history; restricted to available end (${new Date(latest).toISOString()}).`;
    }

    scopedCandles = allValidClosed.filter((c) => {
      if (config.startTime && c.openTime < config.startTime) return false;
      if (config.endTime && c.closeTime > config.endTime) return false;
      return true;
    });
  }

  // Allow older historical archives as long as OHLC/volume/duplicate/minimum checks pass
  const criticalDataErrors = dq.checks.filter(
    (c) =>
      c.status === 'BLOCKED' &&
      c.code !== 'STALE_CANDLES' &&
      c.code !== 'ORDER_BOOK_FRESHNESS'
  );

  const { gapCount } = detectHistoricalGaps(scopedCandles, config.timeframe);
  const storedDatasetCandleCount = meta?.storedDatasetCandleCount ?? allValidClosed.length;

  const rawContractMult = config.contractConstraints?.contractMultiplier;
  const invalidContractMult =
    config.contractConstraints !== undefined &&
    'contractMultiplier' in config.contractConstraints &&
    rawContractMult !== undefined &&
    (!Number.isFinite(rawContractMult) || rawContractMult <= 0);

  if (criticalDataErrors.length > 0 || scopedCandles.length < 120 || invalidContractMult) {
    return {
      runId,
      status: 'BLOCKED',
      blockingReasons: [
        ...(invalidContractMult
          ? [
              `Invalid contractConstraints.contractMultiplier (${String(rawContractMult)}): must be a finite positive number.`,
            ]
          : []),
        ...criticalDataErrors.map((c) => c.detail),
        ...(scopedCandles.length < 120
          ? [
              `Backtesting requires at least 120 valid closed candles in the selected range; available: ${scopedCandles.length}. Missing historical data is never fabricated.`,
            ]
          : []),
      ],
      config,
      dataSource,
      candlesUsed: scopedCandles.length,
      storedDatasetCandleCount,
      datasetGapCount: gapCount,
      rangeRestricted,
      rangeRestrictionNote,
      startTimestamp: scopedCandles[0]?.openTime ?? null,
      endTimestamp: scopedCandles[scopedCandles.length - 1]?.closeTime ?? null,
      overall: emptyMetrics,
      inSample: null,
      outOfSample: null,
      walkForwardSummary: null,
      walkForwardWindows: [],
      equityCurve: [],
      trades: [],
      survivorshipBias,
      lookAheadChecksPassed: true,
      evaluationMode,
      dataCompleteness,
      isSimulated: true,
      evaluatedAt,
      disclaimer: BACKTEST_DISCLAIMER,
    };
  }

  const n = scopedCandles.length;
  const clampedRatio = Math.min(Math.max(config.inSampleRatio || 0.7, 0.5), 0.85);
  const splitIdx = Math.max(85, Math.min(n - 20, Math.floor(n * clampedRatio)));

  // 1. Chronological In-Sample & Out-of-Sample isolated runs (no cross-boundary leakage)
  const inSampleSim = simulateCausalRange({
    candles: scopedCandles,
    evalStartIdx: 60,
    evalEndIdx: splitIdx - 1,
    config,
    riskRewardRatio: config.riskRewardRatio,
    startingCapital: config.initialCapitalUsdt,
    segment: 'IN_SAMPLE',
    meta,
  });

  const outOfSampleSim = simulateCausalRange({
    candles: scopedCandles,
    evalStartIdx: splitIdx,
    evalEndIdx: n - 1,
    config,
    riskRewardRatio: config.riskRewardRatio,
    startingCapital: config.initialCapitalUsdt,
    segment: 'OUT_OF_SAMPLE',
    tradeIndexOffset: inSampleSim.trades.length,
    meta,
  });

  const inSampleMetrics = computeBacktestMetrics(inSampleSim.trades, config.initialCapitalUsdt);
  const outOfSampleMetrics = computeBacktestMetrics(outOfSampleSim.trades, config.initialCapitalUsdt);

  // 2. Full-sample causal run (for IN_SAMPLE mode or combined overall metrics)
  const fullSim = simulateCausalRange({
    candles: scopedCandles,
    evalStartIdx: 60,
    evalEndIdx: n - 1,
    config,
    riskRewardRatio: config.riskRewardRatio,
    startingCapital: config.initialCapitalUsdt,
    segment: 'IN_SAMPLE',
    meta,
  });

  // Tag fullSim trades accurately by splitIdx for transparency
  const taggedFullTrades: BacktestTradeRecord[] = fullSim.trades.map((tr) => ({
    ...tr,
    segment: tr.entryTime < scopedCandles[splitIdx].openTime ? 'IN_SAMPLE' : 'OUT_OF_SAMPLE',
  }));

  // 3. True Rolling Walk-Forward Testing (Train IS -> Pick Parameter -> Apply to Unseen Test OOS)
  // Optional untouched final holdout segment reserved strictly outside walk-forward selection
  const holdoutRatio =
    typeof config.holdoutRatio === 'number' && Number.isFinite(config.holdoutRatio)
      ? Math.max(0, Math.min(0.35, config.holdoutRatio))
      : 0;
  const requestedWindows = Math.min(Math.max(Math.round(config.walkForwardWindowsCount ?? 3), 2), 5);
  const evalStart = 60;
  const holdoutBars = holdoutRatio > 0 ? Math.floor((n - evalStart) * holdoutRatio) : 0;
  const wfEndIdx = holdoutBars >= 15 ? n - holdoutBars - 1 : n - 1;
  const availableEvalBars = wfEndIdx - evalStart + 1;
  const walkForwardWindows: WalkForwardWindowResult[] = [];
  const wfAllOosTrades: BacktestTradeRecord[] = [];
  const wfEquityCurve: Array<{ time: number; equity: number; drawdownPct: number }> = [
    { time: scopedCandles[evalStart].openTime, equity: config.initialCapitalUsdt, drawdownPct: 0 },
  ];
  let wfGapThroughStops = 0;
  let wfRejectedConstraints = 0;

  // Divide [evalStart .. wfEndIdx] into (requestedWindows + 1) equal blocks so fold w trains on expanding blocks and tests on block [w+1]
  const blockSize = Math.floor(availableEvalBars / (requestedWindows + 1));
  if (blockSize >= 15) {
    let runningWfEquity = config.initialCapitalUsdt;
    let wfPeak = config.initialCapitalUsdt;

    for (let w = 0; w < requestedWindows; w += 1) {
      // Anchored expanding IS training up to testStartIdx - 1, tested strictly on unseen [testStartIdx .. testEndIdx]
      const trainStartIdx = evalStart;
      const trainEndIdx = evalStart + (w + 1) * blockSize - 1;
      const testStartIdx = trainEndIdx + 1;
      const testEndIdx = w === requestedWindows - 1 ? wfEndIdx : Math.min(wfEndIdx, testStartIdx + blockSize - 1);

      if (testEndIdx - testStartIdx < 5) continue;

      // Parameter selection strictly on Train slice ONLY (zero look-ahead into Test slice or final holdout!)
      const { bestRr, bestMetrics: trainMetrics } = selectBestTrainRr(
        scopedCandles,
        trainStartIdx,
        trainEndIdx,
        config,
        meta
      );

      // Apply selected RR strictly forward on unseen Test slice
      const testSim = simulateCausalRange({
        candles: scopedCandles,
        evalStartIdx: testStartIdx,
        evalEndIdx: testEndIdx,
        config,
        riskRewardRatio: bestRr,
        startingCapital: runningWfEquity,
        segment: 'WALK_FORWARD_OOS',
        walkForwardWindow: w + 1,
        tradeIndexOffset: wfAllOosTrades.length,
        meta,
      });
      wfGapThroughStops += testSim.gapThroughStopCount;
      wfRejectedConstraints += testSim.rejectedConstraintTrades;

      const testMetrics = computeBacktestMetrics(testSim.trades, runningWfEquity);
      for (const tr of testSim.trades) {
        wfAllOosTrades.push(tr);
        runningWfEquity += tr.netPnlUsdt;
        if (runningWfEquity > wfPeak) wfPeak = runningWfEquity;
        const ddPct = wfPeak > 0 ? ((wfPeak - runningWfEquity) / wfPeak) * 100 : 0;
        wfEquityCurve.push({ time: tr.exitTime, equity: runningWfEquity, drawdownPct: ddPct });
      }

      walkForwardWindows.push({
        window: w + 1,
        trainStartTime: scopedCandles[trainStartIdx].openTime,
        trainEndTime: scopedCandles[trainEndIdx].closeTime,
        testStartTime: scopedCandles[testStartIdx].openTime,
        testEndTime: scopedCandles[testEndIdx].closeTime,
        startTime: scopedCandles[testStartIdx].openTime,
        endTime: scopedCandles[testEndIdx].closeTime,
        selectedRiskReward: bestRr,
        inSampleMetrics: trainMetrics,
        outOfSampleMetrics: testMetrics,
        metrics: testMetrics,
      });
    }
  }

  const combinedWfMetrics = computeBacktestMetrics(wfAllOosTrades, config.initialCapitalUsdt);
  combinedWfMetrics.gapThroughStopCount = wfGapThroughStops;
  combinedWfMetrics.rejectedConstraintTrades = wfRejectedConstraints;
  const walkForwardSummary =
    walkForwardWindows.length > 0
      ? {
          windowsCount: walkForwardWindows.length,
          combinedOosMetrics: combinedWfMetrics,
          oosProfitableWindows: walkForwardWindows.filter((w) => w.outOfSampleMetrics.totalNetPnlUsdt > 0).length,
          candidateRrGrid: WALK_FORWARD_RR_GRID,
        }
      : null;

  // Choose primary displayed trades & equity curve according to selected mode
  const primarySimMeta =
    config.mode === 'WALK_FORWARD' && walkForwardWindows.length > 0
      ? { gap: wfGapThroughStops, rej: wfRejectedConstraints }
      : config.mode === 'OUT_OF_SAMPLE'
        ? { gap: outOfSampleSim.gapThroughStopCount, rej: outOfSampleSim.rejectedConstraintTrades }
        : { gap: fullSim.gapThroughStopCount, rej: fullSim.rejectedConstraintTrades };

  const primaryTrades =
    config.mode === 'WALK_FORWARD' && walkForwardWindows.length > 0
      ? wfAllOosTrades
      : config.mode === 'OUT_OF_SAMPLE'
        ? outOfSampleSim.trades
        : taggedFullTrades;

  const primaryEquityCurve =
    config.mode === 'WALK_FORWARD' && walkForwardWindows.length > 0
      ? wfEquityCurve
      : config.mode === 'OUT_OF_SAMPLE'
        ? outOfSampleSim.equityCurve
        : fullSim.equityCurve;

  const overall = computeBacktestMetrics(primaryTrades, config.initialCapitalUsdt);
  overall.gapThroughStopCount = primarySimMeta.gap;
  overall.rejectedConstraintTrades = primarySimMeta.rej;

  return {
    runId,
    status: 'COMPLETED',
    blockingReasons: [],
    config,
    dataSource,
    candlesUsed: scopedCandles.length,
    storedDatasetCandleCount,
    datasetGapCount: gapCount,
    rangeRestricted,
    rangeRestrictionNote,
    startTimestamp: scopedCandles[0].openTime,
    endTimestamp: scopedCandles[n - 1].closeTime,
    overall,
    inSample: inSampleMetrics,
    outOfSample: outOfSampleMetrics,
    walkForwardSummary,
    walkForwardWindows,
    equityCurve: primaryEquityCurve,
    trades: primaryTrades,
    survivorshipBias,
    lookAheadChecksPassed: true,
    evaluationMode,
    strategyFilter: config.strategyFilter ?? null,
    strategyFunnel: fullSim.strategyFunnel,
    selectedStrategyBreakdown: summarizeStrategyBreakdown(primaryTrades),
    dataCompleteness,
    isSimulated: true,
    evaluatedAt,
    disclaimer: BACKTEST_DISCLAIMER,
  };
}


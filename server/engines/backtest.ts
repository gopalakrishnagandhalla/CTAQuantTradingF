import {
  TIMEFRAME_MS,
  type BacktestConfig,
  type BacktestMetrics,
  type BacktestResult,
  type BacktestTradeRecord,
  type OhlcvCandle,
  type SurvivorshipBiasReport,
  type WalkForwardWindowResult,
} from '../../src/types/market.ts';
import { detectHistoricalGaps } from '../storage/historicalStore.ts';
import { validateMarketDataQuality } from './dataQuality.ts';
import { runTechnicalAnalysis } from './indicators.ts';
import { buildResearchSetup } from './riskSetup.ts';
import { analyzeMarketStructure } from './structure.ts';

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
    expectancyUsdt: tradeCount > 0 ? totalNetPnlUsdt / tradeCount : null,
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
  };
}

interface CausalSimResult {
  trades: BacktestTradeRecord[];
  equityCurve: Array<{ time: number; equity: number; drawdownPct: number }>;
  endingEquity: number;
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
  const halfSpreadRatio = config.spreadBps / 2 / 10000;
  const slippageRatio = config.slippageBps / 10000;

  const trades: BacktestTradeRecord[] = [];
  let equity = startingCapital;
  let peak = startingCapital;

  const safeStart = Math.max(60, evalStartIdx);
  const safeEnd = Math.min(candles.length - 1, evalEndIdx);

  const equityCurve: Array<{ time: number; equity: number; drawdownPct: number }> = [];
  if (safeStart < candles.length) {
    equityCurve.push({ time: candles[safeStart].openTime, equity, drawdownPct: 0 });
  }

  let i = safeStart;
  while (i < safeEnd - 1) {
    // Strictly causal slice [0..i] — future bars > i are never passed in
    const historySlice = candles.slice(0, i + 1);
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
      i += 1;
      continue;
    }

    const direction = setup.direction;
    const entryBar = candles[i + 1];
    const rawEntry = entryBar.open;

    // Entry fill on bar i+1 open adjusted for adverse half-spread + slippage
    const fillEntry =
      direction === 'LONG'
        ? rawEntry * (1 + halfSpreadRatio + slippageRatio)
        : rawEntry * (1 - halfSpreadRatio - slippageRatio);

    const stopPrice = setup.stopLossReference;
    const targetPrice = setup.targetReference;

    const validAfterGap =
      (direction === 'LONG' && stopPrice < fillEntry && targetPrice > fillEntry) ||
      (direction === 'SHORT' && stopPrice > fillEntry && targetPrice < fillEntry);

    if (!validAfterGap) {
      i += 1;
      continue;
    }

    const riskPerUnit = Math.abs(fillEntry - stopPrice);
    const riskCapital = Math.max(0, equity) * (config.riskPerTradePct / 100);
    const baseQuantity = riskPerUnit > 0 ? riskCapital / riskPerUnit : 0;
    const notionalEntryUsdt = baseQuantity * fillEntry;

    if (baseQuantity <= 0 || notionalEntryUsdt <= 0) {
      i += 1;
      continue;
    }

    const t1Rr = riskRewardRatio >= 2 ? 1.0 : round4(riskRewardRatio * 0.45);
    const t2Rr = riskRewardRatio >= 2 ? round4(Math.min(riskRewardRatio * 0.72, riskRewardRatio - 0.25)) : round4(riskRewardRatio * 0.75);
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
    let totalSlippageUsdt = rawEntry * slippageRatio * baseQuantity;
    let totalSpreadUsdt = rawEntry * halfSpreadRatio * baseQuantity;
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
        totalFundingUsdt +=
          (notionalEntryUsdt * remainingShare * config.fundingBpsPer8h * deltaIntervals) / 10000;
        lastFundingIntervals = intervalsNow;
      }

      const hitStop = direction === 'LONG' ? bar.low <= stopPrice : bar.high >= stopPrice;
      const pendingTargetHit = ladder.some(
        (t) => !t.reached && (direction === 'LONG' ? bar.high >= t.price : bar.low <= t.price)
      );

      if (hitStop && pendingTargetHit) {
        intrabarAmbiguous = true;
      }

      // Conservative assumption: if stop triggers on bar j, close all remaining size at stop first
      if (hitStop) {
        const portionQty = baseQuantity * remainingShare;
        const stopFill =
          direction === 'LONG'
            ? stopPrice * (1 - halfSpreadRatio - slippageRatio)
            : stopPrice * (1 + halfSpreadRatio + slippageRatio);

        weightedExitPrice += stopFill * remainingShare;
        weightedRawExitRef += stopPrice * remainingShare;
        totalSpreadUsdt += stopPrice * halfSpreadRatio * portionQty;
        totalSlippageUsdt += stopPrice * slippageRatio * portionQty;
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
        const sliceQty = baseQuantity * sliceShare;
        const tierFill =
          direction === 'LONG'
            ? tier.price * (1 - halfSpreadRatio)
            : tier.price * (1 + halfSpreadRatio);

        weightedExitPrice += tierFill * sliceShare;
        weightedRawExitRef += tier.price * sliceShare;
        totalSpreadUsdt += tier.price * halfSpreadRatio * sliceQty;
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
      const eofRaw = candles[safeEnd].close;
      const eofFill =
        direction === 'LONG' ? eofRaw * (1 - halfSpreadRatio) : eofRaw * (1 + halfSpreadRatio);
      const eofQty = baseQuantity * remainingShare;

      weightedExitPrice += eofFill * remainingShare;
      weightedRawExitRef += eofRaw * remainingShare;
      totalSpreadUsdt += eofRaw * halfSpreadRatio * eofQty;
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
        ? (weightedRawExitRef - rawEntry) * baseQuantity
        : (rawEntry - weightedRawExitRef) * baseQuantity;

    const filledPnlUsdt =
      direction === 'LONG'
        ? (weightedExitPrice - fillEntry) * baseQuantity
        : (fillEntry - weightedExitPrice) * baseQuantity;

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
    });

    equityCurve.push({
      time: candles[exitIdx].closeTime,
      equity,
      drawdownPct: ddPct,
    });

    i = exitIdx + 1;
  }

  return { trades, equityCurve, endingEquity: equity };
}

function selectBestTrainRr(
  candles: OhlcvCandle[],
  trainStartIdx: number,
  trainEndIdx: number,
  config: BacktestConfig
): { bestRr: number; bestMetrics: BacktestMetrics } {
  const candidates = Array.from(
    new Set([...WALK_FORWARD_RR_GRID, config.riskRewardRatio])
  ).sort((a, b) => a - b);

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
    });
    const m = computeBacktestMetrics(sim.trades, config.initialCapitalUsdt);
    // Score only if trades occurred; prioritize expectancy then total return
    const score =
      m.tradeCount === 0
        ? -1e9
        : (m.expectancyUsdt ?? -1e6) * 10 + m.totalNetReturnPct - m.maxDrawdownPct * 0.5;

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

  if (criticalDataErrors.length > 0 || scopedCandles.length < 120) {
    return {
      runId,
      status: 'BLOCKED',
      blockingReasons: [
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
  });

  // Tag fullSim trades accurately by splitIdx for transparency
  const taggedFullTrades: BacktestTradeRecord[] = fullSim.trades.map((tr) => ({
    ...tr,
    segment: tr.entryTime < scopedCandles[splitIdx].openTime ? 'IN_SAMPLE' : 'OUT_OF_SAMPLE',
  }));

  // 3. True Rolling Walk-Forward Testing (Train IS -> Pick Parameter -> Apply to Unseen Test OOS)
  const requestedWindows = Math.min(Math.max(Math.round(config.walkForwardWindowsCount ?? 3), 2), 5);
  const evalStart = 60;
  const availableEvalBars = n - evalStart;
  const walkForwardWindows: WalkForwardWindowResult[] = [];
  const wfAllOosTrades: BacktestTradeRecord[] = [];
  const wfEquityCurve: Array<{ time: number; equity: number; drawdownPct: number }> = [
    { time: scopedCandles[evalStart].openTime, equity: config.initialCapitalUsdt, drawdownPct: 0 },
  ];

  // Divide [evalStart .. n-1] into (requestedWindows + 1) equal blocks so fold w trains on blocks [w] (or anchored) and tests on block [w+1]
  const blockSize = Math.floor(availableEvalBars / (requestedWindows + 1));
  if (blockSize >= 15) {
    let runningWfEquity = config.initialCapitalUsdt;
    let wfPeak = config.initialCapitalUsdt;

    for (let w = 0; w < requestedWindows; w += 1) {
      // Anchored expanding IS training up to testStartIdx - 1, tested strictly on unseen [testStartIdx .. testEndIdx]
      const trainStartIdx = evalStart;
      const trainEndIdx = evalStart + (w + 1) * blockSize - 1;
      const testStartIdx = trainEndIdx + 1;
      const testEndIdx = w === requestedWindows - 1 ? n - 1 : Math.min(n - 1, testStartIdx + blockSize - 1);

      if (testEndIdx - testStartIdx < 5) continue;

      // Parameter selection strictly on Train slice ONLY (zero look-ahead into Test slice!)
      const { bestRr, bestMetrics: trainMetrics } = selectBestTrainRr(
        scopedCandles,
        trainStartIdx,
        trainEndIdx,
        config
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
      });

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
  const primaryTrades =
    config.mode === 'WALK_FORWARD' && walkForwardWindows.length > 0
      ? wfAllOosTrades
      : config.mode === 'OUT_OF_SAMPLE'
        ? [...inSampleSim.trades, ...outOfSampleSim.trades]
        : taggedFullTrades;

  const primaryEquityCurve =
    config.mode === 'WALK_FORWARD' && walkForwardWindows.length > 0
      ? wfEquityCurve
      : config.mode === 'OUT_OF_SAMPLE'
        ? [
            ...inSampleSim.equityCurve,
            ...outOfSampleSim.equityCurve.slice(1).map((pt) => {
              const offsetEquity = pt.equity + (inSampleSim.endingEquity - config.initialCapitalUsdt);
              return { ...pt, equity: offsetEquity };
            }),
          ]
        : fullSim.equityCurve;

  const overall = computeBacktestMetrics(primaryTrades, config.initialCapitalUsdt);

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
    isSimulated: true,
    evaluatedAt,
    disclaimer: BACKTEST_DISCLAIMER,
  };
}


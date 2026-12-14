import {
  TIMEFRAME_MS,
  type BacktestConfig,
  type BacktestMetrics,
  type BacktestResult,
  type BacktestTradeRecord,
  type OhlcvCandle,
  type WalkForwardWindowResult,
} from '../../src/types/market.ts';
import { detectHistoricalGaps } from '../storage/historicalStore.ts';
import { validateMarketDataQuality } from './dataQuality.ts';
import { runTechnicalAnalysis } from './indicators.ts';
import { buildResearchSetup } from './riskSetup.ts';
import { analyzeMarketStructure } from './structure.ts';

const BACKTEST_DISCLAIMER =
  'Historical backtesting uses completed closed candles strictly without look-ahead bias (signal evaluated on [0..i], entry filled on bar i+1 open with configured spread, fees, slippage, and 8h funding deductions; conservative intrabar stop-before-target assumption). Missing historical bars are never fabricated. Historical results do NOT guarantee future performance.';

const WALK_FORWARD_RR_GRID = [1.5, 2, 2.5, 3, 4];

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

  for (const t of trades) {
    equity += t.netPnlUsdt;
    if (equity > peak) peak = equity;
    const ddUsdt = Math.max(0, peak - equity);
    const ddPct = peak > 0 ? (ddUsdt / peak) * 100 : 0;
    if (ddPct > maxDdPct) maxDdPct = ddPct;
    if (ddUsdt > maxDdUsdt) maxDdUsdt = ddUsdt;
  }

  const rValues = trades.map((t) => t.rMultiple).filter((r): r is number => r !== null && Number.isFinite(r));
  const totalFeesUsdt = trades.reduce((s, t) => s + t.feesUsdt, 0);
  const totalFundingUsdt = trades.reduce((s, t) => s + t.fundingUsdt, 0);
  const totalSlippageUsdt = trades.reduce((s, t) => s + t.slippageUsdt, 0);
  const totalSpreadUsdt = trades.reduce((s, t) => s + t.spreadUsdt, 0);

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
    expectancyR: rValues.length > 0 ? rValues.reduce((s, r) => s + r, 0) / rValues.length : null,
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

    // Walk forward bar-by-bar strictly within [i+1 .. safeEnd]
    let exitIdx = safeEnd;
    let rawExitRef = candles[safeEnd].close;
    let exitPrice =
      direction === 'LONG'
        ? rawExitRef * (1 - halfSpreadRatio)
        : rawExitRef * (1 + halfSpreadRatio);
    let exitSlippageApplied = false;
    let exitReason: 'STOP' | 'TARGET' | 'END_OF_SAMPLE' = 'END_OF_SAMPLE';

    for (let j = i + 1; j <= safeEnd; j += 1) {
      const bar = candles[j];
      if (direction === 'LONG') {
        const hitStop = bar.low <= stopPrice;
        const hitTarget = bar.high >= targetPrice;
        // Conservative assumption: if both occur in same bar, stop triggers first
        if (hitStop) {
          exitIdx = j;
          rawExitRef = stopPrice;
          exitPrice = stopPrice * (1 - halfSpreadRatio - slippageRatio);
          exitSlippageApplied = true;
          exitReason = 'STOP';
          break;
        }
        if (hitTarget) {
          exitIdx = j;
          rawExitRef = targetPrice;
          exitPrice = targetPrice * (1 - halfSpreadRatio);
          exitReason = 'TARGET';
          break;
        }
      } else {
        const hitStop = bar.high >= stopPrice;
        const hitTarget = bar.low <= targetPrice;
        if (hitStop) {
          exitIdx = j;
          rawExitRef = stopPrice;
          exitPrice = stopPrice * (1 + halfSpreadRatio + slippageRatio);
          exitSlippageApplied = true;
          exitReason = 'STOP';
          break;
        }
        if (hitTarget) {
          exitIdx = j;
          rawExitRef = targetPrice;
          exitPrice = targetPrice * (1 + halfSpreadRatio);
          exitReason = 'TARGET';
          break;
        }
      }
    }

    const holdingBars = Math.max(1, exitIdx - (i + 1) + 1);
    const holdingMs = holdingBars * tfMs;
    const holdingHours = holdingMs / (60 * 60 * 1000);
    const fundingIntervals = Math.floor(holdingMs / (8 * 60 * 60 * 1000));

    // Exact cost decomposition (without double-counting):
    // fillEntry and exitPrice already reflect spread + slippage friction, so:
    //   filledPnlUsdt = (exitPrice - fillEntry) * qty (LONG)
    //   grossPnlUsdt  = raw un-slipped move (rawExitRef - rawEntry) * qty (LONG)
    //   netPnlUsdt    = filledPnlUsdt - feesUsdt - fundingUsdt
    const rawGrossPnlUsdt =
      direction === 'LONG'
        ? (rawExitRef - rawEntry) * baseQuantity
        : (rawEntry - rawExitRef) * baseQuantity;

    const filledPnlUsdt =
      direction === 'LONG'
        ? (exitPrice - fillEntry) * baseQuantity
        : (fillEntry - exitPrice) * baseQuantity;

    const notionalExitUsdt = baseQuantity * exitPrice;
    const spreadUsdt = (rawEntry * halfSpreadRatio + rawExitRef * halfSpreadRatio) * baseQuantity;
    const slippageUsdt =
      (rawEntry * slippageRatio + (exitSlippageApplied ? rawExitRef * slippageRatio : 0)) *
      baseQuantity;
    const feesUsdt = ((notionalEntryUsdt + notionalExitUsdt) * config.feeBpsPerSide) / 10000;
    const fundingUsdt =
      fundingIntervals > 0 ? (notionalEntryUsdt * config.fundingBpsPer8h * fundingIntervals) / 10000 : 0;

    const netPnlUsdt = filledPnlUsdt - feesUsdt - fundingUsdt;
    const rMultiple = riskCapital > 0 ? netPnlUsdt / riskCapital : null;

    equity += netPnlUsdt;
    if (equity > peak) peak = equity;
    const ddPct = peak > 0 ? ((peak - equity) / peak) * 100 : 0;

    trades.push({
      index: (params.tradeIndexOffset ?? 0) + trades.length + 1,
      direction,
      entryTime: entryBar.openTime,
      exitTime: candles[exitIdx].closeTime,
      entryPrice: fillEntry,
      exitPrice,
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
      spreadUsdt,
      feesUsdt,
      slippageUsdt,
      fundingUsdt,
      netPnlUsdt,
      rMultiple,
      segment,
      walkForwardWindow,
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
    evaluatedAt,
    disclaimer: BACKTEST_DISCLAIMER,
  };
}

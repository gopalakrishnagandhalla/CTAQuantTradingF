import assert from 'node:assert/strict';
import test from 'node:test';
import { runTechnicalAnalysis } from '../server/engines/indicators.ts';
import {
  buildMultiTargetRiskPlan,
  computePositionSizing,
  derivePerSideSlippageFromMidQuote,
} from '../server/engines/riskGeometryEngine.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import { TIMEFRAME_MS, type OhlcvCandle, type PublishedResearchSignal } from '../src/types/market.ts';

function makeActiveSignal(id: string, asset: string, riskPerTradePct = 1.0, direction: 'LONG' | 'SHORT' = 'LONG'): PublishedResearchSignal {
  return {
    signalId: id,
    pipelineRunId: 'PIPE-COST',
    verificationId: 'VER-COST',
    configVersion: 1,
    configHash: 'costhash',
    canonicalAssetId: asset,
    assetName: asset,
    profiles: ['MAJOR_COINS'],
    preferredExchange: 'okx',
    preferredSymbol: `${asset}-USDT-SWAP`,
    timeframe: '1h',
    direction,
    state: 'ACTIVE_MONITORING',
    publishedAt: '2026-10-01T10:00:00.000Z',
    expiresAt: '2026-10-01T18:00:00.000Z',
    cooldownUntil: '2026-10-01T11:00:00.000Z',
    updatedAt: '2026-10-01T10:00:00.000Z',
    referenceEntry: 100,
    entryZoneLow: 99.5,
    entryZoneHigh: 100.5,
    entryTrigger: 'Test',
    invalidationPrice: direction === 'LONG' ? 98 : 102,
    stopLossReference: direction === 'LONG' ? 98 : 102,
    stopDistancePct: 2,
    targets: [],
    primaryTargetPrice: direction === 'LONG' ? 106 : 94,
    riskRewardRatio: 3,
    spreadBps: 2,
    estimatedSlippageBps: 2,
    adverseFundingCostBps: 0.5,
    mtfStatus: 'ALIGNED',
    confluenceAligned: 5,
    retestObserved: true,
    rationale: [],
    invalidationConditions: [],
    stateHistory: [],
    researchMeta: {
      riskPerTradePct,
    },
    disclaimer: 'Research only',
    signal_approved: false,
    execution_enabled: false,
  };
}

function buildTrendCandles(direction: 'UP' | 'DOWN', nowMs: number): OhlcvCandle[] {
  const stepMs = TIMEFRAME_MS['1h'];
  const count = 140;
  const start = nowMs - count * stepMs;
  const candles: OhlcvCandle[] = [];
  let price = direction === 'UP' ? 100 : 300;
  for (let i = 0; i < count; i += 1) {
    const wave = i % 10;
    const delta =
      direction === 'UP'
        ? wave < 7
          ? 0.9
          : -0.6
        : wave < 7
          ? -0.9
          : 0.6;
    const open = price;
    const close = Math.max(20, open + delta);
    const high = Math.max(open, close) + 0.35;
    const low = Math.max(10, Math.min(open, close) - 0.35);
    const openTime = start + i * stepMs;
    candles.push({
      openTime,
      closeTime: openTime + stepMs - 1,
      open,
      high,
      low,
      close,
      volume: 1500,
      quoteVolume: 1500 * close,
      isClosed: true,
    });
    price = close;
  }
  return candles;
}

test('Cost-Aware Sizing 1: Non-zero fee/spread/slippage fixture ($10,000 / 1% risk / 2% stop / 30 bps RT cost -> ~$4,347.83)', () => {
  const sizing = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 98,
    direction: 'LONG',
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 1.0,
    feeBpsPerSide: 5, // 10 bps RT
    spreadBps: 6, // 6 bps RT
    slippageBps: 7, // 14 bps RT (7 bps per side)
  });

  assert.equal(sizing.sizingStatus, 'PASS');
  assert.equal(sizing.costInputsComplete, true);
  assert.equal(sizing.withinExposureCap, true);
  assert.equal(sizing.roundTripCostBps, 30);
  // Floored to 6-decimal base qty: 43.47826 * 100 = 4347.826 -> rounded display 4347.83
  assert.equal(sizing.recommendedBaseQty, 43.47826);
  assert.ok(sizing.recommendedPositionUsdt <= 4347.83 && sizing.recommendedPositionUsdt >= 4347.82);

  // Independently verify unrounded total stop-loss <= $100 budget
  const actualNotional = sizing.recommendedBaseQty * 100;
  const priceLoss = actualNotional * 0.02;
  const executionCost = actualNotional * 0.003;
  assert.ok(priceLoss + executionCost <= 100);
  assert.ok(priceLoss + executionCost > 99.99);
  assert.equal(sizing.totalEstimatedStopRiskUsdt, 100);
  assert.equal(sizing.estimatedExecutionCostUsdt, 13.04);
  assert.equal(sizing.estimatedPriceLossUsdt, 86.96);
});

test('Cost-Aware Sizing 2: SHORT sizing with non-zero execution costs matches symmetric risk budget', () => {
  const sizing = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 102,
    direction: 'SHORT',
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 1.0,
    feeBpsPerSide: 5,
    spreadBps: 6,
    slippageBps: 7,
  });

  assert.equal(sizing.sizingStatus, 'PASS');
  assert.equal(sizing.withinExposureCap, true);
  assert.equal(sizing.recommendedBaseQty, 43.47826);
  assert.ok(sizing.recommendedBaseQty * 100 * (0.02 + 0.003) <= 100);
  assert.equal(sizing.totalEstimatedStopRiskUsdt, 100);
  assert.ok(sizing.estimatedLiquidationPrice != null && sizing.estimatedLiquidationPrice > 102);
});

test('Cost-Aware Sizing 3: Explicit zero-cost fixture sizes strictly on price stop distance', () => {
  const sizing = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 98,
    direction: 'LONG',
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 1.0,
    feeBpsPerSide: 0,
    spreadBps: 0,
    slippageBps: 0,
  });

  assert.equal(sizing.sizingStatus, 'PASS');
  assert.equal(sizing.costInputsComplete, true);
  assert.equal(sizing.roundTripCostBps, 0);
  assert.equal(sizing.recommendedBaseQty, 50);
  assert.equal(sizing.recommendedPositionUsdt, 5000);
  assert.equal(sizing.estimatedExecutionCostUsdt, 0);
  assert.equal(sizing.estimatedPriceLossUsdt, 100);
  assert.equal(sizing.totalEstimatedStopRiskUsdt, 100);
});

test('Cost-Aware Sizing 4: Missing, null, NaN, Infinity, or negative cost inputs fail closed (BLOCKED)', () => {
  const missingAll = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 98,
    direction: 'LONG',
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 1.0,
  });
  assert.equal(missingAll.sizingStatus, 'BLOCKED');
  assert.equal(missingAll.costInputsComplete, false);
  assert.equal(missingAll.withinExposureCap, false);
  assert.equal(missingAll.recommendedBaseQty, 0);
  assert.equal(missingAll.recommendedPositionUsdt, 0);
  assert.equal(missingAll.riskAmountUsdt, 0);
  assert.ok((missingAll.blockingReasons ?? []).length >= 3);

  const partialNull = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 98,
    direction: 'LONG',
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 1.0,
    feeBpsPerSide: 5,
    spreadBps: null,
    slippageBps: 3,
  });
  assert.equal(partialNull.sizingStatus, 'BLOCKED');
  assert.equal(partialNull.costInputsComplete, false);
  assert.equal(partialNull.withinExposureCap, false);
  assert.ok((partialNull.blockingReasons ?? []).some((r) => r.includes('spreadBps')));

  const badNumeric = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 98,
    direction: 'LONG',
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 1.0,
    feeBpsPerSide: -1,
    spreadBps: Number.NaN,
    slippageBps: Number.POSITIVE_INFINITY,
  });
  assert.equal(badNumeric.sizingStatus, 'BLOCKED');
  assert.equal(badNumeric.costInputsComplete, false);
  assert.equal(badNumeric.recommendedBaseQty, 0);
  assert.ok((badNumeric.blockingReasons ?? []).length >= 3);
});

test('Cost-Aware Sizing 5: Missing, invalid, or wrong-side stop-loss fails closed (BLOCKED)', () => {
  const zeroStop = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 0,
    direction: 'LONG',
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 3,
  });
  assert.equal(zeroStop.sizingStatus, 'BLOCKED');
  assert.equal(zeroStop.withinExposureCap, false);

  const equalStop = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 100,
    direction: 'LONG',
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 3,
  });
  assert.equal(equalStop.sizingStatus, 'BLOCKED');
  assert.equal(equalStop.withinExposureCap, false);

  const wrongSideLong = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 102,
    direction: 'LONG',
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 3,
  });
  assert.equal(wrongSideLong.sizingStatus, 'BLOCKED');
  assert.ok((wrongSideLong.blockingReasons ?? []).some((r) => r.includes('LONG stopLossPrice')));

  const wrongSideShort = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 98,
    direction: 'SHORT',
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 3,
  });
  assert.equal(wrongSideShort.sizingStatus, 'BLOCKED');
  assert.ok((wrongSideShort.blockingReasons ?? []).some((r) => r.includes('SHORT stopLossPrice')));
});

test('Cost-Aware Sizing 6: Portfolio exposure cap and max concurrent signal cap are enforced', () => {
  const activeForExposure = [
    makeActiveSignal('S1', 'ADA', 2.0),
    makeActiveSignal('S2', 'DOT', 2.5),
  ];
  const overExposure = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 98,
    direction: 'LONG',
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 1.0,
    maxPortfolioExposurePct: 5.0,
    maxConcurrentSignals: 5,
    activeSignals: activeForExposure,
    feeBpsPerSide: 5,
    spreadBps: 6,
    slippageBps: 7,
  });
  assert.equal(overExposure.withinExposureCap, false);
  assert.equal(overExposure.sizingStatus, 'FAIL');
  assert.ok(overExposure.portfolioExposureAfterPct > 5.0);

  // Resizing into remaining 0.5% risk budget succeeds cleanly
  const resizedExposure = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 98,
    direction: 'LONG',
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 1.0,
    maxPortfolioExposurePct: 5.0,
    maxConcurrentSignals: 5,
    activeSignals: activeForExposure,
    autoResizeToCaps: true,
    feeBpsPerSide: 5,
    spreadBps: 6,
    slippageBps: 7,
  });
  assert.equal(resizedExposure.resizedByCap, true);
  assert.equal(resizedExposure.withinExposureCap, true);
  assert.ok(resizedExposure.portfolioExposureAfterPct <= 5.0);
  assert.ok(resizedExposure.recommendedBaseQty * 100 * (0.02 + 0.003) <= 50 + 1e-6);

  // Max concurrent positions strictly blocks even with autoResizeToCaps=true
  const activeAtConcurrentLimit = [
    makeActiveSignal('C1', 'ADA', 0.5),
    makeActiveSignal('C2', 'DOT', 0.5),
    makeActiveSignal('C3', 'LINK', 0.5),
  ];
  const blockedConcurrent = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 98,
    direction: 'LONG',
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 1.0,
    maxPortfolioExposurePct: 5.0,
    maxConcurrentSignals: 3,
    activeSignals: activeAtConcurrentLimit,
    autoResizeToCaps: true,
    feeBpsPerSide: 5,
    spreadBps: 6,
    slippageBps: 7,
  });
  assert.equal(blockedConcurrent.withinExposureCap, false);
  assert.equal(blockedConcurrent.sizingStatus, 'FAIL');
  assert.ok((blockedConcurrent.blockingReasons ?? []).some((r) => r.toLowerCase().includes('concurrent')));
});

test('Cost-Aware Sizing 7: Step rounding floors base qty so total estimated loss never exceeds risk budget', () => {
  const sizing = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 98,
    direction: 'LONG',
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 1.0,
    feeBpsPerSide: 5,
    spreadBps: 6,
    slippageBps: 7,
    contract: {
      contractMultiplier: 1,
      quantityStep: 0.5,
      minOrderQty: 0.5,
      minNotional: 10,
    },
  });

  // Unrounded qty = 43.47826..., floored to 0.5 step = 43.0
  assert.equal(sizing.recommendedBaseQty, 43.0);
  assert.equal(sizing.recommendedPositionUsdt, 4300);
  assert.ok(4300 * (0.02 + 0.003) <= 100);
  assert.equal(sizing.totalEstimatedStopRiskUsdt, 98.9);
  assert.equal(sizing.withinExposureCap, true);
});

test('Cost-Aware Sizing 8: derivePerSideSlippageFromMidQuote prevents double-counting half-spread', () => {
  // Top-of-book fill: spread=6 bps (half=3 bps), vwap-vs-mid=3 bps -> 0 bps extra impact per side
  assert.equal(derivePerSideSlippageFromMidQuote(6, 3), 0);
  // Deeper fill: spread=6 bps (half=3 bps), vwap-vs-mid=10 bps -> 7 bps extra impact per side (14 bps RT)
  assert.equal(derivePerSideSlippageFromMidQuote(6, 10), 7);
  // Total RT cost with 5 bps fee/side, 6 bps spread, 10 bps slippage-vs-mid = 10 + 6 + 14 = 30 bps
  const derivedSlip = derivePerSideSlippageFromMidQuote(6, 10);
  const sizing = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 98,
    direction: 'LONG',
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 1.0,
    feeBpsPerSide: 5,
    spreadBps: 6,
    slippageBps: derivedSlip,
  });
  assert.equal(sizing.roundTripCostBps, 30);
  assert.equal(sizing.recommendedBaseQty, 43.47826);

  // Invalid/missing quote inputs fail closed (null)
  assert.equal(derivePerSideSlippageFromMidQuote(null, 3), null);
  assert.equal(derivePerSideSlippageFromMidQuote(6, undefined), null);
  assert.equal(derivePerSideSlippageFromMidQuote(-1, 3), null);
  assert.equal(derivePerSideSlippageFromMidQuote(6, Number.NaN), null);
});

test('Cost-Aware Sizing 9: buildMultiTargetRiskPlan forwards cost inputs and blocks when costs are missing', () => {
  const nowMs = Date.UTC(2026, 9, 10, 12, 0, 0);
  const candles = buildTrendCandles('UP', nowMs);
  const technical = runTechnicalAnalysis(candles);
  const structure = analyzeMarketStructure(candles);
  assert.ok(technical && structure);

  // Missing costs -> BLOCKED (never silently treated as zero or published)
  const blockedPlan = buildMultiTargetRiskPlan({
    direction: 'LONG',
    technical,
    structure,
    closedCandles: candles,
    currentMarketPrice: technical.latestClose,
    riskConfig: {
      minRiskReward: 2.0,
      maxEntryDeviationPct: 2.0,
      maxStopDistancePct: 10.0,
      accountCapitalUsdt: 10_000,
      riskPerTradePct: 1.0,
      requireStructuralTargets: false,
    },
    nowMs,
  });
  assert.equal(blockedPlan.status, 'BLOCKED');
  assert.equal(blockedPlan.validGeometry, false);
  assert.equal(blockedPlan.positionSizing?.costInputsComplete, false);
  assert.equal(blockedPlan.positionSizing?.recommendedBaseQty, 0);
  assert.ok(blockedPlan.blockingReasons.some((r) => r.includes('cost input')));
  assert.equal(blockedPlan.signal_approved, false);
  assert.equal(blockedPlan.execution_enabled, false);

  // Valid costs -> PASS, with cost-adjusted notional strictly smaller than zero-cost notional
  const zeroCostPlan = buildMultiTargetRiskPlan({
    direction: 'LONG',
    technical,
    structure,
    closedCandles: candles,
    currentMarketPrice: technical.latestClose,
    riskConfig: {
      minRiskReward: 2.0,
      maxEntryDeviationPct: 2.0,
      maxStopDistancePct: 10.0,
      accountCapitalUsdt: 10_000,
      riskPerTradePct: 1.0,
      requireStructuralTargets: false,
    },
    feeBpsPerSide: 0,
    spreadBps: 0,
    slippageBps: 0,
    nowMs,
  });
  const withCostPlan = buildMultiTargetRiskPlan({
    direction: 'LONG',
    technical,
    structure,
    closedCandles: candles,
    currentMarketPrice: technical.latestClose,
    riskConfig: {
      minRiskReward: 2.0,
      maxEntryDeviationPct: 2.0,
      maxStopDistancePct: 10.0,
      accountCapitalUsdt: 10_000,
      riskPerTradePct: 1.0,
      requireStructuralTargets: false,
    },
    feeBpsPerSide: 5,
    spreadBps: 6,
    slippageBps: 7,
    nowMs,
  });

  assert.equal(zeroCostPlan.status, 'PASS');
  assert.equal(withCostPlan.status, 'PASS');
  assert.equal(withCostPlan.positionSizing?.roundTripCostBps, 30);
  assert.ok(
    (withCostPlan.positionSizing?.recommendedPositionUsdt ?? Infinity) <
      (zeroCostPlan.positionSizing?.recommendedPositionUsdt ?? 0)
  );
  assert.ok((withCostPlan.positionSizing?.totalEstimatedStopRiskUsdt ?? Infinity) <= 100);
  assert.equal(withCostPlan.signal_approved, false);
  assert.equal(withCostPlan.execution_enabled, false);
});

test('Cost-Aware Sizing 10: High cost-adjusted sizing exceeding leverage/margin cap rejects or resizes safely', () => {
  const rejected = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 99.6, // 0.4% stop + 0.3% RT cost = 0.7% -> $28571 notional (2.86x lev > 2x cap)
    direction: 'LONG',
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 2.0,
    maxLeverage: 2,
    feeBpsPerSide: 5,
    spreadBps: 6,
    slippageBps: 7,
    autoResizeToCaps: false,
  });
  assert.equal(rejected.withinExposureCap, false);
  assert.equal(rejected.sizingStatus, 'FAIL');
  assert.ok((rejected.blockingReasons ?? []).some((r) => r.toLowerCase().includes('leverage')));

  const resized = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 99.6,
    direction: 'LONG',
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 2.0,
    maxLeverage: 2,
    feeBpsPerSide: 5,
    spreadBps: 6,
    slippageBps: 7,
    autoResizeToCaps: true,
  });
  assert.equal(resized.resizedByCap, true);
  assert.ok(resized.effectiveLeverage <= 2.0);
  assert.ok((resized.totalEstimatedStopRiskUsdt ?? Infinity) <= 200);
});

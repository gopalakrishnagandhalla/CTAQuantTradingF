import assert from 'node:assert/strict';
import test from 'node:test';
import { runTechnicalAnalysis } from '../server/engines/indicators.ts';
import { analyzeLiquidityIntelligence } from '../server/engines/liquidity.ts';
import {
  buildMultiTargetRiskPlan,
  evaluatePortfolioExposure,
} from '../server/engines/riskGeometryEngine.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import { TIMEFRAME_MS, type OhlcvCandle, type PublishedResearchSignal } from '../src/types/market.ts';

function buildMultiSwingUptrendCandles(nowMs: number, flattenUpside = false): OhlcvCandle[] {
  const stepMs = TIMEFRAME_MS['1h'];
  const count = 160;
  const start = nowMs - count * stepMs;
  const candles: OhlcvCandle[] = [];
  let price = 100;

  for (let i = 0; i < count; i += 1) {
    const wave = i % 12;
    let delta = wave < 8 ? 1.1 : -0.75;
    if (flattenUpside && i > count - 55) {
      // Compress recent swing highs tightly across multiple cycles so genuine swing amplitude cannot reach 4.5R
      delta = wave < 6 ? 0.06 : -0.05;
    }
    const open = price;
    const close = Math.max(20, open + delta);
    const high = Math.max(open, close) + 0.45;
    const low = Math.max(10, Math.min(open, close) - 0.45);
    const openTime = start + i * stepMs;
    candles.push({
      openTime,
      closeTime: openTime + stepMs - 1,
      open,
      high,
      low,
      close,
      volume: 1200,
      quoteVolume: 1200 * close,
      isClosed: true,
    });
    price = close;
  }

  return candles;
}

test('Phase 5 Advanced Risk Engine: computes structural SL/T1-T2-T3, ATR stop buffer, and position sizing', () => {
  const nowMs = Date.UTC(2026, 6, 13, 12, 0, 0);
  const candles = buildMultiSwingUptrendCandles(nowMs, false);
  const technical = runTechnicalAnalysis(candles);
  const structure = analyzeMarketStructure(candles);
  const liqIntel = analyzeLiquidityIntelligence({
    closedCandles: candles,
    structure,
    candidateDirection: 'LONG',
    nowMs,
  });

  // Add earlier historical resistance highs above current price to confirm structural targeting when available
  const plan = buildMultiTargetRiskPlan({
    direction: 'LONG',
    technical,
    structure,
    liquidityIntelligence: liqIntel,
    closedCandles: candles,
    currentMarketPrice: candles[candles.length - 1].close,
    riskConfig: {
      minRiskReward: 2.0,
      maxEntryDeviationPct: 2.0,
      maxStopDistancePct: 10.0,
      accountCapitalUsdt: 10_000,
      riskPerTradePct: 1.0,
      maxPortfolioExposurePct: 5.0,
      maxConcurrentSignals: 4,
      requireStructuralTargets: false,
    },
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 3,
    nowMs,
  });

  assert.equal(plan.validGeometry, true);
  assert.ok(plan.stopLossReference !== null && plan.referenceEntry !== null);
  assert.ok(plan.stopLossReference < plan.referenceEntry);
  assert.ok(typeof plan.volatilityAdjustedStopMult === 'number' && plan.volatilityAdjustedStopMult > 0);
  assert.equal(plan.targets.length, 3);
  assert.ok(plan.targets[0].price < plan.targets[1].price && plan.targets[1].price < plan.targets[2].price);
  assert.ok(plan.positionSizing !== null && plan.positionSizing !== undefined);
  assert.ok(plan.positionSizing.riskAmountUsdt <= 100 && plan.positionSizing.riskAmountUsdt >= 99.9);
  assert.equal(plan.positionSizing.costInputsComplete, true);
  assert.ok(plan.positionSizing.recommendedBaseQty > 0);
  assert.equal(plan.positionSizing.withinExposureCap, true);
});

test('Phase 5 Advanced Risk Engine: rejects candidate when requireStructuralTargets=true and no genuine structural target meets minRiskReward (no target stretching)', () => {
  const nowMs = Date.UTC(2026, 6, 13, 12, 0, 0);
  const candles = buildMultiSwingUptrendCandles(nowMs, true);
  const technical = runTechnicalAnalysis(candles);
  const structure = analyzeMarketStructure(candles);

  // Strip higher structural swings above entry so no real structure reaches 4.5R
  const cappedStructure = structure
    ? {
        ...structure,
        swingPoints: structure.swingPoints.filter((s) => s.price <= candles[candles.length - 1].close * 1.005),
      }
    : null;

  const rejected = buildMultiTargetRiskPlan({
    direction: 'LONG',
    technical,
    structure: cappedStructure,
    closedCandles: candles,
    currentMarketPrice: candles[candles.length - 1].close,
    riskConfig: {
      minRiskReward: 4.9,
      maxEntryDeviationPct: 2.0,
      maxStopDistancePct: 12.0,
      requireStructuralTargets: true,
    },
    nowMs,
  });

  assert.equal(rejected.validGeometry, false);
  assert.equal(rejected.status, 'FAIL');
  assert.equal(rejected.checks.riskReward, 'FAIL');
});

test('Phase 5 Portfolio Exposure: enforces maxPortfolioExposurePct and maxConcurrentSignals limits', () => {
  const activeSignals: PublishedResearchSignal[] = Array.from({ length: 3 }, (_, idx) => ({
    signalId: `SIG-EXP-${idx + 1}`,
    pipelineRunId: 'PIPE-EXP',
    verificationId: 'VER-EXP',
    configVersion: 1,
    configHash: 'exphash',
    canonicalAssetId: ['BTC', 'ETH', 'SOL'][idx],
    assetName: ['Bitcoin', 'Ethereum', 'Solana'][idx],
    profiles: ['MAJOR_COINS'],
    preferredExchange: 'okx',
    preferredSymbol: `${['BTC', 'ETH', 'SOL'][idx]}-USDT-SWAP`,
    timeframe: '1h',
    direction: 'LONG',
    state: 'ACTIVE_MONITORING',
    publishedAt: '2026-07-13T10:00:00.000Z',
    expiresAt: '2026-07-13T18:00:00.000Z',
    cooldownUntil: '2026-07-13T11:00:00.000Z',
    updatedAt: '2026-07-13T10:00:00.000Z',
    referenceEntry: 100,
    entryZoneLow: 99.5,
    entryZoneHigh: 100.5,
    entryTrigger: 'Test',
    invalidationPrice: 97,
    stopLossReference: 97,
    stopDistancePct: 3,
    targets: [],
    primaryTargetPrice: 109,
    riskRewardRatio: 3,
    spreadBps: 1,
    estimatedSlippageBps: 1,
    adverseFundingCostBps: 0.5,
    mtfStatus: 'ALIGNED',
    confluenceAligned: 5,
    retestObserved: true,
    rationale: [],
    invalidationConditions: [],
    stateHistory: [],
    disclaimer: 'Research only',
    signal_approved: false,
    execution_enabled: false,
  }));

  const blocked = evaluatePortfolioExposure({
    activeSignals,
    riskPerTradePct: 1.5,
    maxPortfolioExposurePct: 4.0,
    maxConcurrentSignals: 3,
  });

  assert.equal(blocked.canOpenNewSignal, false);
  assert.equal(blocked.activeSignalsCount, 3);
  assert.equal(blocked.currentRiskExposurePct, 4.5);
});

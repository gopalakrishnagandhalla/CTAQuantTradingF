import assert from 'node:assert/strict';
import test from 'node:test';
import { computeAutomatedSignalPerformance } from '../server/engines/signalPerformanceEngine.ts';
import type { PublishedResearchSignal } from '../src/types/market.ts';

function makePerfSignal(overrides: Partial<PublishedResearchSignal>): PublishedResearchSignal {
  return {
    signalId: 'SIG-PERF-1',
    pipelineRunId: 'PIPE-PERF',
    verificationId: 'VER-PERF',
    configVersion: 1,
    configHash: 'perfhash',
    canonicalAssetId: 'BTC',
    assetName: 'Bitcoin',
    profiles: ['MAJOR_COINS'],
    preferredExchange: 'binance',
    preferredSymbol: 'BTCUSDT',
    timeframe: '1h',
    direction: 'LONG',
    state: 'TARGET_3_OBSERVED',
    resolvedOutcome: 'TARGET_3',
    publishedAt: '2026-07-10T10:00:00.000Z',
    expiresAt: '2026-07-10T18:00:00.000Z',
    cooldownUntil: '2026-07-10T11:00:00.000Z',
    updatedAt: '2026-07-10T14:00:00.000Z',
    referenceEntry: 60000,
    entryZoneLow: 59900,
    entryZoneHigh: 60100,
    entryTrigger: 'Breakout Retest',
    entryObservedAt: '2026-07-10T10:15:00.000Z',
    entryObservedPrice: 60000,
    invalidationPrice: 59000,
    stopLossReference: 59000,
    stopDistancePct: 1.67,
    targets: [
      { level: 'T1', label: 'T1', price: 61000, rrMultiple: 1, distancePct: 1.67, basis: 'STRUCTURAL_SWING', structuralRef: null, verified: true },
      { level: 'T2', label: 'T2', price: 62000, rrMultiple: 2, distancePct: 3.33, basis: 'STRUCTURAL_SWING', structuralRef: null, verified: true },
      { level: 'T3', label: 'T3', price: 63000, rrMultiple: 3, distancePct: 5.0, basis: 'STRUCTURAL_SWING', structuralRef: null, verified: true },
    ],
    primaryTargetPrice: 63000,
    riskRewardRatio: 3,
    spreadBps: 0.5,
    estimatedSlippageBps: 0.3,
    adverseFundingCostBps: 0.2,
    mtfStatus: 'ALIGNED',
    confluenceAligned: 5,
    retestObserved: true,
    rationale: ['Strong trend'],
    invalidationConditions: ['Below SL'],
    stateHistory: [],
    researchMeta: {
      marketRegime: 'STRONG_BULLISH_TREND',
      regimeConfidence: 84,
      entryStrategy: 'BREAKOUT_RETEST_BOS',
      entryPrecisionState: 'ENTRY_READY',
    },
    disclaimer: 'Research only',
    signal_approved: false,
    execution_enabled: false,
    ...overrides,
  };
}

test('Phase 8 Performance Intelligence: segregates by regime, entry strategy, coin cap tier, direction, exchange, and timeframe with isolated validation', () => {
  const signals: PublishedResearchSignal[] = [
    makePerfSignal({
      signalId: 'SIG-P1',
      canonicalAssetId: 'BTC',
      profiles: ['MAJOR_COINS'],
      direction: 'LONG',
      preferredExchange: 'binance',
      timeframe: '1h',
      state: 'TARGET_3_OBSERVED',
      resolvedOutcome: 'TARGET_3',
      researchMeta: {
        marketRegime: 'STRONG_BULLISH_TREND',
        regimeConfidence: 88,
        entryStrategy: 'BREAKOUT_RETEST_BOS',
        entryPrecisionState: 'ENTRY_READY',
      },
    }),
    makePerfSignal({
      signalId: 'SIG-P2',
      canonicalAssetId: 'ETH',
      profiles: ['MAJOR_COINS'],
      direction: 'LONG',
      preferredExchange: 'bybit',
      timeframe: '4h',
      state: 'TARGET_3_OBSERVED',
      resolvedOutcome: 'TARGET_3',
      researchMeta: {
        marketRegime: 'STRONG_BULLISH_TREND',
        regimeConfidence: 82,
        entryStrategy: 'BREAKOUT_RETEST_BOS',
        entryPrecisionState: 'ENTRY_READY',
      },
    }),
    makePerfSignal({
      signalId: 'SIG-P3',
      canonicalAssetId: 'MICRO',
      profiles: ['SMALL_CAP_FUTURES'],
      direction: 'SHORT',
      preferredExchange: 'bitget',
      timeframe: '15m',
      state: 'STOP_LOSS_OBSERVED',
      resolvedOutcome: 'STOP_LOSS',
      researchMeta: {
        marketRegime: 'HIGH_VOLATILITY',
        regimeConfidence: 60,
        entryStrategy: 'BREAKOUT_CONTINUATION',
        entryPrecisionState: 'ENTRY_READY',
      },
    }),
  ];

  const report = computeAutomatedSignalPerformance(signals, undefined, Date.UTC(2026, 6, 10, 16, 0, 0));

  assert.equal(report.datasetType, 'AUTOMATED_RESEARCH_SIGNALS_ONLY');
  assert.equal(report.segregatedFromPaperAndBacktest, true);
  assert.equal(report.signal_approved, false);
  assert.equal(report.execution_enabled, false);

  assert.ok(report.byRegime && report.byRegime.some((r) => r.key === 'STRONG_BULLISH_TREND' && r.target3Count === 2));
  assert.ok(report.byRegime && report.byRegime.some((r) => r.key === 'HIGH_VOLATILITY' && r.pureStopLossCount === 1));
  assert.ok(report.byEntryStrategy && report.byEntryStrategy.some((e) => e.key === 'BREAKOUT_RETEST_BOS'));
  assert.ok(report.byCoinCapTier && report.byCoinCapTier.some((t) => t.key === 'MAJOR_COINS' && t.targetReachedBeforeStopPct === 100));
  assert.ok(report.byCoinCapTier && report.byCoinCapTier.some((t) => t.key === 'SMALL_CAP_FUTURES' && t.targetReachedBeforeStopPct === 0));

  assert.ok(report.strongestConditions && report.strongestConditions.length > 0);
  assert.ok(report.weakestConditions && report.weakestConditions.length > 0);
  assert.equal(report.datasetIsolation?.sharedDatasetOptimizationBlocked, true);
  assert.equal(report.datasetIsolation?.optimizationScope, 'HISTORICAL_IN_SAMPLE_ONLY');
  assert.equal(report.datasetIsolation?.validationScope, 'LIVE_PUBLISHED_AUTOMATED_SIGNALS_ONLY');
});

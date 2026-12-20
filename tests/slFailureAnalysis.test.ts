import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSlFailureAnalysisReport } from '../server/engines/slFailureAnalysisEngine.ts';
import type { PublishedResearchSignal } from '../src/types/market.ts';

function makeSignal(overrides: Partial<PublishedResearchSignal> = {}): PublishedResearchSignal {
  return {
    signalId: 'SIG-SL-1',
    pipelineRunId: 'PIPE-1',
    verificationId: 'VER-1',
    configVersion: 1,
    configHash: 'hash',
    canonicalAssetId: 'BTC',
    assetName: 'Bitcoin',
    profiles: ['MAJOR_COINS'],
    preferredExchange: 'binance',
    preferredSymbol: 'BTCUSDT',
    timeframe: '15m',
    direction: 'LONG',
    state: 'STOP_LOSS_OBSERVED',
    resolvedOutcome: 'STOP_LOSS',
    publishedAt: '2026-07-01T10:00:00.000Z',
    expiresAt: '2026-07-01T18:00:00.000Z',
    cooldownUntil: '2026-07-01T11:00:00.000Z',
    updatedAt: '2026-07-01T11:30:00.000Z',
    referenceEntry: 60000,
    entryZoneLow: 59950,
    entryZoneHigh: 60050,
    entryTrigger: 'Retest',
    entryObservedAt: '2026-07-01T10:15:00.000Z',
    entryObservedPrice: 60600, // 1% entry deviation -> LATE_ENTRY
    invalidationPrice: 59700,
    stopLossReference: 59700,
    stopDistancePct: 0.5, // tight stop < 0.75%
    targets: [
      {
        level: 'T1',
        label: 'T1',
        price: 60600,
        rrMultiple: 2,
        distancePct: 1,
        basis: 'STRUCTURAL_SWING',
        structuralRef: 'swing',
        verified: true,
      },
    ],
    primaryTargetPrice: 60600,
    riskRewardRatio: 2,
    spreadBps: 6,
    estimatedSlippageBps: 8,
    adverseFundingCostBps: 4, // 18 bps total -> EXECUTION_COST
    mtfStatus: 'ALIGNED',
    confluenceAligned: 4,
    retestObserved: true,
    lowestObservedPrice: 59000, // large MAE
    highestObservedPrice: 60700,
    rationale: [],
    invalidationConditions: [],
    stateHistory: [],
    disclaimer: 'Research only',
    signal_approved: false,
    execution_enabled: false,
    researchMeta: {
      marketRegime: 'STRONG_BEARISH_TREND',
      entryDeviationPct: 1.0,
      liquiditySweepDetected: true,
      stopDistanceAtr: 0.7,
    } as unknown as PublishedResearchSignal['researchMeta'],
    ...overrides,
  };
}

test('Phase 3 SL Failure Analysis: classifies multi-cause losses, computes breakdowns, and enforces no auto-widen safeguard', () => {
  const slSignal = makeSignal();
  const winSignal = makeSignal({
    signalId: 'SIG-WIN-1',
    canonicalAssetId: 'ETH',
    preferredExchange: 'okx',
    preferredSymbol: 'ETH-USDT-SWAP',
    timeframe: '1h',
    state: 'TARGET_3_OBSERVED',
    resolvedOutcome: 'TARGET_3',
    stopDistancePct: 2.0,
    entryObservedPrice: 3000,
    referenceEntry: 3000,
    stopLossReference: 2940,
    lowestObservedPrice: 2990,
    highestObservedPrice: 3180,
    spreadBps: 1,
    estimatedSlippageBps: 1,
    adverseFundingCostBps: 0.2,
    researchMeta: {
      marketRegime: 'STRONG_BULLISH_TREND',
      stopDistanceAtr: 1.8,
    } as unknown as PublishedResearchSignal['researchMeta'],
  });

  const report = buildSlFailureAnalysisReport([slSignal, winSignal]);
  assert.equal(report.autoWidenStopsApplied, false);
  assert.equal(report.requiresOutOfSampleEvidence, true);
  assert.equal(report.signal_approved, false);
  assert.equal(report.execution_enabled, false);
  assert.equal(report.triggeredSignalsCount, 2);
  assert.equal(report.stopLossCount, 1);
  assert.equal(report.stopOutFrequencyPct, 50);

  const slRec = report.stopLossRecords[0];
  assert.ok(slRec.categories.includes('TIGHT_STOP_DISTANCE'));
  assert.ok(slRec.categories.includes('EXECUTION_COST'));
  assert.ok(slRec.categories.includes('LATE_ENTRY'));
  assert.equal(slRec.stopDistanceAtr, 0.7);

  assert.equal(report.byCoin.length, 2);
  assert.equal(report.byExchange.length, 2);
  assert.equal(report.byTimeframe.length, 2);
  assert.ok(report.byRegime.length >= 1);
  assert.ok(report.recommendations.some((r) => r.toLowerCase().includes('do not auto-widen')));
});

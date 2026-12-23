import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ALL_SIGNAL_LOSS_CAUSES,
  auditSinglePublishedSignal,
  classifySignalLossCauses,
  evaluateSignalQualityAudit,
  getStoredSignalQualityAudit,
} from '../server/engines/signalAuditEngine.ts';
import { setSignalPublicationDataDirForTests } from '../server/storage/signalPublicationStore.ts';
import type { PublishedResearchSignal } from '../src/types/market.ts';

function makeFixtureSignal(
  overrides: Partial<PublishedResearchSignal> = {}
): PublishedResearchSignal {
  return {
    signalId: 'SIG-AUDIT-TEST-1',
    pipelineRunId: 'PIPE-AUDIT-1',
    verificationId: 'VER-AUDIT-1',
    configVersion: 3,
    configHash: 'audithash',
    canonicalAssetId: 'ETH',
    assetName: 'Ethereum',
    profiles: ['MAJOR_COINS'],
    preferredExchange: 'binance',
    preferredSymbol: 'ETHUSDT',
    timeframe: '15m',
    direction: 'LONG',
    state: 'STOP_LOSS_OBSERVED',
    resolvedOutcome: 'STOP_LOSS',
    publishedAt: '2026-08-01T10:00:00.000Z',
    expiresAt: '2026-08-01T18:00:00.000Z',
    cooldownUntil: '2026-08-01T11:00:00.000Z',
    updatedAt: '2026-08-01T11:30:00.000Z',
    referenceEntry: 3000,
    entryZoneLow: 2994,
    entryZoneHigh: 3006,
    entryTrigger: 'LONG BOS retest confirmed at 3000',
    invalidationPrice: 2940,
    stopLossReference: 2940,
    stopDistancePct: 2.0,
    targets: [
      {
        level: 'T1',
        label: 'T1 1.50R',
        price: 3090,
        rrMultiple: 1.5,
        distancePct: 3.0,
        basis: 'STRUCTURAL_SWING',
        structuralRef: 'SWING_HIGH',
        verified: true,
      },
      {
        level: 'T2',
        label: 'T2 2.25R',
        price: 3135,
        rrMultiple: 2.25,
        distancePct: 4.5,
        basis: 'STRUCTURAL_LIQUIDITY_POOL',
        structuralRef: 'BSL',
        verified: true,
      },
      {
        level: 'T3',
        label: 'T3 3.00R',
        price: 3180,
        rrMultiple: 3.0,
        distancePct: 6.0,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
    ],
    primaryTargetPrice: 3180,
    riskRewardRatio: 3.0,
    spreadBps: 1.2,
    estimatedSlippageBps: 2.0,
    adverseFundingCostBps: 0.5,
    mtfStatus: 'ALIGNED',
    confluenceAligned: 5,
    retestObserved: true,
    rationale: ['BOS 3000 with Entry deviation 0.12%'],
    invalidationConditions: ['15m close below 2940'],
    stateHistory: [
      {
        fromState: null,
        toState: 'PUBLISHED',
        at: '2026-08-01T10:00:00.000Z',
        reason: 'Published',
        observedPrice: 3000,
      },
      {
        fromState: 'PUBLISHED',
        toState: 'ACTIVE_MONITORING',
        at: '2026-08-01T10:15:00.000Z',
        reason: 'Entry triggered at 3000',
        observedPrice: 3000,
      },
      {
        fromState: 'ACTIVE_MONITORING',
        toState: 'STOP_LOSS_OBSERVED',
        at: '2026-08-01T11:30:00.000Z',
        reason: 'Stop loss touched at 2940',
        observedPrice: 2940,
      },
    ],
    entryObservedAt: '2026-08-01T10:15:00.000Z',
    entryObservedPrice: 3000,
    highestObservedPrice: 3045,
    lowestObservedPrice: 2938,
    targetsObserved: [],
    researchMeta: {
      marketRegime: 'STRONG_BULLISH_TREND',
      regime15m: 'STRONG_BULLISH_TREND',
      regime1h: 'STRONG_BULLISH_TREND',
      regime4h: 'STRONG_BULLISH_TREND',
      htfAlignment: 'ALIGNED_BULLISH',
      hierarchicalRegimeDecision: 'ALLOW_LONG',
      entryStrategy: 'CONFIRMED_LONG',
      liquiditySweepDetected: false,
      stopHuntDetected: false,
      visibleDepthUsdt: 50000,
      atrPct: 0.9,
      bbWidthPct: 3.1,
      entryDeviationPct: 0.12,
      bosConfirmed: true,
    },
    disclaimer: 'Research-only',
    signal_approved: false,
    execution_enabled: false,
    ...overrides,
  };
}

test('Phase 3 Audit: inspects persisted published-signals.json without fabrication or speculative SL guessing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-signal-audit-'));
  setSignalPublicationDataDirForTests(dir);
  t.after(() => {
    setSignalPublicationDataDirForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const legacy = makeFixtureSignal({ signalId: 'SIG-LEGACY-SL' });
  delete legacy.researchMeta;
  const persisted = [makeFixtureSignal(), legacy];
  fs.writeFileSync(
    path.join(dir, 'published-signals.json'),
    JSON.stringify({ version: 1, updatedAt: '2026-08-01T12:00:00.000Z', signals: persisted, auditLog: [] })
  );

  const report = getStoredSignalQualityAudit();

  assert.equal(report.datasetType, 'HISTORICAL_SIGNAL_QUALITY_AUDIT');
  assert.equal(report.segregatedFromOptimization, true);
  assert.equal(report.datasetValidation.sharedDatasetOptimizationBlocked, true);
  assert.equal(report.signal_approved, false);
  assert.equal(report.execution_enabled, false);
  assert.equal(report.counts.totalPublished, persisted.length);
  assert.ok(
    report.records.some((r) => r.evidenceCompleteness === 'LEGACY_MINIMAL' && r.outcomeBucket === 'STOP_LOSS'),
    'Legacy record must exercise the UNCLASSIFIED rule below'
  );
  assert.equal(report.records.length, report.counts.totalPublished);
  assert.equal(report.lossCauseBreakdown.length, ALL_SIGNAL_LOSS_CAUSES.length);

  for (const rec of report.records) {
    assert.ok(rec.generationTimestamp);
    assert.ok(rec.exchange);
    assert.ok(rec.symbol);
    assert.ok(rec.entryZone.low > 0 && rec.entryZone.high >= rec.entryZone.low);
    assert.ok(rec.stopLoss > 0);
    assert.equal(rec.targets.length, 3);
    assert.equal(rec.verificationResult, 'PASS');
    assert.equal(rec.signal_approved, false);
    assert.equal(rec.execution_enabled, false);

    // Legacy pre-Phase-1/2 records without researchMeta and clean microstructure must stay UNCLASSIFIED
    if (rec.evidenceCompleteness === 'LEGACY_MINIMAL' && rec.outcomeBucket === 'STOP_LOSS') {
      assert.deepEqual(rec.lossCauses, ['UNCLASSIFIED']);
    }
  }
});

test('Phase 3 Audit: never infers a loss cause solely from STOP_LOSS when all checks & telemetry are clean', () => {
  const cleanSl = makeFixtureSignal({ signalId: 'SIG-CLEAN-SL' });
  const result = classifySignalLossCauses(cleanSl);
  assert.deepEqual(result.lossCauses, ['UNCLASSIFIED']);
  assert.equal(result.lossCauseEvidence[0]?.cause, 'UNCLASSIFIED');
});

test('Phase 3 Audit: classifies each of the 11 causal loss labels strictly from objective evidence', () => {
  const htfConflict = makeFixtureSignal({
    mtfStatus: 'NOT_ALIGNED',
    researchMeta: {
      ...makeFixtureSignal().researchMeta,
      regime4h: 'STRONG_BEARISH_TREND',
      htfAlignment: 'CONFLICTING_HTF',
    },
  });
  assert.ok(classifySignalLossCauses(htfConflict).lossCauses.includes('HIGHER_TIMEFRAME_CONFLICT'));

  const regimeTrans = makeFixtureSignal({
    researchMeta: {
      ...makeFixtureSignal().researchMeta,
      marketRegime: 'TRANSITION_UNCERTAIN',
      regime15m: 'TRANSITION_UNCERTAIN',
      htfAlignment: 'NEUTRAL_4H',
    },
  });
  assert.ok(classifySignalLossCauses(regimeTrans).lossCauses.includes('REGIME_TRANSITION'));

  const lateEntry = makeFixtureSignal({
    rationale: ['BOS 3000 with Entry deviation 1.15%'],
    researchMeta: {
      ...makeFixtureSignal().researchMeta,
      entryDeviationPct: 1.15,
      lateEntryDetected: true,
    },
  });
  assert.ok(classifySignalLossCauses(lateEntry).lossCauses.includes('LATE_ENTRY'));

  const failedBreakout = makeFixtureSignal({
    retestObserved: false,
    highestObservedPrice: 3008,
    researchMeta: {
      ...makeFixtureSignal().researchMeta,
      failedBreakoutDetected: true,
      earlySetupState: 'BREAKOUT_CONFIRMED',
    },
  });
  assert.ok(classifySignalLossCauses(failedBreakout).lossCauses.includes('FAILED_BREAKOUT'));

  const failedRetest = makeFixtureSignal({
    retestObserved: true,
    researchMeta: {
      ...makeFixtureSignal().researchMeta,
      failedRetestDetected: true,
      earlySetupState: 'RETEST_CONFIRMED',
    },
  });
  assert.ok(classifySignalLossCauses(failedRetest).lossCauses.includes('FAILED_RETEST'));

  const liqReversal = makeFixtureSignal({
    highestObservedPrice: 3010,
    researchMeta: {
      ...makeFixtureSignal().researchMeta,
      liquiditySweepDetected: true,
      stopHuntDetected: true,
      orderBookBias: 'ASK_DOMINANT',
    },
  });
  assert.ok(classifySignalLossCauses(liqReversal).lossCauses.includes('LIQUIDITY_REVERSAL'));

  const highVol = makeFixtureSignal({
    stopDistancePct: 5.4,
    researchMeta: {
      ...makeFixtureSignal().researchMeta,
      marketRegime: 'HIGH_VOLATILITY',
      atrPct: 3.4,
    },
  });
  assert.ok(classifySignalLossCauses(highVol).lossCauses.includes('HIGH_VOLATILITY'));

  const poorLiq = makeFixtureSignal({
    spreadBps: 11.4,
    researchMeta: {
      ...makeFixtureSignal().researchMeta,
      visibleDepthUsdt: 1800,
    },
  });
  assert.ok(classifySignalLossCauses(poorLiq).lossCauses.includes('POOR_LIQUIDITY'));

  const slippage = makeFixtureSignal({
    estimatedSlippageBps: 14.5,
  });
  assert.ok(classifySignalLossCauses(slippage).lossCauses.includes('EXCESSIVE_SLIPPAGE'));

  const funding = makeFixtureSignal({
    adverseFundingCostBps: 7.8,
  });
  assert.ok(classifySignalLossCauses(funding).lossCauses.includes('ADVERSE_FUNDING'));

  const structuralInv = makeFixtureSignal({
    state: 'INVALIDATED',
    resolvedOutcome: 'INVALIDATED',
    researchMeta: {
      ...makeFixtureSignal().researchMeta,
      opposingChochDetected: true,
      structuralInvalidated: true,
    },
  });
  assert.ok(classifySignalLossCauses(structuralInv).lossCauses.includes('STRUCTURAL_INVALIDATION'));
});

test('Phase 3 Audit: supports multi-cause attribution, MAE/MFE, and all required lifecycle buckets & breakdowns', () => {
  const winT3 = makeFixtureSignal({
    signalId: 'SIG-WIN-T3',
    canonicalAssetId: 'BTC',
    preferredExchange: 'okx',
    preferredSymbol: 'BTC-USDT-SWAP',
    timeframe: '1h',
    state: 'TARGET_3_OBSERVED',
    resolvedOutcome: 'TARGET_3',
    targetsObserved: ['T1', 'T2', 'T3'],
    highestObservedPrice: 3190,
    lowestObservedPrice: 2985,
  });

  const multiLoss = makeFixtureSignal({
    signalId: 'SIG-MULTI-LOSS',
    canonicalAssetId: 'SOL',
    preferredExchange: 'bybit',
    preferredSymbol: 'SOLUSDT',
    timeframe: '15m',
    spreadBps: 9.8,
    estimatedSlippageBps: 13.2,
    adverseFundingCostBps: 6.4,
    mtfStatus: 'NOT_ALIGNED',
    highestObservedPrice: 3015,
    lowestObservedPrice: 2939,
    researchMeta: {
      ...makeFixtureSignal().researchMeta,
      regime4h: 'STRONG_BEARISH_TREND',
      entryStrategy: 'LATE_MOMENTUM_LONG',
      lateEntryDetected: true,
      entryDeviationPct: 1.05,
    },
  });

  const expired = makeFixtureSignal({
    signalId: 'SIG-EXPIRED',
    canonicalAssetId: 'ARB',
    preferredExchange: 'bitget',
    preferredSymbol: 'ARBUSDT',
    state: 'EXPIRED',
    resolvedOutcome: 'EXPIRED',
    entryObservedAt: null,
    entryObservedPrice: null,
  });

  const ambiguous = makeFixtureSignal({
    signalId: 'SIG-AMBIG',
    canonicalAssetId: 'DOGE',
    preferredExchange: 'binance',
    state: 'AMBIGUOUS',
    resolvedOutcome: 'AMBIGUOUS',
  });

  const invalidated = makeFixtureSignal({
    signalId: 'SIG-INV',
    canonicalAssetId: 'OP',
    preferredExchange: 'okx',
    state: 'INVALIDATED',
    resolvedOutcome: 'INVALIDATED',
    entryObservedAt: null,
    entryObservedPrice: null,
    researchMeta: {
      ...makeFixtureSignal().researchMeta,
      structuralInvalidated: true,
    },
  });

  const report = evaluateSignalQualityAudit([winT3, multiLoss, expired, ambiguous, invalidated]);

  assert.equal(report.counts.totalPublished, 5);
  assert.equal(report.counts.winningResolvedTargets, 1);
  assert.equal(report.counts.stopLossOutcomes, 1);
  assert.equal(report.counts.expiredSignals, 1);
  assert.equal(report.counts.ambiguousSignals, 1);
  assert.equal(report.counts.invalidatedSignals, 1);

  const auditedMulti = report.records.find((r) => r.signalId === 'SIG-MULTI-LOSS');
  assert.ok(auditedMulti);
  assert.ok(auditedMulti.lossCauses.includes('HIGHER_TIMEFRAME_CONFLICT'));
  assert.ok(auditedMulti.lossCauses.includes('LATE_ENTRY'));
  assert.ok(auditedMulti.lossCauses.includes('POOR_LIQUIDITY'));
  assert.ok(auditedMulti.lossCauses.includes('EXCESSIVE_SLIPPAGE'));
  assert.ok(auditedMulti.lossCauses.includes('ADVERSE_FUNDING'));
  assert.ok(!auditedMulti.lossCauses.includes('UNCLASSIFIED'));
  assert.equal(auditedMulti.realizedR, -1);
  assert.equal(auditedMulti.maeR, 1.02);
  assert.equal(auditedMulti.mfeR, 0.25);

  const auditedWin = auditSinglePublishedSignal(winT3);
  assert.deepEqual(auditedWin.lossCauses, []);
  assert.equal(auditedWin.outcomeBucket, 'WINNING_TARGETS');
  assert.equal(auditedWin.achievedTargetRR, 3);
  assert.equal(auditedWin.realizedR, 2.25);

  assert.ok(report.byRegime.length >= 1);
  assert.ok(report.byExchange.length >= 3);
  assert.ok(report.byTimeframe.length >= 2);
  assert.ok(report.byStrategy.length >= 2);

  // Outcome & loss-cause filters
  const filteredSlippage = evaluateSignalQualityAudit(
    [winT3, multiLoss, expired, ambiguous, invalidated],
    { outcomeBucket: 'STOP_LOSS', lossCause: 'EXCESSIVE_SLIPPAGE' }
  );
  assert.equal(filteredSlippage.records.length, 1);
  assert.equal(filteredSlippage.records[0].signalId, 'SIG-MULTI-LOSS');
});

test('Phase 3 Audit: enforces strict optimization vs validation dataset isolation', () => {
  const inSample1 = makeFixtureSignal({
    signalId: 'SIG-OPT-1',
    publishedAt: '2026-07-01T00:00:00.000Z',
    state: 'TARGET_3_OBSERVED',
    resolvedOutcome: 'TARGET_3',
    targetsObserved: ['T1', 'T2', 'T3'],
  });
  const oosVal1 = makeFixtureSignal({
    signalId: 'SIG-OOS-1',
    publishedAt: '2026-08-10T00:00:00.000Z',
    state: 'STOP_LOSS_OBSERVED',
    resolvedOutcome: 'STOP_LOSS',
    estimatedSlippageBps: 15,
  });

  const isolated = evaluateSignalQualityAudit([inSample1, oosVal1], {
    optimizationSignalIds: ['SIG-OPT-1'],
  });

  assert.equal(isolated.datasetValidation.splitMode, 'EXPLICIT_HOLDOUT_SPLIT');
  assert.equal(isolated.datasetValidation.sharedDatasetOptimizationBlocked, true);
  assert.equal(isolated.datasetValidation.optimizationExcludedCount, 1);
  assert.deepEqual(isolated.datasetValidation.overlapSignalIds, ['SIG-OPT-1']);
  assert.equal(isolated.datasetValidation.validationSignalCount, 1);
  assert.equal(isolated.counts.totalPublished, 1);
  assert.equal(isolated.records[0].signalId, 'SIG-OOS-1');
});

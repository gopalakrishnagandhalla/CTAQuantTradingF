import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSignalReplayReport } from '../server/engines/signalReplay.ts';
import type { OhlcvCandle, PublishedResearchSignal } from '../src/types/market.ts';

function buildTestCandles(startMs: number, count: number, stepMs = 15 * 60_000): OhlcvCandle[] {
  const out: OhlcvCandle[] = [];
  for (let i = 0; i < count; i += 1) {
    const openTime = startMs + i * stepMs;
    const closeTime = openTime + stepMs - 1;
    const base = 100 + i * 0.2;
    out.push({
      openTime,
      closeTime,
      open: base,
      high: base + 0.8,
      low: base - 0.6,
      close: base + 0.3,
      volume: 1500 + i * 25,
      quoteVolume: (1500 + i * 25) * (base + 0.3),
      isClosed: true,
    });
  }
  return out;
}

function makeReplaySignal(params: {
  signalId: string;
  direction: 'LONG' | 'SHORT';
  state: PublishedResearchSignal['state'];
  resolvedOutcome: PublishedResearchSignal['resolvedOutcome'];
  targetsObserved: Array<'T1' | 'T2' | 'T3'>;
  publishedAt: string;
  updatedAt: string;
  stateHistory: PublishedResearchSignal['stateHistory'];
  entryObservedAt?: string | null;
  entryObservedPrice?: number | null;
}): PublishedResearchSignal {
  const isLong = params.direction === 'LONG';
  return {
    signalId: params.signalId,
    pipelineRunId: 'PIPE-REPLAY-TEST',
    verificationId: 'VER-REPLAY-TEST',
    configVersion: 1,
    configHash: 'replayhash01',
    canonicalAssetId: 'BTC',
    assetName: 'Bitcoin',
    preferredExchange: 'okx',
    preferredSymbol: 'BTC-USDT-SWAP',
    profiles: ['MAJOR_COINS'],
    timeframe: '15m',
    direction: params.direction,
    state: params.state,
    publishedAt: params.publishedAt,
    updatedAt: params.updatedAt,
    expiresAt: '2026-12-20T00:00:00.000Z',
    cooldownUntil: '2026-12-16T05:00:00.000Z',
    entryZoneLow: 99,
    entryZoneHigh: 101,
    referenceEntry: 100,
    entryTrigger: 'Synthetic replay zone',
    invalidationPrice: isLong ? 98.5 : 101.5,
    stopLossReference: isLong ? 98 : 102,
    stopDistancePct: 2.0,
    primaryTargetPrice: isLong ? 106 : 94,
    riskRewardRatio: 3.0,
    targets: [
      {
        level: 'T1',
        label: 'T1 (1R)',
        price: isLong ? 102 : 98,
        distancePct: 2.0,
        rrMultiple: 1.0,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
      {
        level: 'T2',
        label: 'T2 (2R)',
        price: isLong ? 104 : 96,
        distancePct: 4.0,
        rrMultiple: 2.0,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
      {
        level: 'T3',
        label: 'T3 (3R)',
        price: isLong ? 106 : 94,
        distancePct: 6.0,
        rrMultiple: 3.0,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
    ],
    mtfStatus: 'ALIGNED',
    confluenceAligned: 4,
    retestObserved: true,
    rationale: ['Synthetic test alignment'],
    invalidationConditions: ['Synthetic invalidation'],
    entryObservedAt: params.entryObservedAt ?? null,
    entryObservedPrice: params.entryObservedPrice ?? null,
    targetsObserved: params.targetsObserved,
    highestObservedPrice: isLong ? 106 : 100,
    lowestObservedPrice: isLong ? 98 : 94,
    resolvedOutcome: params.resolvedOutcome,
    lastMonitoredAt: params.updatedAt,
    stateHistory: params.stateHistory,
    spreadBps: 2,
    estimatedSlippageBps: 3,
    adverseFundingCostBps: 1,
    disclaimer: 'SYNTHETIC TEST FIXTURE ONLY',
    signal_approved: false,
    execution_enabled: false,
  };
}

test('buildSignalReplayReport maps LONG T3 full-target markers to exact candle indices', () => {
  const stepMs = 15 * 60_000;
  const baseMs = Date.parse('2026-12-16T00:00:00.000Z');
  const candles = buildTestCandles(baseMs, 40, stepMs);

  const pubAt = new Date(candles[5].openTime + 60_000).toISOString();
  const entryAt = new Date(candles[8].openTime + 60_000).toISOString();
  const t1At = new Date(candles[14].openTime + 60_000).toISOString();
  const t2At = new Date(candles[22].openTime + 60_000).toISOString();
  const t3At = new Date(candles[31].openTime + 60_000).toISOString();

  const signal = makeReplaySignal({
    signalId: 'SIG-REPLAY-LONG-T3',
    direction: 'LONG',
    state: 'TARGET_3_OBSERVED',
    resolvedOutcome: 'TARGET_3',
    targetsObserved: ['T1', 'T2', 'T3'],
    publishedAt: pubAt,
    updatedAt: t3At,
    entryObservedAt: entryAt,
    entryObservedPrice: 100.2,
    stateHistory: [
      { at: entryAt, fromState: 'PENDING_ENTRY', toState: 'ACTIVE_MONITORING', reason: 'Entry zone hit', observedPrice: 100.2 },
      { at: t1At, fromState: 'ACTIVE_MONITORING', toState: 'TARGET_1_OBSERVED', reason: 'T1 hit', observedPrice: 102.1 },
      { at: t2At, fromState: 'TARGET_1_OBSERVED', toState: 'TARGET_2_OBSERVED', reason: 'T2 hit', observedPrice: 104.2 },
      { at: t3At, fromState: 'TARGET_2_OBSERVED', toState: 'TARGET_3_OBSERVED', reason: 'T3 hit', observedPrice: 106.3 },
    ],
  });

  const report = buildSignalReplayReport({
    signal,
    candles,
    candlesSource: 'LIVE_EXCHANGE',
  });

  assert.equal(report.candlesSource, 'LIVE_EXCHANGE');
  assert.equal(report.candles.length, 40);
  assert.equal(report.realizedR, 2.0);
  assert.equal(report.achievedTargetRR, 3.0);
  assert.equal(report.signal_approved, false);
  assert.equal(report.execution_enabled, false);

  const byKind = Object.fromEntries(report.markers.map((m) => [m.kind, m.candleIndex]));
  assert.equal(byKind.PUBLISHED, 5);
  assert.equal(byKind.ENTRY, 8);
  assert.equal(byKind.T1, 14);
  assert.equal(byKind.T2, 22);
  assert.equal(byKind.T3, 31);
});

test('buildSignalReplayReport maps SHORT STOP_LOSS markers cleanly and computes -1.0R', () => {
  const stepMs = 15 * 60_000;
  const baseMs = Date.parse('2026-12-16T00:00:00.000Z');
  const candles = buildTestCandles(baseMs, 30, stepMs);

  const pubAt = new Date(candles[4].openTime + 60_000).toISOString();
  const entryAt = new Date(candles[7].openTime + 60_000).toISOString();
  const slAt = new Date(candles[18].openTime + 60_000).toISOString();

  const signal = makeReplaySignal({
    signalId: 'SIG-REPLAY-SHORT-SL',
    direction: 'SHORT',
    state: 'STOP_LOSS_OBSERVED',
    resolvedOutcome: 'STOP_LOSS',
    targetsObserved: [],
    publishedAt: pubAt,
    updatedAt: slAt,
    entryObservedAt: entryAt,
    entryObservedPrice: 100.0,
    stateHistory: [
      { at: entryAt, fromState: 'PENDING_ENTRY', toState: 'ACTIVE_MONITORING', reason: 'Entry hit', observedPrice: 100.0 },
      { at: slAt, fromState: 'ACTIVE_MONITORING', toState: 'STOP_LOSS_OBSERVED', reason: 'SL hit', observedPrice: 102.2 },
    ],
  });

  const report = buildSignalReplayReport({
    signal,
    candles,
    candlesSource: 'HISTORICAL_CACHE',
  });

  assert.equal(report.candlesSource, 'HISTORICAL_CACHE');
  assert.equal(report.realizedR, -1.0);
  assert.equal(report.achievedTargetRR, null);

  const slMarker = report.markers.find((m) => m.kind === 'STOP_LOSS');
  assert.ok(slMarker);
  assert.equal(slMarker.candleIndex, 18);
  assert.equal(slMarker.tone, 'rose');
});

test('buildSignalReplayReport handles unavailable candles gracefully without throwing', () => {
  const pubAt = '2026-12-16T01:00:00.000Z';
  const signal = makeReplaySignal({
    signalId: 'SIG-REPLAY-EMPTY',
    direction: 'LONG',
    state: 'EXPIRED',
    resolvedOutcome: 'EXPIRED',
    targetsObserved: [],
    publishedAt: pubAt,
    updatedAt: '2026-12-16T05:00:00.000Z',
    stateHistory: [
      { at: '2026-12-16T05:00:00.000Z', fromState: 'PENDING_ENTRY', toState: 'EXPIRED', reason: 'TTL elapsed', observedPrice: null },
    ],
  });

  const report = buildSignalReplayReport({
    signal,
    candles: [],
    candlesSource: 'LIVE_EXCHANGE',
  });

  assert.equal(report.candlesSource, 'UNAVAILABLE');
  assert.equal(report.candles.length, 0);
  assert.ok(report.markers.length >= 2);
  for (const m of report.markers) {
    assert.equal(m.candleIndex, null);
  }
});

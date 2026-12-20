import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computeAutomatedSignalPerformance,
  computeConservativeOutcomeR,
  computeSignalExcursionR,
  computeStoredSignalPerformance,
  computeTelegramSignalScorecard,
} from '../server/engines/signalPerformanceEngine.ts';
import { evaluateCandidatePipelineFromSnapshot } from '../server/engines/signalPipeline.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import type { VenueSnapshotInput } from '../server/engines/venueSelector.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../server/storage/signalConfigStore.ts';
import {
  applySignalLifecycleUpdate,
  clearSignalPublicationStoreForTests,
  closePublishedSignalManually,
  publishPipelineRunSignals,
  setSignalPublicationDataDirForTests,
} from '../server/storage/signalPublicationStore.ts';
import {
  SUPPORTED_EXCHANGES,
  TIMEFRAME_MS,
  type AutomatedCandidateDescriptor,
  type AutomatedPipelineCandidateResult,
  type AutomatedPipelineRunResult,
  type CandidateProfileTag,
  type ExchangeId,
  type FundingSnapshot,
  type NormalizedContract,
  type OhlcvCandle,
  type OrderBookSnapshot,
  type PrimaryTimeframe,
  type PublishedResearchSignal,
  type SignalLifecycleState,
  type SignalNotificationRecord,
  type SignalResolvedOutcome,
  type Timeframe,
} from '../src/types/market.ts';

// SYNTHETIC TEST FIXTURES — strictly for deterministic Phase J segregated performance analytics tests.

function makeSyntheticSignal(params: {
  signalId: string;
  asset?: string;
  direction: 'LONG' | 'SHORT';
  exchange?: ExchangeId;
  timeframe?: PrimaryTimeframe;
  profiles?: CandidateProfileTag[];
  state: SignalLifecycleState;
  resolvedOutcome?: SignalResolvedOutcome | null;
  entryObservedAt?: string | null;
  entryObservedPrice?: number | null;
  highestObservedPrice?: number | null;
  lowestObservedPrice?: number | null;
  targetsObserved?: Array<'T1' | 'T2' | 'T3'>;
  spreadBps?: number;
  slippageBps?: number;
  fundingBps?: number;
}): PublishedResearchSignal {
  const isLong = params.direction === 'LONG';
  const nowIso = '2026-06-20T12:00:00.000Z';
  const asset = params.asset ?? 'SOL';
  const exchange = params.exchange ?? 'okx';
  const symbol = exchange === 'okx' ? `${asset}-USDT-SWAP` : `${asset}USDT`;

  return {
    signalId: params.signalId,
    pipelineRunId: 'PIPE-SYNTH-J',
    verificationId: 'VER-SYNTH-J',
    configVersion: 1,
    configHash: 'synthhashphasej',
    canonicalAssetId: asset,
    assetName: asset,
    profiles: params.profiles ?? ['MAJOR_COINS'],
    preferredExchange: exchange,
    preferredSymbol: symbol,
    timeframe: params.timeframe ?? '15m',
    direction: params.direction,
    state: params.state,
    publishedAt: nowIso,
    expiresAt: '2026-06-20T16:00:00.000Z',
    cooldownUntil: '2026-06-20T13:00:00.000Z',
    updatedAt: nowIso,
    referenceEntry: 100,
    entryZoneLow: 99.5,
    entryZoneHigh: 100.5,
    entryTrigger: 'Synthetic zone',
    invalidationPrice: isLong ? 98.5 : 101.5,
    stopLossReference: isLong ? 98 : 102, // risk = 2.0
    stopDistancePct: 2.0,
    targets: isLong
      ? [
          {
            level: 'T1',
            label: 'T1 (1R)',
            price: 102,
            rrMultiple: 1.0,
            distancePct: 2.0,
            basis: 'RISK_MULTIPLE_PROJECTION',
            structuralRef: null,
            verified: true,
          },
          {
            level: 'T2',
            label: 'T2 (2R)',
            price: 104,
            rrMultiple: 2.0,
            distancePct: 4.0,
            basis: 'RISK_MULTIPLE_PROJECTION',
            structuralRef: null,
            verified: true,
          },
          {
            level: 'T3',
            label: 'T3 (3R)',
            price: 106,
            rrMultiple: 3.0,
            distancePct: 6.0,
            basis: 'RISK_MULTIPLE_PROJECTION',
            structuralRef: null,
            verified: true,
          },
        ]
      : [
          {
            level: 'T1',
            label: 'T1 (1R)',
            price: 98,
            rrMultiple: 1.0,
            distancePct: 2.0,
            basis: 'RISK_MULTIPLE_PROJECTION',
            structuralRef: null,
            verified: true,
          },
          {
            level: 'T2',
            label: 'T2 (2R)',
            price: 96,
            rrMultiple: 2.0,
            distancePct: 4.0,
            basis: 'RISK_MULTIPLE_PROJECTION',
            structuralRef: null,
            verified: true,
          },
          {
            level: 'T3',
            label: 'T3 (3R)',
            price: 94,
            rrMultiple: 3.0,
            distancePct: 6.0,
            basis: 'RISK_MULTIPLE_PROJECTION',
            structuralRef: null,
            verified: true,
          },
        ],
    primaryTargetPrice: isLong ? 106 : 94,
    riskRewardRatio: 3.0,
    spreadBps: params.spreadBps ?? 1.5,
    estimatedSlippageBps: params.slippageBps ?? 2.5,
    adverseFundingCostBps: params.fundingBps ?? 0.5,
    mtfStatus: 'ALIGNED',
    confluenceAligned: 4,
    retestObserved: true,
    rationale: ['Synthetic Phase J fixture'],
    invalidationConditions: ['Synthetic invalidation'],
    stateHistory: [{ fromState: null, toState: 'PUBLISHED', at: nowIso, reason: 'Synthetic publish' }],
    entryObservedAt: params.entryObservedAt ?? null,
    entryObservedPrice: params.entryObservedPrice ?? null,
    highestObservedPrice: params.highestObservedPrice ?? null,
    lowestObservedPrice: params.lowestObservedPrice ?? null,
    targetsObserved: params.targetsObserved ?? [],
    resolvedOutcome: params.resolvedOutcome ?? null,
    disclaimer: 'SYNTHETIC TEST FIXTURE ONLY',
    signal_approved: false,
    execution_enabled: false,
  };
}

test('Phase J Performance Engine: returns null rates on empty dataset and excludes EXPIRED/INVALIDATED/AMBIGUOUS/MANUAL_CLOSED from decisive outcomes', () => {
  const empty = computeAutomatedSignalPerformance([]);
  assert.equal(empty.datasetType, 'AUTOMATED_RESEARCH_SIGNALS_ONLY');
  assert.equal(empty.segregatedFromPaperAndBacktest, true);
  assert.equal(empty.signal_approved, false);
  assert.equal(empty.execution_enabled, false);
  assert.equal(empty.summary.totalPublished, 0);
  assert.equal(empty.summary.targetReachedBeforeStopPct, null);
  assert.equal(empty.summary.avgConservativeR, null);
  assert.equal(empty.summary.entryTriggerRatePct, null);

  // Non-decisive signals MUST NOT inflate win/loss counts
  const nonDecisive = [
    makeSyntheticSignal({ signalId: 'SIG-J1-EXP', direction: 'LONG', state: 'EXPIRED', resolvedOutcome: 'EXPIRED' }),
    makeSyntheticSignal({
      signalId: 'SIG-J1-INV',
      direction: 'SHORT',
      state: 'INVALIDATED',
      resolvedOutcome: 'INVALIDATED',
    }),
    makeSyntheticSignal({
      signalId: 'SIG-J1-AMB',
      direction: 'LONG',
      state: 'AMBIGUOUS',
      resolvedOutcome: 'AMBIGUOUS',
      entryObservedAt: '2026-06-20T12:15:00.000Z',
      entryObservedPrice: 100,
    }),
    makeSyntheticSignal({
      signalId: 'SIG-J1-CLS',
      direction: 'LONG',
      state: 'CLOSED',
      resolvedOutcome: 'MANUAL_CLOSED',
      entryObservedAt: '2026-06-20T12:15:00.000Z',
      entryObservedPrice: 100,
    }),
  ];

  const report = computeAutomatedSignalPerformance(nonDecisive);
  assert.equal(report.summary.totalPublished, 4);
  assert.equal(report.summary.triggeredCount, 2);
  assert.equal(report.summary.resolvedDecisiveCount, 0);
  assert.equal(report.summary.expiredCount, 1);
  assert.equal(report.summary.invalidatedCount, 1);
  assert.equal(report.summary.ambiguousCount, 1);
  assert.equal(report.summary.manualClosedCount, 1);
  assert.equal(report.summary.targetReachedBeforeStopPct, null);
  assert.equal(report.summary.pureStopLossRatePct, null);
  assert.equal(report.summary.avgConservativeR, null);
  assert.equal(report.summary.ambiguousRateOfTriggeredPct, 50);
});

test('Phase J Performance Engine: computes exact T1/T2/T3 rates, conservative equal-thirds R, profit factor, and MFE/MAE excursions', () => {
  const sigT3 = makeSyntheticSignal({
    signalId: 'SIG-J2-T3',
    direction: 'LONG',
    state: 'TARGET_3_OBSERVED',
    resolvedOutcome: 'TARGET_3',
    entryObservedAt: '2026-06-20T12:15:00.000Z',
    entryObservedPrice: 100,
    highestObservedPrice: 107, // +3.5R MFE (risk = 2)
    lowestObservedPrice: 99.5, // 0.25R MAE
    targetsObserved: ['T1', 'T2', 'T3'],
    spreadBps: 1.0,
    slippageBps: 2.0,
    fundingBps: 0.4,
  });

  const sigT2Partial = makeSyntheticSignal({
    signalId: 'SIG-J2-T2P',
    direction: 'SHORT',
    state: 'STOP_LOSS_OBSERVED',
    resolvedOutcome: 'TARGET_2_PARTIAL_STOP',
    entryObservedAt: '2026-06-20T12:15:00.000Z',
    entryObservedPrice: 100,
    highestObservedPrice: 102, // 1.0R MAE
    lowestObservedPrice: 95.5, // 2.25R MFE
    targetsObserved: ['T1', 'T2'],
    spreadBps: 2.0,
    slippageBps: 3.0,
    fundingBps: 0.6,
  });

  const sigT1Partial = makeSyntheticSignal({
    signalId: 'SIG-J2-T1P',
    direction: 'LONG',
    state: 'STOP_LOSS_OBSERVED',
    resolvedOutcome: 'TARGET_1_PARTIAL_STOP',
    entryObservedAt: '2026-06-20T12:15:00.000Z',
    entryObservedPrice: 100,
    highestObservedPrice: 102.5, // 1.25R MFE
    lowestObservedPrice: 98, // 1.0R MAE
    targetsObserved: ['T1'],
    spreadBps: 1.5,
    slippageBps: 2.5,
    fundingBps: 0.5,
  });

  const sigSL = makeSyntheticSignal({
    signalId: 'SIG-J2-SL',
    direction: 'SHORT',
    state: 'STOP_LOSS_OBSERVED',
    resolvedOutcome: 'STOP_LOSS',
    entryObservedAt: '2026-06-20T12:15:00.000Z',
    entryObservedPrice: 100,
    highestObservedPrice: 102, // 1.0R MAE
    lowestObservedPrice: 99.6, // 0.2R MFE
    targetsObserved: [],
    spreadBps: 1.5,
    slippageBps: 2.5,
    fundingBps: 0.5,
  });

  // Verify individual deterministic formulas
  assert.equal(computeConservativeOutcomeR(sigT3), 2.0); // (1+2+3)/3
  assert.equal(computeConservativeOutcomeR(sigT2Partial), 0.67); // (1+2-1)/3 = 0.6667
  assert.equal(computeConservativeOutcomeR(sigT1Partial), -0.33); // (1-2)/3 = -0.3333
  assert.equal(computeConservativeOutcomeR(sigSL), -1.0);

  assert.deepEqual(computeSignalExcursionR(sigT3), { mfeR: 3.5, maeR: 0.25 });
  assert.deepEqual(computeSignalExcursionR(sigT2Partial), { mfeR: 2.25, maeR: 1.0 });

  const report = computeAutomatedSignalPerformance([sigT3, sigT2Partial, sigT1Partial, sigSL]);
  const s = report.summary;

  assert.equal(s.totalPublished, 4);
  assert.equal(s.triggeredCount, 4);
  assert.equal(s.resolvedDecisiveCount, 4);
  assert.equal(s.t1ObservedCount, 3);
  assert.equal(s.t2ObservedCount, 2);
  assert.equal(s.t3ObservedCount, 1);
  assert.equal(s.t1HitRateOfTriggeredPct, 75);
  assert.equal(s.t2HitRateOfTriggeredPct, 50);
  assert.equal(s.t3HitRateOfTriggeredPct, 25);
  assert.equal(s.targetReachedBeforeStopPct, 75); // 3 of 4 reached at least T1 before SL
  assert.equal(s.pureStopLossRatePct, 25);
  // Total R: 2.0 + 0.67 - 0.33 - 1.0 = +1.34; Avg R = (1.34 / 4).toFixed(2) = 0.33
  assert.equal(s.totalConservativeR, 1.34);
  assert.equal(s.avgConservativeR, 0.33);
  // Profit Factor R: (2.0 + 0.67) / (0.33 + 1.0) = 2.67 / 1.33 = 2.01
  assert.equal(s.profitFactorR, 2.01);
  assert.equal(s.avgMfeR, 1.8); // (3.5 + 2.25 + 1.25 + 0.2) / 4 = 1.80
  assert.equal(s.avgMaeR, 0.81); // (0.25 + 1.0 + 1.0 + 1.0) / 4 = 0.8125 -> 0.81
  assert.equal(s.avgSpreadBps, 1.5);
  assert.equal(s.avgSlippageBps, 2.5);
  assert.equal(s.avgAdverseFundingBps, 0.5);
});

test('Phase J Performance Engine: supports multi-dimensional filters and Direction/Exchange/Timeframe/Profile breakdowns', () => {
  const dataset = [
    makeSyntheticSignal({
      signalId: 'SIG-J3-1',
      asset: 'BTC',
      direction: 'LONG',
      exchange: 'binance',
      timeframe: '15m',
      profiles: ['MAJOR_COINS'],
      state: 'TARGET_3_OBSERVED',
      resolvedOutcome: 'TARGET_3',
      entryObservedAt: '2026-06-20T12:15:00.000Z',
      entryObservedPrice: 100,
      targetsObserved: ['T1', 'T2', 'T3'],
    }),
    makeSyntheticSignal({
      signalId: 'SIG-J3-2',
      asset: 'SMALL1',
      direction: 'SHORT',
      exchange: 'bybit',
      timeframe: '1h',
      profiles: ['SMALL_CAP_FUTURES'],
      state: 'STOP_LOSS_OBSERVED',
      resolvedOutcome: 'STOP_LOSS',
      entryObservedAt: '2026-06-20T12:15:00.000Z',
      entryObservedPrice: 100,
      targetsObserved: [],
    }),
    makeSyntheticSignal({
      signalId: 'SIG-J3-3',
      asset: 'ETH',
      direction: 'LONG',
      exchange: 'okx',
      timeframe: '15m',
      profiles: ['MAJOR_COINS'],
      state: 'ACTIVE_MONITORING',
      entryObservedAt: '2026-06-20T12:15:00.000Z',
      entryObservedPrice: 100,
    }),
  ];

  const full = computeAutomatedSignalPerformance(dataset);
  assert.equal(full.byDirection.length, 2);
  assert.equal(full.byExchange.length, 3);
  assert.equal(full.byTimeframe.length, 2);
  assert.equal(full.byProfile.length, 2);
  assert.equal(full.byState.TARGET_3_OBSERVED, 1);
  assert.equal(full.byState.STOP_LOSS_OBSERVED, 1);
  assert.equal(full.byState.ACTIVE_MONITORING, 1);

  const majorOnly = computeAutomatedSignalPerformance(dataset, {
    profile: 'MAJOR_COINS',
    direction: 'LONG',
    timeframe: '15m',
  });
  assert.equal(majorOnly.summary.totalPublished, 2);
  assert.equal(majorOnly.summary.activeCount, 1);
  assert.equal(majorOnly.summary.resolvedDecisiveCount, 1);
  assert.equal(majorOnly.summary.targetReachedBeforeStopPct, 100);
  assert.equal(majorOnly.filtersApplied.profile, 'MAJOR_COINS');
  assert.equal(majorOnly.filtersApplied.direction, 'LONG');
  assert.equal(majorOnly.filtersApplied.timeframe, '15m');

  const bybitOnly = computeAutomatedSignalPerformance(dataset, { exchange: 'bybit' });
  assert.equal(bybitOnly.summary.totalPublished, 1);
  assert.equal(bybitOnly.summary.pureStopLossCount, 1);
  assert.equal(bybitOnly.summary.avgConservativeR, -1.0);
});

function buildSyntheticTrendCandles(params: {
  count: number;
  timeframe: Timeframe;
  direction: 'UP' | 'DOWN';
  nowMs: number;
}): OhlcvCandle[] {
  const { count, timeframe, direction, nowMs } = params;
  const tfMs = TIMEFRAME_MS[timeframe];
  const lastClosedOpen = nowMs - 15_000 - tfMs;
  const start = lastClosedOpen - (count - 1) * tfMs;
  const candles: OhlcvCandle[] = [];
  const sign = direction === 'UP' ? 1 : -1;
  let price = direction === 'UP' ? 200 : 300;
  const mainCount = count - 3;

  for (let i = 0; i < mainCount; i += 1) {
    const openTime = start + i * tfMs;
    const closeTime = openTime + tfMs;
    const phase = i % 10;
    const step = phase < 6 ? 1.15 * sign : -0.95 * sign;
    const open = price;
    const close = Math.max(10, price + step);
    candles.push({
      openTime,
      closeTime,
      open,
      high: Math.max(open, close) + 0.45,
      low: Math.max(5, Math.min(open, close) - 0.45),
      close,
      volume: 1000,
      quoteVolume: 1000 * close,
      isClosed: true,
    });
    price = close;
  }

  const interimStruct = analyzeMarketStructure(candles);
  const refLevel =
    direction === 'UP'
      ? (interimStruct.recentSwingHigh?.price ?? price + 1.5)
      : (interimStruct.recentSwingLow?.price ?? price - 1.5);

  const b1Open = price;
  const b1Close = direction === 'UP' ? Math.max(price + 1.2, refLevel + 1.1) : Math.min(price - 1.2, refLevel - 1.1);
  candles.push({
    openTime: start + mainCount * tfMs,
    closeTime: start + (mainCount + 1) * tfMs,
    open: b1Open,
    high: Math.max(b1Open, b1Close) + 0.35,
    low: Math.min(b1Open, b1Close) - 0.35,
    close: b1Close,
    volume: 1350,
    quoteVolume: 1350 * b1Close,
    isClosed: true,
  });

  const b2Open = b1Close;
  const b2Close = direction === 'UP' ? refLevel + 0.9 : refLevel - 0.9;
  candles.push({
    openTime: start + (mainCount + 1) * tfMs,
    closeTime: start + (mainCount + 2) * tfMs,
    open: b2Open,
    high: direction === 'UP' ? Math.max(b2Open, b2Close) + 0.35 : refLevel + 0.15,
    low: direction === 'UP' ? refLevel - 0.15 : Math.min(b2Open, b2Close) - 0.35,
    close: b2Close,
    volume: 1450,
    quoteVolume: 1450 * b2Close,
    isClosed: true,
  });

  const b3Open = b2Close;
  const b3Close = direction === 'UP' ? b2Close + 1.05 : b2Close - 1.05;
  candles.push({
    openTime: start + (mainCount + 2) * tfMs,
    closeTime: start + (mainCount + 3) * tfMs,
    open: b3Open,
    high: Math.max(b3Open, b3Close) + 0.35,
    low: Math.min(b3Open, b3Close) - 0.35,
    close: b3Close,
    volume: 1600,
    quoteVolume: 1600 * b3Close,
    isClosed: true,
  });

  return candles;
}

function makeVenue(exchange: ExchangeId, base: string, mid: number, nowMs: number): VenueSnapshotInput {
  const symbol = exchange === 'okx' ? `${base}-USDT-SWAP` : `${base}USDT`;
  const contract: NormalizedContract = {
    exchange,
    exchangeSymbol: symbol,
    canonicalAssetId: base,
    baseCurrency: base,
    quoteCurrency: 'USDT',
    settlementCurrency: 'USDT',
    contractType: 'PERPETUAL',
    active: true,
    contractMultiplier: 1,
    contractValueCurrency: base,
    quantityUnit: 'BASE',
    quantityNormalized: true,
    tickSize: 0.01,
    quantityStep: 0.01,
    minOrderQty: 0.01,
    maxOrderQty: 100000,
    minNotional: 5,
    verified: true,
    verificationIssues: [],
    source: 'SYNTHETIC_TEST_FIXTURE',
    fetchedAt: new Date(nowMs).toISOString(),
  };
  const bid = Number((mid * 0.99995).toFixed(4));
  const ask = Number((mid * 1.00005).toFixed(4));
  const qty = 2000;
  const orderBook: OrderBookSnapshot = {
    exchange,
    exchangeSymbol: symbol,
    bids: [
      { price: bid, rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((bid * qty).toFixed(2)) },
      { price: Number((bid * 0.9995).toFixed(4)), rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((bid * 0.9995 * qty).toFixed(2)) },
    ],
    asks: [
      { price: ask, rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((ask * qty).toFixed(2)) },
      { price: Number((ask * 1.0005).toFixed(4)), rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((ask * 1.0005 * qty).toFixed(2)) },
    ],
    exchangeTimestamp: nowMs - 400,
    fetchedAt: new Date(nowMs).toISOString(),
    ageMs: 400,
    quantityUnit: 'BASE',
    contractMultiplier: 1,
    quantityNormalized: true,
    source: 'SYNTHETIC_TEST_FIXTURE',
  };
  const funding: FundingSnapshot = {
    exchange,
    exchangeSymbol: symbol,
    fundingRate: 0.00005,
    nextFundingTime: nowMs + 4 * 3600_000,
    fundingIntervalHours: 8,
    exchangeTimestamp: nowMs - 400,
    fetchedAt: new Date(nowMs).toISOString(),
    source: 'SYNTHETIC_TEST_FIXTURE',
  };
  return { exchange, contract, orderBook, funding };
}

test('Phase J Persistent Store Integration: computeStoredSignalPerformance reflects persisted Phase G/H lifecycle outcomes cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-phaseJ-'));
  setSignalPublicationDataDirForTests(tmpDir);
  try {
    clearSignalPublicationStoreForTests();
    const t0 = Date.UTC(2026, 5, 22, 12, 0, 0);

    const lower = buildSyntheticTrendCandles({ count: 90, timeframe: '5m', direction: 'UP', nowMs: t0 });
    const primary = buildSyntheticTrendCandles({ count: 110, timeframe: '15m', direction: 'UP', nowMs: t0 });
    const higher = buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction: 'UP', nowMs: t0 });
    const candles4h = buildSyntheticTrendCandles({ count: 110, timeframe: '4h', direction: 'UP', nowMs: t0 });
    const mid = primary[primary.length - 1].close;

    const makeCand = (base: string): AutomatedPipelineCandidateResult => {
      const desc: AutomatedCandidateDescriptor = {
        canonicalAssetId: base,
        assetName: base,
        profiles: ['MAJOR_COINS'],
        eligible: true,
        marketCapUsd: 200_000_000_000,
        volume24hUsd: 8_000_000_000,
        currentPrice: mid,
        priceChange24hPct: 1.5,
        mappingOutcome: 'MATCHED',
        verifiedExchangeCount: 4,
        requiredExchangeCount: 4,
        verifiedExchanges: [...SUPPORTED_EXCHANGES],
        exchangeSymbols: {
          binance: `${base}USDT`,
          bybit: `${base}USDT`,
          bitget: `${base}USDT`,
          okx: `${base}-USDT-SWAP`,
        },
        category: 'Layer 1',
        rejectionReasons: [],
        evaluatedAt: new Date(t0).toISOString(),
      };
      // Explicit test-only RSI override so synthetic trend fixture focuses on stored performance aggregation
      const testCfg = structuredClone(DEFAULT_AUTO_SIGNAL_CONFIG);
      testCfg.strategy.rsiLongMaxExclusive = 75;
      testCfg.strategy.rsiShortMinExclusive = 25;
      return evaluateCandidatePipelineFromSnapshot({
        candidate: desc,
        timeframe: '15m',
        analysisExchange: 'okx',
        analysisSymbol: `${base}-USDT-SWAP`,
        lowerCandles: lower,
        primaryCandles: primary,
        higherCandles: higher,
        candles4h,
        venueSnapshots: [makeVenue('okx', base, mid, t0)],
        config: testCfg,
        nowMs: t0,
      });
    };

    const sol = makeCand('SOL');
    const btc = makeCand('BTC');
    assert.equal(sol.overallOutcome, 'QUALIFIED_RESEARCH_CANDIDATE');
    assert.equal(btc.overallOutcome, 'QUALIFIED_RESEARCH_CANDIDATE');

    const run: AutomatedPipelineRunResult = {
      pipelineRunId: 'PIPE-J4',
      discoveryId: 'DISC-J4',
      profile: 'MAJOR_COINS',
      timeframe: '15m',
      configVersion: 1,
      configHash: 'testhashj4',
      startedAt: new Date(t0).toISOString(),
      completedAt: new Date(t0).toISOString(),
      durationMs: 50,
      profileAEligible: 2,
      profileBEligible: 0,
      evaluatedCount: 2,
      qualifiedCount: 2,
      rejectedCount: 0,
      blockedCount: 0,
      noValidSignalNotice: null,
      candidates: [sol, btc],
      providerErrors: [],
      signal_approved: false,
      execution_enabled: false,
    };

    const batch = publishPipelineRunSignals(run, { config: DEFAULT_AUTO_SIGNAL_CONFIG, nowMs: t0 });
    assert.equal(batch.publishedCount, 2);
    const [sigA, sigB] = batch.publishedSignals;

    // Transition sigA to TARGET_3_OBSERVED
    applySignalLifecycleUpdate({
      signalId: sigA.signalId,
      newState: 'TARGET_3_OBSERVED',
      transitions: [
        {
          fromState: 'PUBLISHED',
          toState: 'TARGET_3_OBSERVED',
          at: new Date(t0 + 3600_000).toISOString(),
          reason: 'Synthetic T3 completion',
        },
      ],
      entryObservedAt: new Date(t0 + 900_000).toISOString(),
      entryObservedPrice: sigA.referenceEntry,
      lastMonitoredAt: new Date(t0 + 3600_000).toISOString(),
      targetsObserved: ['T1', 'T2', 'T3'],
      resolvedOutcome: 'TARGET_3',
    });

    // Archive sigB manually -> CLOSED (must not dilute decisive target rate!)
    const closedB = closePublishedSignalManually(sigB.signalId, 'Manual archival test', t0 + 1800_000);
    assert.equal(closedB.ok, true);

    const perf = computeStoredSignalPerformance({}, t0 + 3600_000);
    assert.equal(perf.summary.totalPublished, 2);
    assert.equal(perf.summary.resolvedDecisiveCount, 1);
    assert.equal(perf.summary.target3Count, 1);
    assert.equal(perf.summary.manualClosedCount, 1);
    assert.equal(perf.summary.targetReachedBeforeStopPct, 100);
    assert.equal(perf.segregatedFromPaperAndBacktest, true);
    assert.equal(perf.signal_approved, false);
    assert.equal(perf.execution_enabled, false);
  } finally {
    setSignalPublicationDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function makeSyntheticTelegramNotif(params: {
  id: string;
  signalId: string;
  eventType?: 'NEW_LONG_SIGNAL' | 'NEW_SHORT_SIGNAL' | 'TARGET_OBSERVED';
  deliveryStatus?: SignalNotificationRecord['deliveryStatus'];
  deliveryChannel?: SignalNotificationRecord['deliveryChannel'];
  isTest?: boolean;
}): SignalNotificationRecord {
  const nowIso = '2026-06-20T12:00:05.000Z';
  return {
    notificationId: params.id,
    dedupeKey: `DEDUPE-${params.id}`,
    eventType: params.eventType ?? 'NEW_LONG_SIGNAL',
    signalId: params.signalId,
    canonicalAssetId: 'SOL',
    exchange: 'okx',
    exchangeSymbol: 'SOL-USDT-SWAP',
    timeframe: '15m',
    direction: 'LONG',
    fromState: null,
    toState: 'PUBLISHED',
    message: 'Synthetic message',
    deliveryChannel: params.deliveryChannel ?? 'TELEGRAM',
    deliveryStatus: params.deliveryStatus ?? 'DELIVERED',
    attempts: 1,
    createdAt: nowIso,
    lastAttemptAt: nowIso,
    lastError: params.deliveryStatus === 'FAILED' ? 'Simulated failure' : null,
    isTest: params.isTest ?? false,
    researchOnly: true,
    signal_approved: false,
    execution_enabled: false,
  };
}

test('Telegram Scorecard: empty or non-decisive-only signals return null headline metrics without fake PnL', () => {
  const activeAndExcluded: PublishedResearchSignal[] = [
    makeSyntheticSignal({ signalId: 'SC-ACT-1', direction: 'LONG', state: 'PUBLISHED' }),
    makeSyntheticSignal({
      signalId: 'SC-ACT-2',
      direction: 'SHORT',
      state: 'ACTIVE_MONITORING',
      entryObservedAt: '2026-06-20T12:15:00.000Z',
      entryObservedPrice: 100,
    }),
    makeSyntheticSignal({
      signalId: 'SC-EXP-1',
      direction: 'LONG',
      state: 'EXPIRED',
      resolvedOutcome: 'EXPIRED',
    }),
    makeSyntheticSignal({
      signalId: 'SC-INV-1',
      direction: 'SHORT',
      state: 'INVALIDATED',
      resolvedOutcome: 'INVALIDATED',
    }),
    makeSyntheticSignal({
      signalId: 'SC-AMB-1',
      direction: 'LONG',
      state: 'AMBIGUOUS',
      resolvedOutcome: 'AMBIGUOUS',
      entryObservedAt: '2026-06-20T12:15:00.000Z',
      entryObservedPrice: 100,
    }),
    makeSyntheticSignal({
      signalId: 'SC-MAN-1',
      direction: 'LONG',
      state: 'CLOSED',
      resolvedOutcome: 'MANUAL_CLOSED',
    }),
  ];

  const report = computeTelegramSignalScorecard(activeAndExcluded, [], { riskPerSignalUsdt: 100 });
  assert.equal(report.datasetType, 'TELEGRAM_AUTOMATED_SIGNAL_SCORECARD');
  assert.equal(report.segregatedFromPaperAndBacktest, true);
  assert.equal(report.signal_approved, false);
  assert.equal(report.execution_enabled, false);

  assert.equal(report.counts.totalSignals, 6);
  assert.equal(report.counts.activeSignals, 2);
  assert.equal(report.counts.closedDecisiveTotal, 0);
  assert.equal(report.counts.excludedNonDecisive, 4);
  assert.equal(report.counts.expired, 1);
  assert.equal(report.counts.invalidated, 1);
  assert.equal(report.counts.ambiguous, 1);
  assert.equal(report.counts.manualClosed, 1);

  assert.equal(report.headline.hitRatePct, null);
  assert.equal(report.headline.avgAchievedTargetRR, null);
  assert.equal(report.headline.avgRealizedR, null);
  assert.equal(report.headline.totalPnlR, null);
  assert.equal(report.headline.totalPnlPct, null);
  assert.equal(report.headline.totalBenchmarkPnlUsdt, null);
  assert.equal(report.equityCurve.length, 0);
  assert.equal(report.recentClosedSignals.length, 0);
});

test('Telegram Scorecard: exact Hit Rate, Avg Achieved R:R, Total PnL (R, 1x %, Benchmark USDT) & equity curve', () => {
  // Synthetic fixture defaults: stopDistancePct = 2.0, T1 = 1.0R, T2 = 2.0R, T3 = 3.0R
  // Expected conservative realized R:
  //   SIG-T3:  (1 + 2 + 3)/3 = +2.00R  | achievedTargetRR = 3.0 | 1x PnL% = +4.00% | $250*2.00 = +$500.00
  //   SIG-T2:  (1 + 2 - 1)/3 = +0.67R  | achievedTargetRR = 2.0 | 1x PnL% = +1.34% | $250*0.67 = +$167.50
  //   SIG-T1:  (1 - 2)/3     = -0.33R  | achievedTargetRR = 1.0 | 1x PnL% = -0.66% | $250*-0.33 = -$82.50
  //   SIG-SL:  -1.00R                  | achievedTargetRR = 0.0 | 1x PnL% = -2.00% | $250*-1.00 = -$250.00
  // Totals across 4 closed decisive:
  //   hitRatePct = 3/4 = 75.0%
  //   fullT3RatePct = 1/4 = 25.0%
  //   netPositiveRatePct = 2/4 = 50.0%
  //   stopLossRatePct = 1/4 = 25.0%
  //   avgAchievedTargetRR (across 3 target-hitting signals) = (3 + 2 + 1) / 3 = 2.00
  //   totalPnlR = 2.00 + 0.67 - 0.33 - 1.00 = +1.34R
  //   avgRealizedR = 1.34 / 4 = +0.34R (0.335 -> 0.34)
  //   totalPnlPct = 4.00 + 1.34 - 0.66 - 2.00 = +2.68%
  //   totalBenchmarkPnlUsdt = 500 + 167.5 - 82.5 - 250 = +$335.00
  const s1: PublishedResearchSignal = {
    ...makeSyntheticSignal({
      signalId: 'SC-MIX-1',
      asset: 'BTC',
      direction: 'LONG',
      state: 'TARGET_3_OBSERVED',
      resolvedOutcome: 'TARGET_3',
      entryObservedAt: '2026-06-20T12:15:00.000Z',
      entryObservedPrice: 100,
      targetsObserved: ['T1', 'T2', 'T3'],
    }),
    updatedAt: '2026-06-20T13:00:00.000Z',
  };
  const s2: PublishedResearchSignal = {
    ...makeSyntheticSignal({
      signalId: 'SC-MIX-2',
      asset: 'ETH',
      direction: 'SHORT',
      state: 'STOP_LOSS_OBSERVED',
      resolvedOutcome: 'TARGET_2_PARTIAL_STOP',
      entryObservedAt: '2026-06-20T12:15:00.000Z',
      entryObservedPrice: 100,
      targetsObserved: ['T1', 'T2'],
    }),
    updatedAt: '2026-06-20T14:00:00.000Z',
  };
  const s3: PublishedResearchSignal = {
    ...makeSyntheticSignal({
      signalId: 'SC-MIX-3',
      asset: 'SOL',
      direction: 'LONG',
      state: 'STOP_LOSS_OBSERVED',
      resolvedOutcome: 'TARGET_1_PARTIAL_STOP',
      entryObservedAt: '2026-06-20T12:15:00.000Z',
      entryObservedPrice: 100,
      targetsObserved: ['T1'],
    }),
    updatedAt: '2026-06-20T15:00:00.000Z',
  };
  const s4: PublishedResearchSignal = {
    ...makeSyntheticSignal({
      signalId: 'SC-MIX-4',
      asset: 'AVAX',
      direction: 'SHORT',
      state: 'STOP_LOSS_OBSERVED',
      resolvedOutcome: 'STOP_LOSS',
      entryObservedAt: '2026-06-20T12:15:00.000Z',
      entryObservedPrice: 100,
      targetsObserved: [],
    }),
    updatedAt: '2026-06-20T16:00:00.000Z',
  };

  const report = computeTelegramSignalScorecard([s4, s2, s1, s3], [], {
    riskPerSignalUsdt: 250,
  });

  assert.equal(report.riskPerSignalUsdt, 250);
  assert.equal(report.counts.closedDecisiveTotal, 4);
  assert.equal(report.counts.targetHitTotal, 3);
  assert.equal(report.counts.target3Hits, 1);
  assert.equal(report.counts.target2PartialHits, 1);
  assert.equal(report.counts.target1PartialHits, 1);
  assert.equal(report.counts.pureStopLosses, 1);

  assert.equal(report.headline.hitRatePct, 75);
  assert.equal(report.headline.fullT3RatePct, 25);
  assert.equal(report.headline.netPositiveRatePct, 50);
  assert.equal(report.headline.stopLossRatePct, 25);
  assert.equal(report.headline.avgAchievedTargetRR, 2);
  assert.equal(report.headline.avgPlannedRR, 3);
  assert.equal(report.headline.totalPnlR, 1.34);
  assert.equal(report.headline.avgRealizedR, 0.33);
  assert.equal(report.headline.totalPnlPct, 2.68);
  assert.equal(report.headline.totalBenchmarkPnlUsdt, 335);
  assert.equal(report.headline.bestSignalR, 2);
  assert.equal(report.headline.worstSignalR, -1);
  assert.equal(report.headline.grossProfitR, 2.67);
  assert.equal(report.headline.grossLossR, 1.33);
  assert.equal(report.headline.profitFactorR, 2.01);

  // Equity curve must be sorted chronologically (oldest -> newest)
  assert.equal(report.equityCurve.length, 4);
  assert.deepEqual(
    report.equityCurve.map((p) => p.signalId),
    ['SC-MIX-1', 'SC-MIX-2', 'SC-MIX-3', 'SC-MIX-4']
  );
  assert.deepEqual(
    report.equityCurve.map((p) => p.cumulativeR),
    [2, 2.67, 2.34, 1.34]
  );

  // Recent closed ledger must be newest -> oldest
  assert.deepEqual(
    report.recentClosedSignals.map((r) => r.signalId),
    ['SC-MIX-4', 'SC-MIX-3', 'SC-MIX-2', 'SC-MIX-1']
  );
});

test('Telegram Scorecard: TELEGRAM_DELIVERED scope isolates confirmed non-test Telegram signal broadcasts', () => {
  const sigDeliveredWin = makeSyntheticSignal({
    signalId: 'SC-TG-WIN',
    asset: 'BTC',
    direction: 'LONG',
    state: 'TARGET_3_OBSERVED',
    resolvedOutcome: 'TARGET_3',
    entryObservedAt: '2026-06-20T12:15:00.000Z',
    entryObservedPrice: 100,
    targetsObserved: ['T1', 'T2', 'T3'],
  });
  const sigFailedNotifLoss = makeSyntheticSignal({
    signalId: 'SC-TG-FAIL',
    asset: 'ETH',
    direction: 'SHORT',
    state: 'STOP_LOSS_OBSERVED',
    resolvedOutcome: 'STOP_LOSS',
    entryObservedAt: '2026-06-20T12:15:00.000Z',
    entryObservedPrice: 100,
    targetsObserved: [],
  });
  const sigTestOnlyLoss = makeSyntheticSignal({
    signalId: 'SC-TG-TEST',
    asset: 'SOL',
    direction: 'LONG',
    state: 'STOP_LOSS_OBSERVED',
    resolvedOutcome: 'STOP_LOSS',
    entryObservedAt: '2026-06-20T12:15:00.000Z',
    entryObservedPrice: 100,
    targetsObserved: [],
  });

  const notifications: SignalNotificationRecord[] = [
    makeSyntheticTelegramNotif({
      id: 'N-1',
      signalId: 'SC-TG-WIN',
      eventType: 'NEW_LONG_SIGNAL',
      deliveryStatus: 'DELIVERED',
    }),
    makeSyntheticTelegramNotif({
      id: 'N-2',
      signalId: 'SC-TG-FAIL',
      eventType: 'NEW_SHORT_SIGNAL',
      deliveryStatus: 'FAILED',
    }),
    makeSyntheticTelegramNotif({
      id: 'N-3',
      signalId: 'SC-TG-TEST',
      eventType: 'NEW_LONG_SIGNAL',
      deliveryStatus: 'DELIVERED',
      isTest: true,
    }),
  ];

  const allScope = computeTelegramSignalScorecard(
    [sigDeliveredWin, sigFailedNotifLoss, sigTestOnlyLoss],
    notifications,
    { scope: 'ALL_AUTOMATED', riskPerSignalUsdt: 100 }
  );
  assert.equal(allScope.counts.closedDecisiveTotal, 3);
  assert.equal(allScope.telegramCoverage.telegramDeliveredSignalsCount, 1);
  assert.equal(allScope.telegramCoverage.telegramDeliveredClosedCount, 1);

  const tgOnlyScope = computeTelegramSignalScorecard(
    [sigDeliveredWin, sigFailedNotifLoss, sigTestOnlyLoss],
    notifications,
    { scope: 'TELEGRAM_DELIVERED', riskPerSignalUsdt: 100 }
  );
  assert.equal(tgOnlyScope.scope, 'TELEGRAM_DELIVERED');
  assert.equal(tgOnlyScope.counts.totalSignals, 1);
  assert.equal(tgOnlyScope.counts.closedDecisiveTotal, 1);
  assert.equal(tgOnlyScope.headline.hitRatePct, 100);
  assert.equal(tgOnlyScope.headline.avgAchievedTargetRR, 3);
  assert.equal(tgOnlyScope.headline.totalPnlR, 2);
  assert.equal(tgOnlyScope.headline.totalBenchmarkPnlUsdt, 200);
  assert.equal(tgOnlyScope.recentClosedSignals[0].telegramDelivered, true);
});


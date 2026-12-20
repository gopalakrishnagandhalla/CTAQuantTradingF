import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  clearLifecycleMonitorHistoryForTests,
  evaluateSignalLifecycleFromCandles,
} from '../server/engines/signalLifecycleMonitor.ts';
import { evaluateCandidatePipelineFromSnapshot } from '../server/engines/signalPipeline.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import type { VenueSnapshotInput } from '../server/engines/venueSelector.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../server/storage/signalConfigStore.ts';
import {
  applySignalLifecycleUpdate,
  clearSignalPublicationStoreForTests,
  closePublishedSignalManually,
  expireStaleSignals,
  getPublishedSignalById,
  publishPipelineRunSignals,
  setSignalPublicationDataDirForTests,
} from '../server/storage/signalPublicationStore.ts';
import {
  SUPPORTED_EXCHANGES,
  TIMEFRAME_MS,
  type AutomatedCandidateDescriptor,
  type AutomatedPipelineCandidateResult,
  type AutomatedPipelineRunResult,
  type ExchangeId,
  type FundingSnapshot,
  type NormalizedContract,
  type OhlcvCandle,
  type OrderBookSnapshot,
  type PrimaryTimeframe,
  type PublishedResearchSignal,
  type Timeframe,
} from '../src/types/market.ts';

// SYNTHETIC TEST FIXTURES — strictly for deterministic Phase H lifecycle monitoring & persistence tests.

const TF_15M_MS = TIMEFRAME_MS['15m'];

function makeCandle(params: {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  isClosed?: boolean;
  tfMs?: number;
}): OhlcvCandle {
  const tfMs = params.tfMs ?? TF_15M_MS;
  return {
    openTime: params.openTime,
    closeTime: params.openTime + tfMs,
    open: params.open,
    high: params.high,
    low: params.low,
    close: params.close,
    volume: 1200,
    quoteVolume: 1200 * params.close,
    isClosed: params.isClosed ?? true,
  };
}

function makeSyntheticPublishedSignal(
  overrides: Partial<PublishedResearchSignal> & {
    direction: 'LONG' | 'SHORT';
    publishedAtMs: number;
    expiresAtMs?: number;
  }
): PublishedResearchSignal {
  const isLong = overrides.direction === 'LONG';
  const pubIso = new Date(overrides.publishedAtMs).toISOString();
  const expIso = new Date(overrides.expiresAtMs ?? overrides.publishedAtMs + 4 * 3600_000).toISOString();
  const cdIso = new Date(overrides.publishedAtMs + 3600_000).toISOString();

  const base: PublishedResearchSignal = {
    signalId: overrides.signalId ?? `SIG-TEST-${overrides.direction}`,
    pipelineRunId: 'PIPE-SYNTH-H',
    verificationId: 'VER-SYNTH-H',
    configVersion: 1,
    configHash: 'synthhashphaseh',
    canonicalAssetId: overrides.canonicalAssetId ?? 'SOL',
    assetName: overrides.assetName ?? 'Solana',
    profiles: ['MAJOR_COINS'],
    preferredExchange: 'okx',
    preferredSymbol: 'SOL-USDT-SWAP',
    timeframe: '15m',
    direction: overrides.direction,
    state: overrides.state ?? 'PUBLISHED',
    publishedAt: pubIso,
    expiresAt: expIso,
    cooldownUntil: cdIso,
    updatedAt: pubIso,
    referenceEntry: isLong ? 100.5 : 199.5,
    entryZoneLow: isLong ? 100.0 : 199.0,
    entryZoneHigh: isLong ? 101.0 : 200.0,
    entryTrigger: isLong ? 'LONG zone [100.0 - 101.0]' : 'SHORT zone [199.0 - 200.0]',
    invalidationPrice: isLong ? 97.5 : 204.0,
    stopLossReference: isLong ? 97.0 : 205.0,
    stopDistancePct: isLong ? 3.48 : 2.76,
    targets: isLong
      ? [
          {
            level: 'T1',
            label: 'Target 1 (1.0R)',
            price: 104.0,
            rrMultiple: 1.0,
            basis: 'RISK_MULTIPLE_PROJECTION',
            distancePct: 3.48,
            structuralRef: null,
            verified: true,
          },
          {
            level: 'T2',
            label: 'Target 2 (2.0R)',
            price: 107.5,
            rrMultiple: 2.0,
            basis: 'RISK_MULTIPLE_PROJECTION',
            distancePct: 6.97,
            structuralRef: null,
            verified: true,
          },
          {
            level: 'T3',
            label: 'Target 3 (3.0R)',
            price: 111.0,
            rrMultiple: 3.0,
            basis: 'RISK_MULTIPLE_PROJECTION',
            distancePct: 10.45,
            structuralRef: null,
            verified: true,
          },
        ]
      : [
          {
            level: 'T1',
            label: 'Target 1 (1.0R)',
            price: 194.0,
            rrMultiple: 1.0,
            basis: 'RISK_MULTIPLE_PROJECTION',
            distancePct: 2.76,
            structuralRef: null,
            verified: true,
          },
          {
            level: 'T2',
            label: 'Target 2 (2.0R)',
            price: 188.5,
            rrMultiple: 2.0,
            basis: 'RISK_MULTIPLE_PROJECTION',
            distancePct: 5.51,
            structuralRef: null,
            verified: true,
          },
          {
            level: 'T3',
            label: 'Target 3 (3.0R)',
            price: 183.0,
            rrMultiple: 3.0,
            basis: 'RISK_MULTIPLE_PROJECTION',
            distancePct: 8.27,
            structuralRef: null,
            verified: true,
          },
        ],
    primaryTargetPrice: isLong ? 111.0 : 183.0,
    riskRewardRatio: 3.0,
    spreadBps: 1.2,
    estimatedSlippageBps: 2.0,
    adverseFundingCostBps: 0.5,
    mtfStatus: 'ALIGNED',
    confluenceAligned: 4,
    retestObserved: true,
    rationale: ['Synthetic Phase H lifecycle fixture'],
    invalidationConditions: ['Synthetic structural invalidation'],
    stateHistory: [
      {
        fromState: null,
        toState: 'PUBLISHED',
        at: pubIso,
        reason: 'Synthetic initial publication',
        observedPrice: isLong ? 100.5 : 199.5,
      },
    ],
    disclaimer: 'SYNTHETIC TEST FIXTURE ONLY',
    signal_approved: false,
    execution_enabled: false,
  };

  return {
    ...base,
    ...overrides,
  };
}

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
  const b2Low = direction === 'UP' ? refLevel - 0.15 : Math.min(b2Open, b2Close) - 0.35;
  const b2High = direction === 'UP' ? Math.max(b2Open, b2Close) + 0.35 : refLevel + 0.15;
  candles.push({
    openTime: start + (mainCount + 1) * tfMs,
    closeTime: start + (mainCount + 2) * tfMs,
    open: b2Open,
    high: b2High,
    low: b2Low,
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

function makeVenueSnapshot(exchange: ExchangeId, base: string, mid: number, nowMs: number): VenueSnapshotInput {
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

function makeQualifiedCandidate(
  base: string,
  direction: 'LONG' | 'SHORT',
  timeframe: PrimaryTimeframe,
  nowMs: number
): AutomatedPipelineCandidateResult {
  const dir = direction === 'LONG' ? 'UP' : 'DOWN';
  const lower = buildSyntheticTrendCandles({ count: 90, timeframe: '5m', direction: dir, nowMs });
  const primary = buildSyntheticTrendCandles({ count: 110, timeframe, direction: dir, nowMs });
  const higher = buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction: dir, nowMs });
  const candles4h = buildSyntheticTrendCandles({ count: 110, timeframe: '4h', direction: dir, nowMs });
  const mid = primary[primary.length - 1].close;

  const descriptor: AutomatedCandidateDescriptor = {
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
    evaluatedAt: new Date(nowMs).toISOString(),
  };

  // Explicit test-only RSI override so synthetic trend fixture focuses on append-only lifecycle persistence
  const testCfg = structuredClone(DEFAULT_AUTO_SIGNAL_CONFIG);
  testCfg.strategy.rsiLongMaxExclusive = 75;
  testCfg.strategy.rsiShortMinExclusive = 25;

  return evaluateCandidatePipelineFromSnapshot({
    candidate: descriptor,
    timeframe,
    analysisExchange: 'okx',
    analysisSymbol: `${base}-USDT-SWAP`,
    lowerCandles: lower,
    primaryCandles: primary,
    higherCandles: higher,
    candles4h,
    venueSnapshots: [makeVenueSnapshot('okx', base, mid, nowMs)],
    config: testCfg,
    nowMs,
  });
}

function makePipelineRun(
  runId: string,
  candidates: AutomatedPipelineCandidateResult[],
  timeframe: PrimaryTimeframe,
  nowMs: number
): AutomatedPipelineRunResult {
  const qualifiedCount = candidates.filter((c) => c.overallOutcome === 'QUALIFIED_RESEARCH_CANDIDATE').length;
  const iso = new Date(nowMs).toISOString();
  return {
    pipelineRunId: runId,
    discoveryId: 'DISC-TEST-H',
    profile: 'MAJOR_COINS',
    timeframe,
    configVersion: 1,
    configHash: 'testhashphaseh',
    startedAt: iso,
    completedAt: iso,
    durationMs: 80,
    profileAEligible: 5,
    profileBEligible: 0,
    evaluatedCount: candidates.length,
    qualifiedCount,
    rejectedCount: 0,
    blockedCount: 0,
    noValidSignalNotice: null,
    candidates,
    providerErrors: [],
    signal_approved: false,
    execution_enabled: false,
  };
}

test('Phase H Lifecycle Monitor: deterministic LONG progression PUBLISHED -> PENDING_ENTRY -> ACTIVE -> T1 -> T2 -> T3 and strict idempotency', () => {
  const t0 = Date.UTC(2026, 5, 15, 12, 0, 0);
  const sig = makeSyntheticPublishedSignal({ direction: 'LONG', publishedAtMs: t0 });

  const candles: OhlcvCandle[] = [
    // Pre-publication candle (closeTime === t0) -> MUST be skipped
    makeCandle({ openTime: t0 - TF_15M_MS, open: 96, high: 115, low: 95, close: 100 }),
    // Bar 1: above entry zone -> PUBLISHED -> PENDING_ENTRY
    makeCandle({ openTime: t0, open: 102.0, high: 103.0, low: 101.5, close: 102.2 }),
    // Bar 2: enters [100.0 - 101.0] cleanly -> PENDING_ENTRY -> ACTIVE_MONITORING
    makeCandle({ openTime: t0 + TF_15M_MS, open: 102.2, high: 102.4, low: 100.2, close: 101.4 }),
    // Bar 3: reaches T1 (104.0) -> TARGET_1_OBSERVED
    makeCandle({ openTime: t0 + 2 * TF_15M_MS, open: 101.4, high: 104.5, low: 101.0, close: 103.8 }),
    // Bar 4: reaches T2 (107.5) -> TARGET_2_OBSERVED
    makeCandle({ openTime: t0 + 3 * TF_15M_MS, open: 103.8, high: 108.0, low: 103.2, close: 107.2 }),
    // Bar 5: reaches T3 (111.0) -> TARGET_3_OBSERVED (terminal)
    makeCandle({ openTime: t0 + 4 * TF_15M_MS, open: 107.2, high: 112.5, low: 106.8, close: 111.6 }),
    // Bar 6: post-terminal crash -> MUST NOT be evaluated
    makeCandle({ openTime: t0 + 5 * TF_15M_MS, open: 111.6, high: 111.6, low: 85.0, close: 88.0 }),
  ];

  const evalNowMs = t0 + 7 * TF_15M_MS;
  const out = evaluateSignalLifecycleFromCandles(sig, candles, evalNowMs);

  assert.equal(out.previousState, 'PUBLISHED');
  assert.equal(out.newState, 'TARGET_3_OBSERVED');
  assert.equal(out.candlesProcessed, 5);
  assert.deepEqual(out.targetsObserved, ['T1', 'T2', 'T3']);
  assert.equal(out.resolvedOutcome, 'TARGET_3');
  assert.equal(out.entryObservedPrice, 100.5);
  assert.ok(out.entryObservedAt);
  assert.equal(out.highestObservedPrice, 112.5);
  assert.equal(out.lowestObservedPrice, 100.2);

  assert.deepEqual(
    out.transitions.map((tr) => `${tr.fromState}->${tr.toState}`),
    [
      'PUBLISHED->PENDING_ENTRY',
      'PENDING_ENTRY->ACTIVE_MONITORING',
      'ACTIVE_MONITORING->TARGET_1_OBSERVED',
      'TARGET_1_OBSERVED->TARGET_2_OBSERVED',
      'TARGET_2_OBSERVED->TARGET_3_OBSERVED',
    ]
  );

  assert.deepEqual(
    out.events.map((ev) => ev.eventType),
    ['ENTRY_TRIGGER_OBSERVED', 'TARGET_OBSERVED', 'TARGET_OBSERVED', 'TARGET_OBSERVED']
  );

  // Re-running evaluator on terminal state or already-watermarked candles is strictly idempotent
  const terminalCopy: PublishedResearchSignal = {
    ...sig,
    state: out.newState,
    entryObservedAt: out.entryObservedAt,
    entryObservedPrice: out.entryObservedPrice,
    lastEvaluatedCandleTime: out.lastEvaluatedCandleTime,
    highestObservedPrice: out.highestObservedPrice,
    lowestObservedPrice: out.lowestObservedPrice,
    targetsObserved: out.targetsObserved,
    resolvedOutcome: out.resolvedOutcome,
  };
  const replayTerminal = evaluateSignalLifecycleFromCandles(terminalCopy, candles, evalNowMs + TF_15M_MS);
  assert.equal(replayTerminal.transitions.length, 0);
  assert.equal(replayTerminal.candlesProcessed, 0);
  assert.equal(replayTerminal.newState, 'TARGET_3_OBSERVED');

  // Watermark idempotency mid-lifecycle (after T1)
  const partialOut = evaluateSignalLifecycleFromCandles(sig, candles.slice(0, 4), evalNowMs);
  assert.equal(partialOut.newState, 'TARGET_1_OBSERVED');
  const midCopy: PublishedResearchSignal = {
    ...sig,
    state: partialOut.newState,
    entryObservedAt: partialOut.entryObservedAt,
    entryObservedPrice: partialOut.entryObservedPrice,
    lastEvaluatedCandleTime: partialOut.lastEvaluatedCandleTime,
    highestObservedPrice: partialOut.highestObservedPrice,
    lowestObservedPrice: partialOut.lowestObservedPrice,
    targetsObserved: partialOut.targetsObserved,
  };
  const replayMid = evaluateSignalLifecycleFromCandles(midCopy, candles.slice(0, 4), evalNowMs);
  assert.equal(replayMid.candlesProcessed, 0);
  assert.equal(replayMid.transitions.length, 0);
  assert.equal(replayMid.newState, 'TARGET_1_OBSERVED');
});

test('Phase H Lifecycle Monitor: SHORT partial-target stop, non-expiry of active trades, pre-entry invalidation, and pre-entry expiry', () => {
  const t0 = Date.UTC(2026, 5, 15, 12, 0, 0);
  const shortSig = makeSyntheticPublishedSignal({
    direction: 'SHORT',
    publishedAtMs: t0,
    expiresAtMs: t0 + 45 * 60_000, // 45m entry window
  });

  // Step 1: Enter SHORT cleanly then hit T1 (194.0)
  const step1Candles = [
    makeCandle({ openTime: t0, open: 198.5, high: 199.8, low: 198.2, close: 198.4 }), // entry in [199, 200]
    makeCandle({ openTime: t0 + TF_15M_MS, open: 198.4, high: 198.9, low: 193.5, close: 194.2 }), // hits T1 (194)
  ];
  const step1 = evaluateSignalLifecycleFromCandles(shortSig, step1Candles, t0 + 2 * TF_15M_MS);
  assert.equal(step1.newState, 'TARGET_1_OBSERVED');
  assert.deepEqual(step1.targetsObserved, ['T1']);

  // Step 2: Advance wall clock 5 hours PAST expiresAt -> active triggered signal MUST NOT expire
  const activeAfterT1: PublishedResearchSignal = {
    ...shortSig,
    state: step1.newState,
    entryObservedAt: step1.entryObservedAt,
    entryObservedPrice: step1.entryObservedPrice,
    lastEvaluatedCandleTime: step1.lastEvaluatedCandleTime,
    highestObservedPrice: step1.highestObservedPrice,
    lowestObservedPrice: step1.lowestObservedPrice,
    targetsObserved: step1.targetsObserved,
  };
  const lateNowMs = t0 + 5 * 3600_000;
  const noExpiryCheck = evaluateSignalLifecycleFromCandles(activeAfterT1, step1Candles, lateNowMs);
  assert.equal(noExpiryCheck.newState, 'TARGET_1_OBSERVED');
  assert.equal(noExpiryCheck.transitions.length, 0);

  // Step 3: Subsequent bar reverses to hit SL (205.0) -> STOP_LOSS_OBSERVED with TARGET_1_PARTIAL_STOP
  const stopBar = makeCandle({
    openTime: t0 + 2 * TF_15M_MS,
    open: 199.0,
    high: 205.4,
    low: 198.5,
    close: 204.8,
  });
  const step3 = evaluateSignalLifecycleFromCandles(activeAfterT1, [...step1Candles, stopBar], lateNowMs);
  assert.equal(step3.newState, 'STOP_LOSS_OBSERVED');
  assert.equal(step3.resolvedOutcome, 'TARGET_1_PARTIAL_STOP');
  assert.equal(step3.events[0]?.eventType, 'STOP_LOSS_OBSERVED');

  // Step 4: Pre-entry structural invalidation (never touches [199, 200], shoots above 205)
  const invBar = makeCandle({
    openTime: t0,
    open: 201.0,
    high: 206.0,
    low: 200.8,
    close: 205.2,
  });
  const invOut = evaluateSignalLifecycleFromCandles(shortSig, [invBar], t0 + 2 * TF_15M_MS);
  assert.equal(invOut.newState, 'INVALIDATED');
  assert.equal(invOut.resolvedOutcome, 'INVALIDATED');
  assert.equal(invOut.events[0]?.eventType, 'SIGNAL_INVALIDATED');

  // Step 5: Pre-entry expiry (PUBLISHED -> PENDING_ENTRY -> EXPIRED after expiresAt)
  const longExpSig = makeSyntheticPublishedSignal({
    direction: 'LONG',
    publishedAtMs: t0,
    expiresAtMs: t0 + 30 * 60_000,
  });
  const missBar = makeCandle({
    openTime: t0,
    open: 102.0,
    high: 102.8,
    low: 101.6,
    close: 102.4,
  });
  const expOut = evaluateSignalLifecycleFromCandles(longExpSig, [missBar], t0 + 60 * 60_000);
  assert.equal(expOut.newState, 'EXPIRED');
  assert.equal(expOut.resolvedOutcome, 'EXPIRED');
  assert.deepEqual(
    expOut.transitions.map((tr) => tr.toState),
    ['PENDING_ENTRY', 'EXPIRED']
  );
  assert.equal(expOut.events[0]?.eventType, 'SIGNAL_EXPIRED');
});

test('Phase H Lifecycle Monitor: ignores forming/future candles and fails closed to AMBIGUOUS on same-candle SL/TP or entry collisions', () => {
  const t0 = Date.UTC(2026, 5, 15, 12, 0, 0);
  const longSig = makeSyntheticPublishedSignal({ direction: 'LONG', publishedAtMs: t0 });

  // 1. Forming (isClosed=false) and future (closeTime > nowMs) bars MUST be ignored completely
  const badCandles = [
    makeCandle({ openTime: t0, open: 100.5, high: 120, low: 90, close: 112, isClosed: false }),
    makeCandle({ openTime: t0 + TF_15M_MS, open: 100.5, high: 120, low: 90, close: 112, isClosed: true }),
  ];
  const filteredOut = evaluateSignalLifecycleFromCandles(longSig, badCandles, t0 + TF_15M_MS + 5_000);
  assert.equal(filteredOut.candlesProcessed, 0);
  assert.equal(filteredOut.newState, 'PUBLISHED');
  assert.equal(filteredOut.transitions.length, 0);

  // 2. Entry bar touching entry zone [100, 101] AND stopLossReference (97) in same candle -> AMBIGUOUS
  const entryCollisionBar = makeCandle({
    openTime: t0,
    open: 101.2,
    high: 101.5,
    low: 96.5,
    close: 99.0,
  });
  const entryCollisionOut = evaluateSignalLifecycleFromCandles(
    longSig,
    [entryCollisionBar],
    t0 + 2 * TF_15M_MS
  );
  assert.equal(entryCollisionOut.newState, 'AMBIGUOUS');
  assert.equal(entryCollisionOut.resolvedOutcome, 'AMBIGUOUS');
  assert.equal(entryCollisionOut.events[0]?.eventType, 'SIGNAL_INVALIDATED');

  // 3. Active signal receiving closed bar touching BOTH stopLossReference (97) AND T1 (104) -> AMBIGUOUS
  const activeLong = makeSyntheticPublishedSignal({
    direction: 'LONG',
    publishedAtMs: t0,
    state: 'ACTIVE_MONITORING',
    entryObservedAt: new Date(t0 + TF_15M_MS).toISOString(),
    entryObservedPrice: 100.5,
    lastEvaluatedCandleTime: t0,
  });
  const slTpCollisionBar = makeCandle({
    openTime: t0 + TF_15M_MS,
    open: 100.5,
    high: 105.0,
    low: 96.2,
    close: 102.0,
  });
  const slTpOut = evaluateSignalLifecycleFromCandles(
    activeLong,
    [slTpCollisionBar],
    t0 + 3 * TF_15M_MS
  );
  assert.equal(slTpOut.newState, 'AMBIGUOUS');
  assert.equal(slTpOut.resolvedOutcome, 'AMBIGUOUS');
  assert.equal(slTpOut.targetsObserved.length, 0);
  assert.equal(slTpOut.events[0]?.eventType, 'SIGNAL_INVALIDATED');
});

test('Phase H Persistent Store Integration: append-only stateHistory persists across disk reload, protects active signals from expiry, and enforces fail-closed manual close', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-phaseH-'));
  setSignalPublicationDataDirForTests(tmpDir);
  clearLifecycleMonitorHistoryForTests();
  try {
    clearSignalPublicationStoreForTests();
    const t0 = Date.UTC(2026, 5, 15, 12, 0, 0);
    const solLong = makeQualifiedCandidate('SOL', 'LONG', '15m', t0);
    assert.equal(solLong.overallOutcome, 'QUALIFIED_RESEARCH_CANDIDATE');

    const batch = publishPipelineRunSignals(makePipelineRun('PIPE-H4', [solLong], '15m', t0), {
      config: DEFAULT_AUTO_SIGNAL_CONFIG,
      nowMs: t0,
    });
    assert.equal(batch.publishedCount, 1);
    const published = batch.publishedSignals[0];
    const t1Price = published.targets.find((t) => t.level === 'T1')!.price;

    // Feed deterministic closed bars into evaluator -> PENDING_ENTRY -> ACTIVE_MONITORING -> TARGET_1_OBSERVED
    const candles = [
      makeCandle({
        openTime: t0,
        open: published.entryZoneHigh + 1.0,
        high: published.entryZoneHigh + 1.5,
        low: published.entryZoneHigh + 0.5,
        close: published.entryZoneHigh + 1.1,
      }),
      makeCandle({
        openTime: t0 + TF_15M_MS,
        open: published.entryZoneHigh + 0.5,
        high: published.entryZoneHigh + 0.6,
        low: published.referenceEntry,
        close: published.entryZoneHigh + 0.2,
      }),
      makeCandle({
        openTime: t0 + 2 * TF_15M_MS,
        open: published.entryZoneHigh + 0.2,
        high: t1Price + 0.5,
        low: published.referenceEntry,
        close: t1Price + 0.2,
      }),
    ];

    const evalOut = evaluateSignalLifecycleFromCandles(published, candles, t0 + 4 * TF_15M_MS);
    assert.equal(evalOut.newState, 'TARGET_1_OBSERVED');
    assert.equal(evalOut.transitions.length, 3);

    const checkedAt = new Date(t0 + 4 * TF_15M_MS).toISOString();
    const updated = applySignalLifecycleUpdate({
      signalId: published.signalId,
      newState: evalOut.newState,
      transitions: evalOut.transitions,
      entryObservedAt: evalOut.entryObservedAt,
      entryObservedPrice: evalOut.entryObservedPrice,
      lastMonitoredAt: checkedAt,
      lastEvaluatedCandleTime: evalOut.lastEvaluatedCandleTime,
      highestObservedPrice: evalOut.highestObservedPrice,
      lowestObservedPrice: evalOut.lowestObservedPrice,
      targetsObserved: evalOut.targetsObserved,
      resolvedOutcome: evalOut.resolvedOutcome,
    });
    assert.ok(updated);

    // Reload cleanly from disk and verify append-only history + telemetry
    const reloaded = getPublishedSignalById(published.signalId, t0 + 4 * TF_15M_MS);
    assert.ok(reloaded);
    assert.equal(reloaded.state, 'TARGET_1_OBSERVED');
    assert.equal(reloaded.stateHistory.length, 4); // PUBLISHED + 3 transitions
    assert.deepEqual(reloaded.targetsObserved, ['T1']);
    assert.equal(reloaded.lastEvaluatedCandleTime, t0 + 2 * TF_15M_MS);
    assert.equal(reloaded.signal_approved, false);
    assert.equal(reloaded.execution_enabled, false);

    // Expiry sweep well past expiresAt MUST NOT expire TARGET_1_OBSERVED signal
    const afterExpiryMs = t0 + 10 * 3600_000;
    const sweep = expireStaleSignals(afterExpiryMs);
    assert.equal(sweep.expiredCount, 0);
    assert.equal(getPublishedSignalById(published.signalId, afterExpiryMs)?.state, 'TARGET_1_OBSERVED');

    // Manual archival close -> CLOSED with MANUAL_CLOSED outcome
    const closedRes = closePublishedSignalManually(
      published.signalId,
      'Research review completed',
      afterExpiryMs + 1000
    );
    assert.equal(closedRes.ok, true);
    assert.equal(closedRes.signal?.state, 'CLOSED');
    assert.equal(closedRes.signal?.resolvedOutcome, 'MANUAL_CLOSED');
    assert.equal(closedRes.signal?.stateHistory.length, 5);

    // Attempting to close an already-terminal signal fails closed
    const repeatClose = closePublishedSignalManually(
      published.signalId,
      'Duplicate close attempt',
      afterExpiryMs + 2000
    );
    assert.equal(repeatClose.ok, false);
    assert.match(repeatClose.error ?? '', /already in terminal state/i);
    assert.equal(getPublishedSignalById(published.signalId, afterExpiryMs + 3000)?.stateHistory.length, 5);
  } finally {
    setSignalPublicationDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

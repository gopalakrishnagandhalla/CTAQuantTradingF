import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  AutomatedCandidateDescriptor,
  AutoSignalConfig,
  ExchangeId,
  MarketStructureResult,
  NormalizedContract,
  OhlcvCandle,
  OrderBookSnapshot,
  PrimaryTimeframe,
} from '../src/types/market.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../server/storage/signalConfigStore.ts';
import { runTechnicalAnalysis } from '../server/engines/indicators.ts';
import {
  buildMultiTargetRiskPlan,
  validateMultiTargetRiskGeometry,
} from '../server/engines/riskGeometryEngine.ts';
import { evaluateCandidatePipelineFromSnapshot } from '../server/engines/signalPipeline.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import type { VenueSnapshotInput } from '../server/engines/venueSelector.ts';
import { runIndependentResearchVerification } from '../server/engines/verifier.ts';
import { evaluateConfluence } from '../server/engines/confluence.ts';
import { validateMarketDataQuality } from '../server/engines/dataQuality.ts';
import { evaluateFundingConfirmation } from '../server/engines/funding.ts';
import { evaluateLiquidityAndSlippage } from '../server/engines/liquidity.ts';
import { evaluateMtfConfirmation } from '../server/engines/mtf.ts';
import { buildResearchSetup } from '../server/engines/riskSetup.ts';
import {
  clearSignalPublicationStoreForTests,
  setSignalPublicationDataDirForTests,
} from '../server/storage/signalPublicationStore.ts';

let tempPhaseFDir: string | null = null;
test.before(() => {
  tempPhaseFDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-phaseF-'));
  setSignalPublicationDataDirForTests(tempPhaseFDir);
  clearSignalPublicationStoreForTests();
});
test.after(() => {
  setSignalPublicationDataDirForTests(null);
  if (tempPhaseFDir) fs.rmSync(tempPhaseFDir, { recursive: true, force: true });
});

// SYNTHETIC TEST FIXTURES — strictly for deterministic Phase F unit & integration testing.

const TF_MS: Record<string, number> = {
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '4h': 4 * 60 * 60_000,
};

function buildSyntheticTrendCandles(params: {
  count: number;
  timeframe: '5m' | '15m' | '1h' | '4h';
  direction: 'UP' | 'DOWN';
  startPrice?: number;
  nowMs: number;
}): OhlcvCandle[] {
  const { count, timeframe, direction, nowMs } = params;
  const stepMs = TF_MS[timeframe];
  const lastClosedOpen = nowMs - 15_000 - stepMs;
  const start = lastClosedOpen - (count - 1) * stepMs;
  const candles: OhlcvCandle[] = [];
  const sign = direction === 'UP' ? 1 : -1;
  let price = params.startPrice ?? (direction === 'UP' ? 200 : 300);

  const mainCount = count - 3;
  for (let i = 0; i < mainCount; i += 1) {
    const openTime = start + i * stepMs;
    const closeTime = openTime + stepMs;
    const phase = i % 10;
    const step = phase < 6 ? 1.15 * sign : -0.95 * sign;
    const open = price;
    const close = Math.max(10, price + step);
    const high = Math.max(open, close) + 0.45;
    const low = Math.max(5, Math.min(open, close) - 0.45);
    candles.push({
      openTime,
      closeTime,
      open,
      high,
      low,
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
    openTime: start + mainCount * stepMs,
    closeTime: start + (mainCount + 1) * stepMs,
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
    openTime: start + (mainCount + 1) * stepMs,
    closeTime: start + (mainCount + 2) * stepMs,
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
    openTime: start + (mainCount + 2) * stepMs,
    closeTime: start + (mainCount + 3) * stepMs,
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

function makeVenueSnapshot(params: {
  exchange: ExchangeId;
  base: string;
  mid: number;
  spreadBps: number;
  fundingRate: number;
  nowMs: number;
}): VenueSnapshotInput {
  const exchangeSymbol =
    params.exchange === 'okx' ? `${params.base}-USDT-SWAP` : `${params.base}USDT`;
  const halfSpread = (params.mid * (params.spreadBps / 10000)) / 2;
  const bestBid = params.mid - halfSpread;
  const bestAsk = params.mid + halfSpread;
  const depthPerLevelUsdt = 60_000;

  const bids = Array.from({ length: 6 }, (_, i) => {
    const price = bestBid - i * params.mid * 0.0001;
    const baseQuantity = depthPerLevelUsdt / price;
    return { price, rawQuantity: baseQuantity, baseQuantity, quoteNotional: depthPerLevelUsdt };
  });
  const asks = Array.from({ length: 6 }, (_, i) => {
    const price = bestAsk + i * params.mid * 0.0001;
    const baseQuantity = depthPerLevelUsdt / price;
    return { price, rawQuantity: baseQuantity, baseQuantity, quoteNotional: depthPerLevelUsdt };
  });

  const contract: NormalizedContract = {
    exchange: params.exchange,
    exchangeSymbol,
    canonicalAssetId: params.base,
    baseCurrency: params.base,
    quoteCurrency: 'USDT',
    settlementCurrency: 'USDT',
    contractType: 'PERPETUAL',
    active: true,
    contractMultiplier: 1,
    contractValueCurrency: params.base,
    quantityUnit: 'BASE',
    quantityNormalized: true,
    tickSize: 0.01,
    quantityStep: 0.001,
    minOrderQty: 0.001,
    maxOrderQty: 100000,
    minNotional: 5,
    verified: true,
    verificationIssues: [],
    source: 'SYNTHETIC_TEST_FIXTURE',
    fetchedAt: new Date(params.nowMs).toISOString(),
  };

  const orderBook: OrderBookSnapshot = {
    exchange: params.exchange,
    exchangeSymbol,
    quantityUnit: 'BASE',
    contractMultiplier: 1,
    quantityNormalized: true,
    exchangeTimestamp: params.nowMs - 500,
    fetchedAt: new Date(params.nowMs).toISOString(),
    ageMs: 500,
    bids,
    asks,
    source: 'SYNTHETIC_TEST_FIXTURE',
  };

  return {
    exchange: params.exchange,
    contract,
    orderBook,
    funding: {
      exchange: params.exchange,
      exchangeSymbol,
      fundingRate: params.fundingRate,
      nextFundingTime: params.nowMs + 3 * 3600_000,
      fundingIntervalHours: 8,
      exchangeTimestamp: params.nowMs - 500,
      fetchedAt: new Date(params.nowMs).toISOString(),
      source: 'SYNTHETIC_TEST_FIXTURE',
    },
    providerError: null,
  };
}

function makeCandidateDescriptor(base: string): AutomatedCandidateDescriptor {
  return {
    canonicalAssetId: base,
    assetName: base,
    profiles: ['MAJOR_COINS'],
    eligible: true,
    marketCapUsd: 900_000_000_000,
    volume24hUsd: 20_000_000_000,
    currentPrice: 230,
    priceChange24hPct: 2.1,
    mappingOutcome: 'MATCHED',
    verifiedExchangeCount: 4,
    requiredExchangeCount: 4,
    verifiedExchanges: ['binance', 'bybit', 'bitget', 'okx'],
    exchangeSymbols: {
      binance: `${base}USDT`,
      bybit: `${base}USDT`,
      bitget: `${base}USDT`,
      okx: `${base}-USDT-SWAP`,
    },
    category: 'Layer 1',
    rejectionReasons: [],
    evaluatedAt: new Date().toISOString(),
  };
}

test('Phase F Risk Engine: valid LONG plan constructs ordered Entry Zone, SL, and T1/T2/T3 with structural confluence', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const candles = buildSyntheticTrendCandles({ count: 110, timeframe: '15m', direction: 'UP', nowMs });
  const technical = runTechnicalAnalysis(candles);
  const structure = analyzeMarketStructure(candles);
  assert.ok(technical && structure);

  // Inject a confirmed historical resistance swing high right near 1.5R to verify structural confluence snapping
  const refClose = technical.latestClose;
  const inv = structure.recentSwingLow!.price;
  const atr = technical.volatility.atr14!;
  const risk = refClose - (inv - 0.25 * atr);
  const confluentT1Price = Number((refClose + risk * 1.52).toFixed(4));
  const enrichedStructure: MarketStructureResult = {
    ...structure,
    swingPoints: [
      ...structure.swingPoints,
      { index: 12, openTime: candles[12].openTime, price: confluentT1Price, type: 'HIGH', label: 'HH' },
    ],
  };

  const plan = buildMultiTargetRiskPlan({
    direction: 'LONG',
    technical,
    structure: enrichedStructure,
    closedCandles: candles,
    currentMarketPrice: refClose * 1.001, // 0.1% deviation <= 0.75%
    riskConfig: {
      minRiskReward: 3,
      maxEntryDeviationPct: 0.75,
      maxStopDistancePct: 5.0,
      signalExpiryMinutes: 240,
    },
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 3,
    nowMs,
  });

  assert.equal(plan.status, 'PASS');
  assert.equal(plan.validGeometry, true);
  assert.equal(plan.targets.length, 3);
  assert.ok(plan.stopLossReference! <= plan.invalidationPrice!);
  assert.ok(plan.invalidationPrice! < plan.entryZoneLow!);
  assert.ok(plan.entryZoneLow! <= plan.referenceEntry!);
  assert.ok(plan.referenceEntry! <= plan.entryZoneHigh!);
  assert.ok(plan.entryZoneHigh! < plan.targets[0].price);
  assert.ok(plan.targets[0].price < plan.targets[1].price);
  assert.ok(plan.targets[1].price < plan.targets[2].price);
  assert.ok(plan.riskRewardRatio! >= 3.0);
  assert.equal(plan.targets[0].basis, 'STRUCTURAL_CONFLUENCE');
  assert.ok(plan.targets[0].structuralRef?.includes('Confirmed swing high'));
  assert.ok(plan.entryTrigger?.includes('LONG entry zone'));
  assert.ok(plan.expiresAt !== null);
  assert.equal(plan.signal_approved, false);
  assert.equal(plan.execution_enabled, false);
});

test('Phase F Risk Engine: valid SHORT plan enforces strict descending target ordering and positive prices', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const candles = buildSyntheticTrendCandles({
    count: 110,
    timeframe: '15m',
    direction: 'DOWN',
    startPrice: 300,
    nowMs,
  });
  const technical = runTechnicalAnalysis(candles);
  const structure = analyzeMarketStructure(candles);
  assert.ok(technical && structure);

  const plan = buildMultiTargetRiskPlan({
    direction: 'SHORT',
    technical,
    structure,
    closedCandles: candles,
    currentMarketPrice: technical.latestClose * 0.999,
    riskConfig: {
      minRiskReward: 3,
      maxEntryDeviationPct: 0.75,
      maxStopDistancePct: 5.0,
      signalExpiryMinutes: 180,
    },
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 3,
    nowMs,
  });

  assert.equal(plan.status, 'PASS');
  assert.equal(plan.validGeometry, true);
  assert.equal(plan.targets.length, 3);
  const [t1, t2, t3] = plan.targets;
  assert.ok(t3.price > 0);
  assert.ok(t3.price < t2.price);
  assert.ok(t2.price < t1.price);
  assert.ok(t1.price < plan.entryZoneLow!);
  assert.ok(plan.entryZoneHigh! < plan.invalidationPrice!);
  assert.ok(plan.invalidationPrice! <= plan.stopLossReference!);
  assert.ok(plan.riskRewardRatio! >= 3.0);
  assert.equal(plan.signal_approved, false);
  assert.equal(plan.execution_enabled, false);
});

test('Phase F Risk Engine: fails closed on chased entry deviation, excessive stop distance, missing anchor, and tampered targets', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const candles = buildSyntheticTrendCandles({ count: 110, timeframe: '15m', direction: 'UP', nowMs });
  const technical = runTechnicalAnalysis(candles);
  const structure = analyzeMarketStructure(candles);
  assert.ok(technical && structure);

  // 1. Chased live price exceeds maxEntryDeviationPct (0.75%) -> FAIL
  const chased = buildMultiTargetRiskPlan({
    direction: 'LONG',
    technical,
    structure,
    currentMarketPrice: technical.latestClose * 1.018, // 1.8% away
    riskConfig: { maxEntryDeviationPct: 0.75, maxStopDistancePct: 5.0, minRiskReward: 3 },
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 3,
    nowMs,
  });
  assert.equal(chased.status, 'FAIL');
  assert.equal(chased.checks.entryDeviation, 'FAIL');
  assert.equal(chased.validGeometry, false);

  // 2. Oversized stop distance exceeds tight maxStopDistancePct (0.5%) -> FAIL
  const wideStop = buildMultiTargetRiskPlan({
    direction: 'LONG',
    technical,
    structure,
    currentMarketPrice: technical.latestClose,
    riskConfig: { maxEntryDeviationPct: 0.75, maxStopDistancePct: 0.5, minRiskReward: 3 },
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 3,
    nowMs,
  });
  assert.equal(wideStop.status, 'FAIL');
  assert.equal(wideStop.checks.stopDistance, 'FAIL');

  // 3. Missing swing low invalidation anchor -> BLOCKED
  const noAnchor = buildMultiTargetRiskPlan({
    direction: 'LONG',
    technical,
    structure: { ...structure, recentSwingLow: null },
    nowMs,
  });
  assert.equal(noAnchor.status, 'BLOCKED');
  assert.equal(noAnchor.checks.stopGeometry, 'BLOCKED');

  // 4. Direction NONE -> UNAVAILABLE
  const noDir = buildMultiTargetRiskPlan({
    direction: 'NONE',
    technical,
    structure,
    nowMs,
  });
  assert.equal(noDir.status, 'UNAVAILABLE');

  // 5. Independent verifier catches tampered T2 > T3 ordering on an otherwise valid plan
  const goodPlan = buildMultiTargetRiskPlan({
    direction: 'LONG',
    technical,
    structure,
    currentMarketPrice: technical.latestClose,
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 3,
    nowMs,
  });
  assert.equal(goodPlan.status, 'PASS');

  const tamperedPlan = {
    ...goodPlan,
    targets: [
      goodPlan.targets[0],
      { ...goodPlan.targets[1], price: goodPlan.targets[2].price + 5 }, // breaks T2 < T3 ordering
      goodPlan.targets[2],
    ],
  };

  const geoRecheck = validateMultiTargetRiskGeometry(tamperedPlan, {
    minRiskReward: 3,
    maxEntryDeviationPct: 0.75,
    maxStopDistancePct: 5.0,
  });
  assert.equal(geoRecheck.valid, false);
  assert.equal(geoRecheck.checks.targetLadder, 'FAIL');

  // Verify runIndependentResearchVerification also rejects the tampered Phase F riskPlan
  const dq = validateMarketDataQuality(candles, { timeframe: '15m', minClosedCandles: 60, nowMs });
  const mtf = evaluateMtfConfirmation({
    primaryTimeframe: '15m',
    candidateDirection: 'LONG',
    lowerCandles: buildSyntheticTrendCandles({ count: 90, timeframe: '5m', direction: 'UP', nowMs }),
    primaryCandles: candles,
    higherCandles: buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction: 'UP', nowMs }),
    nowMs,
  });
  const venue = makeVenueSnapshot({
    exchange: 'okx',
    base: 'BTC',
    mid: technical.latestClose,
    spreadBps: 1.0,
    fundingRate: 0.0001,
    nowMs,
  });
  const liq = evaluateLiquidityAndSlippage(venue.orderBook, 'LONG', undefined, nowMs);
  const fund = evaluateFundingConfirmation(venue.funding, 'LONG', undefined, nowMs);
  const setup = buildResearchSetup({ technical, structure, riskRewardReference: 3 });
  const confluence = evaluateConfluence(technical, structure, 'LONG');

  const ver = runIndependentResearchVerification(
    {
      exchange: 'okx',
      exchangeSymbol: 'BTC-USDT-SWAP',
      timeframe: '15m',
      closedCandles: dq.validClosedCandles,
      dataQuality: dq.report,
      technical,
      mtf,
      liquidity: liq,
      funding: fund,
      setup,
      confluence,
      minRiskReward: 3,
      rawPrimaryCandles: candles,
      rawContract: venue.contract,
      rawOrderBook: venue.orderBook,
      rawFunding: venue.funding,
      riskPlan: tamperedPlan,
    },
    nowMs
  );

  const geoCheck = ver.checks.find((c) => c.id === 'entry_stop_target_geometry');
  assert.equal(geoCheck?.status, 'FAIL');
  assert.equal(ver.overallStatus, 'FAIL');
  assert.equal(ver.signal_approved, false);
});

test('Phase F Pipeline Integration: exposes T1/T2/T3 plan and fails closed when live venue mid drifts past maxEntryDeviationPct', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const lowerUp = buildSyntheticTrendCandles({ count: 90, timeframe: '5m', direction: 'UP', nowMs });
  const primaryUp = buildSyntheticTrendCandles({ count: 110, timeframe: '15m', direction: 'UP', nowMs });
  const higherUp = buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction: 'UP', nowMs });
  const candles4hUp = buildSyntheticTrendCandles({ count: 110, timeframe: '4h', direction: 'UP', nowMs });
  const refMid = primaryUp[primaryUp.length - 1].close;

  // Explicit test-only RSI override so synthetic trend fixture focuses on T1/T2/T3 plan & entry drift rejection
  const testCfg = JSON.parse(JSON.stringify(DEFAULT_AUTO_SIGNAL_CONFIG)) as AutoSignalConfig;
  testCfg.strategy.rsiLongMaxExclusive = 75;
  testCfg.strategy.rsiShortMinExclusive = 25;

  // Aligned live mid-price -> QUALIFIED_RESEARCH_CANDIDATE with full T1/T2/T3 riskPlan
  const okRun = evaluateCandidatePipelineFromSnapshot({
    candidate: makeCandidateDescriptor('BTC'),
    timeframe: '15m' as PrimaryTimeframe,
    analysisExchange: 'okx',
    analysisSymbol: 'BTC-USDT-SWAP',
    lowerCandles: lowerUp,
    primaryCandles: primaryUp,
    higherCandles: higherUp,
    candles4h: candles4hUp,
    venueSnapshots: [
      makeVenueSnapshot({ exchange: 'okx', base: 'BTC', mid: refMid, spreadBps: 1.0, fundingRate: 0.0001, nowMs }),
    ],
    config: testCfg,
    nowMs,
  });

  assert.equal(
    okRun.overallOutcome,
    'QUALIFIED_RESEARCH_CANDIDATE',
    `Expected QUALIFIED, got ${okRun.overallOutcome}; blocking=${JSON.stringify(okRun.blockingReasons)}, rejection=${JSON.stringify(okRun.rejectionReasons)}`
  );
  assert.ok(okRun.riskPlan);
  assert.equal(okRun.riskPlan.status, 'PASS');
  assert.equal(okRun.riskPlan.targets.length, 3);
  assert.equal(okRun.verifierStatus, 'PASS');
  assert.equal(okRun.signal_approved, false);
  assert.equal(okRun.execution_enabled, false);

  // Live venue mid-price drifted +2% away from reference close -> must FAIL CLOSED
  const driftedRun = evaluateCandidatePipelineFromSnapshot({
    candidate: makeCandidateDescriptor('BTC'),
    timeframe: '15m' as PrimaryTimeframe,
    analysisExchange: 'okx',
    analysisSymbol: 'BTC-USDT-SWAP',
    lowerCandles: lowerUp,
    primaryCandles: primaryUp,
    higherCandles: higherUp,
    candles4h: candles4hUp,
    venueSnapshots: [
      makeVenueSnapshot({
        exchange: 'okx',
        base: 'BTC',
        mid: refMid * 1.02,
        spreadBps: 1.0,
        fundingRate: 0.0001,
        nowMs,
      }),
    ],
    config: testCfg,
    nowMs,
  });

  assert.equal(driftedRun.overallOutcome, 'REJECTED');
  assert.equal(driftedRun.riskPlan?.status, 'FAIL');
  assert.equal(driftedRun.riskPlan?.checks.entryDeviation, 'FAIL');
  assert.equal(driftedRun.setupStatus, 'FAIL');
  assert.equal(driftedRun.verifierStatus, 'FAIL');
  assert.equal(driftedRun.signal_approved, false);
  assert.equal(driftedRun.execution_enabled, false);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateCandidatePipelineFromSnapshot } from '../server/engines/signalPipeline.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import type { VenueSnapshotInput } from '../server/engines/venueSelector.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../server/storage/signalConfigStore.ts';
import {
  clearSignalPublicationStoreForTests,
  setSignalPublicationDataDirForTests,
} from '../server/storage/signalPublicationStore.ts';
import {
  SUPPORTED_EXCHANGES,
  TIMEFRAME_MS,
  type AutomatedCandidateDescriptor,
  type AutoSignalConfig,
  type ExchangeId,
  type FundingSnapshot,
  type NormalizedContract,
  type OhlcvCandle,
  type OrderBookSnapshot,
  type Timeframe,
} from '../src/types/market.ts';

/**
 * SYNTHETIC TEST FIXTURE BUILDERS (NOT LIVE MARKET DATA).
 */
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
    volume: 1250,
    quoteVolume: 1250 * b2Close,
    isClosed: true,
  });

  const b3Open = b2Close;
  const b3Close = direction === 'UP' ? b2Close + 0.85 : b2Close - 0.85;
  candles.push({
    openTime: start + (mainCount + 2) * tfMs,
    closeTime: start + (mainCount + 3) * tfMs,
    open: b3Open,
    high: Math.max(b3Open, b3Close) + 0.35,
    low: Math.min(b3Open, b3Close) - 0.35,
    close: b3Close,
    volume: 1850,
    quoteVolume: 1850 * b3Close,
    isClosed: true,
  });

  return candles;
}

function makeSyntheticContract(exchange: ExchangeId, base: string): NormalizedContract {
  const symbol = exchange === 'okx' ? `${base}-USDT-SWAP` : `${base}USDT`;
  return {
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
    source: 'synthetic-test-fixture',
    fetchedAt: new Date(Date.UTC(2026, 5, 10, 12, 0, 0)).toISOString(),
  };
}

function makeVenueSnapshot(params: {
  exchange: ExchangeId;
  base: string;
  mid: number;
  spreadBps: number;
  fundingRate: number | null;
  ageMs?: number;
  nowMs: number;
}): VenueSnapshotInput {
  const { exchange, base, mid, spreadBps, fundingRate, ageMs = 600, nowMs } = params;
  const contract = makeSyntheticContract(exchange, base);
  const halfSpread = (mid * (spreadBps / 10_000)) / 2;
  const bid = Number((mid - halfSpread).toFixed(4));
  const ask = Number((mid + halfSpread).toFixed(4));
  const qty = 2000;
  const orderBook: OrderBookSnapshot = {
    exchange,
    exchangeSymbol: contract.exchangeSymbol,
    bids: [
      { price: bid, rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((bid * qty).toFixed(2)) },
      { price: Number((bid * 0.9995).toFixed(4)), rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((bid * 0.9995 * qty).toFixed(2)) },
    ],
    asks: [
      { price: ask, rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((ask * qty).toFixed(2)) },
      { price: Number((ask * 1.0005).toFixed(4)), rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((ask * 1.0005 * qty).toFixed(2)) },
    ],
    exchangeTimestamp: nowMs - ageMs,
    fetchedAt: new Date(nowMs).toISOString(),
    ageMs,
    quantityUnit: 'BASE',
    contractMultiplier: 1,
    quantityNormalized: true,
    source: 'synthetic-test-fixture',
  };

  const funding: FundingSnapshot = {
    exchange,
    exchangeSymbol: contract.exchangeSymbol,
    fundingRate,
    nextFundingTime: nowMs + 4 * 3600_000,
    fundingIntervalHours: 8,
    exchangeTimestamp: nowMs - 400,
    fetchedAt: new Date(nowMs).toISOString(),
    source: 'synthetic-test-fixture',
  };

  return { exchange, contract, orderBook, funding };
}

function makeCandidateDescriptor(base: string): AutomatedCandidateDescriptor {
  return {
    canonicalAssetId: base,
    assetName: `${base} Network`,
    profiles: ['MAJOR_COINS'],
    eligible: true,
    marketCapUsd: 100_000_000_000,
    volume24hUsd: 5_000_000_000,
    currentPrice: 150,
    priceChange24hPct: 2.4,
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
    category: 'Unclassified',
    rejectionReasons: [],
    evaluatedAt: new Date(Date.UTC(2026, 5, 10, 12, 0, 0)).toISOString(),
  };
}

function cloneDefaultConfig(direction: 'LONG' | 'SHORT' = 'LONG'): AutoSignalConfig {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_AUTO_SIGNAL_CONFIG)) as AutoSignalConfig;
  // Explicit non-overlapping test-only RSI override so synthetic trend waves exercise venue selection & pipeline fail-closed checks
  // independently of strict pullback RSI selectivity (covered in tests/rsiPullback.test.ts).
  if (direction === 'SHORT') {
    cfg.strategy.rsiLongMaxExclusive = 20;
    cfg.strategy.rsiShortMinExclusive = 25;
  } else {
    cfg.strategy.rsiLongMaxExclusive = 75;
    cfg.strategy.rsiShortMinExclusive = 80;
  }
  return cfg;
}

let tempSigDir: string | null = null;
test.before(() => {
  tempSigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-phaseE-'));
  setSignalPublicationDataDirForTests(tempSigDir);
  clearSignalPublicationStoreForTests();
});
test.after(() => {
  setSignalPublicationDataDirForTests(null);
  if (tempSigDir) fs.rmSync(tempSigDir, { recursive: true, force: true });
});

test('Phase E End-to-End Pipeline: valid LONG candidate passes all 8 stages, selects best venue, and passes 13-check verifier', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const lowerCandles = buildSyntheticTrendCandles({ count: 90, timeframe: '5m', direction: 'UP', nowMs });
  const primaryCandles = buildSyntheticTrendCandles({ count: 110, timeframe: '15m', direction: 'UP', nowMs });
  const higherCandles = buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction: 'UP', nowMs });
  const candles4h = buildSyntheticTrendCandles({ count: 110, timeframe: '4h', direction: 'UP', nowMs });
  const mid = primaryCandles[primaryCandles.length - 1].close;

  const venueSnapshots: VenueSnapshotInput[] = [
    makeVenueSnapshot({ exchange: 'binance', base: 'SOL', mid, spreadBps: 4.0, fundingRate: 0.0002, nowMs }),
    makeVenueSnapshot({ exchange: 'bybit', base: 'SOL', mid, spreadBps: 3.0, fundingRate: 0.0001, nowMs }),
    makeVenueSnapshot({ exchange: 'bitget', base: 'SOL', mid, spreadBps: 5.0, fundingRate: 0.0003, nowMs }),
    // OKX has tightest spread (1.0 bps) & negative funding (favorable for LONG) -> must win preferred venue
    makeVenueSnapshot({ exchange: 'okx', base: 'SOL', mid, spreadBps: 1.0, fundingRate: -0.0001, nowMs }),
  ];

  const result = evaluateCandidatePipelineFromSnapshot({
    candidate: makeCandidateDescriptor('SOL'),
    timeframe: '15m',
    analysisExchange: 'bybit',
    analysisSymbol: 'SOLUSDT',
    lowerCandles,
    primaryCandles,
    higherCandles,
    candles4h,
    venueSnapshots,
    config: cloneDefaultConfig(),
    nowMs,
  });

  assert.equal(
    result.overallOutcome,
    'QUALIFIED_RESEARCH_CANDIDATE',
    `Expected QUALIFIED, got ${result.overallOutcome}; blocking=${JSON.stringify(result.blockingReasons)}, rejection=${JSON.stringify(result.rejectionReasons)}`
  );
  assert.equal(result.candidateDirection, 'LONG');
  assert.equal(result.preferredExchange, 'okx');
  assert.equal(result.preferredSymbol, 'SOL-USDT-SWAP');
  assert.equal(result.stages.length, 8);
  assert.ok(result.stages.every((s) => s.status === 'PASS'));
  assert.equal(result.verifierStatus, 'PASS');
  assert.equal(result.verification.overallStatus, 'PASS');
  assert.equal(result.signal_approved, false);
  assert.equal(result.execution_enabled, false);
});

test('Phase E End-to-End Pipeline: valid SHORT candidate selects best venue and passes all 13 verifier checks', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const lowerCandles = buildSyntheticTrendCandles({ count: 90, timeframe: '5m', direction: 'DOWN', nowMs });
  const primaryCandles = buildSyntheticTrendCandles({ count: 110, timeframe: '15m', direction: 'DOWN', nowMs });
  const higherCandles = buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction: 'DOWN', nowMs });
  const candles4h = buildSyntheticTrendCandles({ count: 110, timeframe: '4h', direction: 'DOWN', nowMs });
  const mid = primaryCandles[primaryCandles.length - 1].close;

  const venueSnapshots: VenueSnapshotInput[] = [
    // Bybit wins with tightest spread + positive funding (favorable for SHORT)
    makeVenueSnapshot({ exchange: 'bybit', base: 'ETH', mid, spreadBps: 1.0, fundingRate: 0.0002, nowMs }),
    makeVenueSnapshot({ exchange: 'okx', base: 'ETH', mid, spreadBps: 3.5, fundingRate: -0.0002, nowMs }),
  ];

  const result = evaluateCandidatePipelineFromSnapshot({
    candidate: makeCandidateDescriptor('ETH'),
    timeframe: '15m',
    analysisExchange: 'okx',
    analysisSymbol: 'ETH-USDT-SWAP',
    lowerCandles,
    primaryCandles,
    higherCandles,
    candles4h,
    venueSnapshots,
    config: cloneDefaultConfig('SHORT'),
    nowMs,
  });

  assert.equal(
    result.overallOutcome,
    'QUALIFIED_RESEARCH_CANDIDATE',
    `Expected QUALIFIED SHORT, got ${result.overallOutcome}; blocking=${JSON.stringify(result.blockingReasons)}, rejection=${JSON.stringify(result.rejectionReasons)}`
  );
  assert.equal(result.candidateDirection, 'SHORT');
  assert.equal(result.preferredExchange, 'bybit');
  assert.equal(result.preferredSymbol, 'ETHUSDT');
  assert.equal(result.verifierStatus, 'PASS');
  assert.equal(result.signal_approved, false);
  assert.equal(result.execution_enabled, false);
});

test('Phase E End-to-End Pipeline: fails closed on short candles, stale order books, excessive funding, and conflicting MTF', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const lowerUp = buildSyntheticTrendCandles({ count: 90, timeframe: '5m', direction: 'UP', nowMs });
  const primaryUp = buildSyntheticTrendCandles({ count: 110, timeframe: '15m', direction: 'UP', nowMs });
  const higherUp = buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction: 'UP', nowMs });
  const candles4hUp = buildSyntheticTrendCandles({ count: 110, timeframe: '4h', direction: 'UP', nowMs });
  const higherDown = buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction: 'DOWN', nowMs });
  const mid = primaryUp[primaryUp.length - 1].close;

  // 1. Insufficient primary candles (<60) -> BLOCKED
  const shortCandles = evaluateCandidatePipelineFromSnapshot({
    candidate: makeCandidateDescriptor('BTC'),
    timeframe: '15m',
    analysisExchange: 'okx',
    analysisSymbol: 'BTC-USDT-SWAP',
    lowerCandles: lowerUp,
    primaryCandles: primaryUp.slice(-30),
    higherCandles: higherUp,
    candles4h: candles4hUp,
    venueSnapshots: [makeVenueSnapshot({ exchange: 'okx', base: 'BTC', mid, spreadBps: 1.0, fundingRate: 0.0001, nowMs })],
    nowMs,
  });
  assert.equal(shortCandles.overallOutcome, 'BLOCKED');
  assert.equal(shortCandles.dataQualityStatus, 'BLOCKED');
  assert.equal(shortCandles.candidateDirection, 'NONE');

  // 2a. All venues have stale order books (>5s) -> fails closed (REJECTED / liquidity FAIL)
  const staleVenues = evaluateCandidatePipelineFromSnapshot({
    candidate: makeCandidateDescriptor('BTC'),
    timeframe: '15m',
    analysisExchange: 'okx',
    analysisSymbol: 'BTC-USDT-SWAP',
    lowerCandles: lowerUp,
    primaryCandles: primaryUp,
    higherCandles: higherUp,
    candles4h: candles4hUp,
    venueSnapshots: [
      makeVenueSnapshot({ exchange: 'okx', base: 'BTC', mid, spreadBps: 1.0, fundingRate: 0.0001, ageMs: 12_000, nowMs }),
      makeVenueSnapshot({ exchange: 'bybit', base: 'BTC', mid, spreadBps: 1.0, fundingRate: 0.0001, ageMs: 15_000, nowMs }),
    ],
    config: cloneDefaultConfig('LONG'),
    nowMs,
  });
  assert.equal(staleVenues.overallOutcome, 'REJECTED');
  assert.equal(staleVenues.liquidityStatus, 'FAIL');
  assert.equal(staleVenues.preferredExchange, null);
  assert.notEqual(staleVenues.verifierStatus, 'PASS');

  // 2b. Missing order books across all venues -> fails closed as BLOCKED
  const missingBooks = evaluateCandidatePipelineFromSnapshot({
    candidate: makeCandidateDescriptor('BTC'),
    timeframe: '15m',
    analysisExchange: 'okx',
    analysisSymbol: 'BTC-USDT-SWAP',
    lowerCandles: lowerUp,
    primaryCandles: primaryUp,
    higherCandles: higherUp,
    candles4h: candles4hUp,
    venueSnapshots: [
      {
        ...makeVenueSnapshot({ exchange: 'okx', base: 'BTC', mid, spreadBps: 1.0, fundingRate: 0.0001, nowMs }),
        orderBook: null,
      },
    ],
    config: cloneDefaultConfig('LONG'),
    nowMs,
  });
  assert.equal(missingBooks.overallOutcome, 'BLOCKED');
  assert.equal(missingBooks.liquidityStatus, 'BLOCKED');
  assert.equal(missingBooks.preferredExchange, null);

  // 3. Adverse funding exceeds 5 bps on all venues -> REJECTED
  const highFunding = evaluateCandidatePipelineFromSnapshot({
    candidate: makeCandidateDescriptor('BTC'),
    timeframe: '15m',
    analysisExchange: 'okx',
    analysisSymbol: 'BTC-USDT-SWAP',
    lowerCandles: lowerUp,
    primaryCandles: primaryUp,
    higherCandles: higherUp,
    candles4h: candles4hUp,
    venueSnapshots: [
      makeVenueSnapshot({ exchange: 'okx', base: 'BTC', mid, spreadBps: 1.0, fundingRate: 0.0012, nowMs }), // 12 bps adverse for LONG
    ],
    config: cloneDefaultConfig('LONG'),
    nowMs,
  });
  assert.equal(highFunding.overallOutcome, 'REJECTED');
  assert.equal(highFunding.fundingStatus, 'FAIL');
  assert.equal(highFunding.preferredExchange, null);

  // 4. Higher timeframe conflicts with primary uptrend -> REJECTED
  const mtfConflict = evaluateCandidatePipelineFromSnapshot({
    candidate: makeCandidateDescriptor('BTC'),
    timeframe: '15m',
    analysisExchange: 'okx',
    analysisSymbol: 'BTC-USDT-SWAP',
    lowerCandles: lowerUp,
    primaryCandles: primaryUp,
    higherCandles: higherDown,
    candles4h: candles4hUp,
    venueSnapshots: [
      makeVenueSnapshot({ exchange: 'okx', base: 'BTC', mid, spreadBps: 1.0, fundingRate: 0.0001, nowMs }),
    ],
    nowMs,
  });
  assert.equal(mtfConflict.overallOutcome, 'REJECTED');
  assert.equal(mtfConflict.candidateDirection, 'NONE');
  assert.equal(mtfConflict.signal_approved, false);
  assert.equal(mtfConflict.execution_enabled, false);
});

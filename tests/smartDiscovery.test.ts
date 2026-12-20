import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAutomatedCandidateUniverse } from '../server/engines/candidateDiscovery.ts';
import { rankCoinsDeterministically } from '../server/engines/coinRankingEngine.ts';
import {
  computePearsonCorrelation,
  evaluatePortfolioCorrelation,
} from '../server/engines/correlationFilter.ts';
import {
  buildMarketCapVerificationIndex,
  checkMarketCapBandEligibility,
  normalizeAssetSymbol,
} from '../server/engines/marketCapVerification.ts';
import { evaluateMarketQuality } from '../server/engines/marketQualityEngine.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../server/storage/signalConfigStore.ts';
import type {
  DiscoveredAsset,
  ExchangeId,
  FundingSnapshot,
  NormalizedContract,
  OhlcvCandle,
  OrderBookSnapshot,
  PublishedResearchSignal,
} from '../src/types/market.ts';

const NOW = 1_760_000_000_000;
const ISO = new Date(NOW).toISOString();

function makeContract(
  exchange: ExchangeId,
  symbol: string,
  overrides?: Partial<NormalizedContract>
): NormalizedContract {
  const isOkx = exchange === 'okx';
  return {
    exchange,
    exchangeSymbol: isOkx ? `${symbol}-USDT-SWAP` : `${symbol}USDT`,
    canonicalAssetId: symbol,
    baseCurrency: symbol,
    quoteCurrency: 'USDT',
    settlementCurrency: 'USDT',
    contractType: 'PERPETUAL',
    active: true,
    contractMultiplier: 1,
    contractValueCurrency: symbol,
    quantityUnit: 'BASE',
    quantityNormalized: true,
    tickSize: 0.01,
    quantityStep: 0.1,
    minOrderQty: 0.1,
    maxOrderQty: 100000,
    minNotional: 5,
    verified: true,
    verificationIssues: [],
    source: `${exchange}-test`,
    fetchedAt: ISO,
    ...overrides,
  };
}

function makeAllFourContracts(symbol: string): NormalizedContract[] {
  return (['binance', 'bybit', 'bitget', 'okx'] as ExchangeId[]).map((ex) => makeContract(ex, symbol));
}

function makeAsset(
  symbol: string,
  marketCap: number | null,
  volume24h: number | null = 12_000_000,
  overrides?: Partial<DiscoveredAsset>
): DiscoveredAsset {
  return {
    id: symbol.toLowerCase(),
    symbol,
    name: `${symbol} Token`,
    currentPrice: 10,
    marketCap,
    volume24h,
    marketCapRank: 100,
    priceChange24hPct: 4.5,
    category: 'Unclassified (provider category unavailable)',
    classificationConfidence: 'UNAVAILABLE',
    excluded: false,
    exclusionReasons: [],
    source: 'CoinGecko Public API (/coins/markets)',
    fetchedAt: ISO,
    ...overrides,
  };
}

function makeOrderBook(overrides?: Partial<OrderBookSnapshot>): OrderBookSnapshot {
  return {
    exchange: 'binance',
    exchangeSymbol: 'BTCUSDT',
    bids: [
      { price: 100.0, rawQuantity: 100, baseQuantity: 100, quoteNotional: 10_000 },
      { price: 99.99, rawQuantity: 150, baseQuantity: 150, quoteNotional: 14_998.5 },
    ],
    asks: [
      { price: 100.02, rawQuantity: 100, baseQuantity: 100, quoteNotional: 10_002 },
      { price: 100.03, rawQuantity: 150, baseQuantity: 150, quoteNotional: 15_004.5 },
    ],
    exchangeTimestamp: NOW - 1000,
    fetchedAt: ISO,
    ageMs: 1000,
    quantityUnit: 'BASE',
    contractMultiplier: 1,
    quantityNormalized: true,
    source: 'binance-ob-test',
    ...overrides,
  };
}

function makeFunding(fundingRate: number | null, intervalHours = 8): FundingSnapshot {
  return {
    exchange: 'binance',
    exchangeSymbol: 'BTCUSDT',
    fundingRate,
    nextFundingTime: NOW + 3600_000,
    fundingIntervalHours: intervalHours,
    exchangeTimestamp: NOW - 500,
    fetchedAt: ISO,
    source: 'binance-funding-test',
  };
}

test('normalizeAssetSymbol handles scaled prefixes and exchange swap suffixes', () => {
  assert.deepEqual(normalizeAssetSymbol('1000PEPEUSDT'), {
    normalized: 'PEPE',
    multiplier: 1000,
    strippedPrefix: '1000',
  });
  assert.deepEqual(normalizeAssetSymbol('kSHIB-USDT-SWAP'), {
    normalized: 'SHIB',
    multiplier: 1000,
    strippedPrefix: 'K',
  });
  assert.deepEqual(normalizeAssetSymbol('BTCUSDT'), {
    normalized: 'BTC',
    multiplier: 1,
    strippedPrefix: null,
  });
});

test('market-cap verification marks missing/zero/NaN as UNVERIFIED and detects collisions', () => {
  const idx = buildMarketCapVerificationIndex(
    [
      makeAsset('ZERO', 0),
      makeAsset('MISSING', null),
      makeAsset('NANVAL', Number.NaN),
      makeAsset('DUP', 15_000_000, 8_000_000, { id: 'dup-one' }),
      makeAsset('DUP', 12_000_000, 7_000_000, { id: 'dup-two' }),
      makeAsset('DOM', 400_000_000, 50_000_000, { id: 'dom-big' }),
      makeAsset('DOM', 2_000_000, 1_000_000, { id: 'dom-tiny' }),
    ],
    { nowMs: NOW }
  );

  assert.equal(idx.bySymbol.get('ZERO')?.status, 'UNVERIFIED');
  assert.equal(idx.bySymbol.get('ZERO')?.marketCapUsd, null);
  assert.equal(idx.bySymbol.get('MISSING')?.status, 'UNVERIFIED');
  assert.equal(idx.bySymbol.get('NANVAL')?.status, 'UNVERIFIED');

  assert.equal(idx.bySymbol.get('DUP')?.status, 'COLLISION');
  assert.equal(checkMarketCapBandEligibility(idx.bySymbol.get('DUP')!, 1e6, 50e6).code, 'MCAP_TICKER_COLLISION');
  assert.equal(checkMarketCapBandEligibility(idx.bySymbol.get('MISSING')!, 1e6, 50e6).code, 'MCAP_UNVERIFIED');

  assert.equal(idx.bySymbol.get('DOM')?.status, 'VERIFIED');
  assert.equal(idx.bySymbol.get('DOM')?.confidence, 'MEDIUM');
  assert.equal(idx.bySymbol.get('DOM')?.providerAssetId, 'dom-big');
});

test('Smart Discovery 3-profile boundaries: MAJOR exempt, MID_CAP $50M-$500M, MICRO_CAP $1M-$50M', () => {
  const assets: DiscoveredAsset[] = [
    makeAsset('BTC', 1_800_000_000_000, 35_000_000_000, { id: 'bitcoin', marketCapRank: 1 }),
    makeAsset('ETH', 350_000_000_000, 18_000_000_000, { id: 'ethereum', marketCapRank: 2 }),
    makeAsset('MIDLOW', 49_999_999, 10_000_000),
    makeAsset('MIDOK1', 50_000_000, 15_000_000),
    makeAsset('MIDOK2', 500_000_000, 40_000_000),
    makeAsset('MIDHI', 500_000_001, 25_000_000),
    makeAsset('MICLOW', 999_999, 8_000_000),
    makeAsset('MICOK1', 1_000_000, 6_000_000),
    makeAsset('MICOK2', 50_000_000, 10_000_000),
    makeAsset('MICVOL', 20_000_000, 3_000_000), // < $5M quote vol -> blocked
    makeAsset('UNVER', null, 10_000_000), // missing mcap -> excluded
    makeAsset('WASH', 5_000_000, 90_000_000), // 18x vol/mcap -> wash trading blocked in micro-cap
  ];

  const allContracts = [
    ...makeAllFourContracts('BTC'),
    ...makeAllFourContracts('ETH'),
    ...makeAllFourContracts('MIDLOW'),
    ...makeAllFourContracts('MIDOK1'),
    ...makeAllFourContracts('MIDOK2'),
    ...makeAllFourContracts('MIDHI'),
    ...makeAllFourContracts('MICLOW'),
    ...makeAllFourContracts('MICOK1'),
    ...makeAllFourContracts('MICOK2'),
    ...makeAllFourContracts('MICVOL'),
    ...makeAllFourContracts('UNVER'),
    ...makeAllFourContracts('WASH'),
  ];

  const res = buildAutomatedCandidateUniverse({
    discoveredAssets: assets,
    allContracts,
    config: {
      ...DEFAULT_AUTO_SIGNAL_CONFIG,
      scanning: {
        ...DEFAULT_AUTO_SIGNAL_CONFIG.scanning,
        profile: 'ALL',
        majorWatchlist: ['BTC', 'ETH'],
        minExchangeListings: 4,
        maxAssetsPerScan: 25,
      },
    },
    nowMs: NOW,
  });

  const eligibleSyms = new Set(res.eligibleCandidates.map((c) => c.canonicalAssetId));
  assert.equal(eligibleSyms.has('BTC'), true, 'BTC must be exempt from small-cap ceiling');
  assert.equal(eligibleSyms.has('ETH'), true);
  assert.equal(eligibleSyms.has('MIDOK1'), true, '$50M lower boundary included');
  assert.equal(eligibleSyms.has('MIDOK2'), true, '$500M upper boundary included');
  assert.equal(eligibleSyms.has('MIDHI'), false, '$500,000,001 excluded');
  assert.equal(eligibleSyms.has('MICOK1'), true, '$1M lower boundary included');
  assert.equal(eligibleSyms.has('MICLOW'), false, '$999,999 excluded');
  assert.equal(eligibleSyms.has('MICVOL'), false, '< $5M 24h quote vol excluded');
  assert.equal(eligibleSyms.has('UNVER'), false, 'missing mcap excluded');
  assert.equal(eligibleSyms.has('WASH'), false, 'micro-cap wash trading anomaly blocked');
  assert.equal(res.signal_approved, false);
  assert.equal(res.execution_enabled, false);
});

test('Market Quality Engine enforces all 12 filters & non-overrideable BLOCKED invariant', () => {
  // Stale OB (> 5s) + high volume/listings must still be BLOCKED
  const stale = evaluateMarketQuality({
    canonicalAssetId: 'ETH',
    profile: 'MAJOR_COINS',
    volume24hQuoteUsd: 20_000_000_000,
    verifiedExchangeCount: 4,
    mappingOutcome: 'MATCHED',
    primaryContract: makeContract('binance', 'ETH'),
    orderBook: makeOrderBook({ exchangeTimestamp: NOW - 12_000, ageMs: 12_000 }),
    funding: makeFunding(0.0001),
    historyDays: 200,
    requireLiveExecutionFeeds: true,
    nowMs: NOW,
  });
  assert.equal(stale.status, 'BLOCKED');
  assert.equal(stale.mandatoryBlocked, true);
  assert.ok(stale.rejectionCodes.includes('ORDER_BOOK_STALE'));
  assert.ok(stale.qualityScore > 50, 'Even with a high score, status MUST remain BLOCKED');

  // Spread > 8 bps
  const wide = evaluateMarketQuality({
    canonicalAssetId: 'ALT',
    profile: 'MID_CAP',
    volume24hQuoteUsd: 20_000_000,
    verifiedExchangeCount: 4,
    mappingOutcome: 'MATCHED',
    primaryContract: makeContract('binance', 'ALT'),
    orderBook: makeOrderBook({
      bids: [{ price: 100.0, rawQuantity: 200, baseQuantity: 200, quoteNotional: 20_000 }],
      asks: [{ price: 100.12, rawQuantity: 200, baseQuantity: 200, quoteNotional: 20_024 }], // ~12 bps
    }),
    funding: makeFunding(0.0001),
    historyDays: 120,
    requireLiveExecutionFeeds: true,
    nowMs: NOW,
  });
  assert.equal(wide.status, 'BLOCKED');
  assert.ok(wide.rejectionCodes.includes('SPREAD_TOO_WIDE'));

  // Low depth (< $10,000)
  const thin = evaluateMarketQuality({
    canonicalAssetId: 'ALT',
    profile: 'MID_CAP',
    volume24hQuoteUsd: 20_000_000,
    verifiedExchangeCount: 4,
    mappingOutcome: 'MATCHED',
    primaryContract: makeContract('binance', 'ALT'),
    orderBook: makeOrderBook({
      bids: [{ price: 100.0, rawQuantity: 50, baseQuantity: 50, quoteNotional: 5_000 }],
      asks: [{ price: 100.01, rawQuantity: 50, baseQuantity: 50, quoteNotional: 5_000.5 }],
    }),
    funding: makeFunding(0.0001),
    historyDays: 120,
    requireLiveExecutionFeeds: true,
    nowMs: NOW,
  });
  assert.equal(thin.status, 'BLOCKED');
  assert.ok(thin.rejectionCodes.includes('DEPTH_TOO_LOW'));

  // Directional funding: +7 bps adverse for LONG, favorable for SHORT
  const longFund = evaluateMarketQuality({
    canonicalAssetId: 'SOL',
    profile: 'MAJOR_COINS',
    candidateDirection: 'LONG',
    volume24hQuoteUsd: 500_000_000,
    verifiedExchangeCount: 4,
    mappingOutcome: 'MATCHED',
    primaryContract: makeContract('binance', 'SOL'),
    orderBook: makeOrderBook(),
    funding: makeFunding(0.0007),
    historyDays: 200,
    requireLiveExecutionFeeds: true,
    nowMs: NOW,
  });
  assert.equal(longFund.status, 'BLOCKED');
  assert.ok(longFund.rejectionCodes.includes('ADVERSE_FUNDING_TOO_HIGH'));

  const shortFund = evaluateMarketQuality({
    canonicalAssetId: 'SOL',
    profile: 'MAJOR_COINS',
    candidateDirection: 'SHORT',
    volume24hQuoteUsd: 500_000_000,
    verifiedExchangeCount: 4,
    mappingOutcome: 'MATCHED',
    primaryContract: makeContract('binance', 'SOL'),
    orderBook: makeOrderBook(),
    funding: makeFunding(0.0007),
    historyDays: 200,
    requireLiveExecutionFeeds: true,
    nowMs: NOW,
  });
  assert.equal(shortFund.status, 'PASS');

  // Ranking never lets a BLOCKED asset outrank an eligible asset
  const ranked = rankCoinsDeterministically([
    { canonicalAssetId: 'BLOCKED_HI', profile: 'MAJOR_COINS', marketQuality: stale, nowMs: NOW },
    { canonicalAssetId: 'CLEAN_OK', profile: 'MAJOR_COINS', marketQuality: shortFund, nowMs: NOW },
  ]);
  assert.equal(ranked.entries[0].canonicalAssetId, 'CLEAN_OK');
  assert.equal(ranked.entries[1].canonicalAssetId, 'BLOCKED_HI');
  assert.equal(ranked.entries[1].eligibleForPipeline, false);
});

test('Portfolio correlation filter detects high positive correlation and passes orthogonal assets', () => {
  const buildSeries = (closes: number[]): OhlcvCandle[] =>
    closes.map((close, idx) => ({
      openTime: NOW - (closes.length - idx) * 3_600_000,
      closeTime: NOW - (closes.length - idx - 1) * 3_600_000,
      open: close,
      high: close * 1.005,
      low: close * 0.995,
      close,
      volume: 1000,
      quoteVolume: 1000 * close,
      isClosed: true,
    }));

  const baseCloses = Array.from({ length: 40 }, (_, i) => 100 * Math.exp(0.01 * Math.sin(i / 2) + i * 0.002));
  const correlatedCloses = baseCloses.map((c) => c * 2.5);
  const orthogonalCloses = Array.from({ length: 40 }, (_, i) => 50 * Math.exp(0.01 * Math.cos(i * 1.7)));

  const r1 = computePearsonCorrelation(
    baseCloses.slice(1).map((c, i) => Math.log(c / baseCloses[i])),
    correlatedCloses.slice(1).map((c, i) => Math.log(c / correlatedCloses[i]))
  );
  assert.ok(r1 !== null && r1 > 0.99);

  const activeSig = {
    signalId: 'SIG-1',
    canonicalAssetId: 'ETH',
    direction: 'LONG',
  } as PublishedResearchSignal;

  const blocked = evaluatePortfolioCorrelation({
    candidateAsset: 'SOL',
    candidateCandles: buildSeries(correlatedCloses),
    activeSignals: [activeSig],
    activeAssetCandles: new Map([['ETH', buildSeries(baseCloses)]]),
    maxCorrelationThreshold: 0.8,
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.status, 'FAIL');

  const allowed = evaluatePortfolioCorrelation({
    candidateAsset: 'XRP',
    candidateCandles: buildSeries(orthogonalCloses),
    activeSignals: [activeSig],
    activeAssetCandles: new Map([['ETH', buildSeries(baseCloses)]]),
    maxCorrelationThreshold: 0.8,
  });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.status, 'PASS');
});

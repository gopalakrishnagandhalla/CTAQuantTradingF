import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAutomatedCandidateUniverse } from '../server/engines/candidateDiscovery.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../server/storage/signalConfigStore.ts';
import {
  SUPPORTED_EXCHANGES,
  type AutoSignalConfig,
  type DiscoveredAsset,
  type ExchangeId,
  type NormalizedContract,
} from '../src/types/market.ts';

/**
 * SYNTHETIC TEST FIXTURE HELPERS (NOT LIVE MARKET DATA).
 */
function makeSyntheticAsset(overrides: Partial<DiscoveredAsset> & { symbol: string }): DiscoveredAsset {
  const sym = overrides.symbol.toUpperCase();
  return {
    id: overrides.id ?? sym.toLowerCase(),
    symbol: sym,
    name: overrides.name ?? `${sym} Protocol`,
    currentPrice: overrides.currentPrice ?? 1.25,
    marketCap: overrides.marketCap !== undefined ? overrides.marketCap : 20_000_000,
    volume24h: overrides.volume24h !== undefined ? overrides.volume24h : 8_000_000,
    marketCapRank: overrides.marketCapRank ?? 450,
    priceChange24hPct: overrides.priceChange24hPct ?? 3.2,
    category: overrides.category ?? 'Unclassified (provider category unavailable)',
    classificationConfidence: overrides.classificationConfidence ?? 'UNAVAILABLE',
    excluded: overrides.excluded ?? false,
    exclusionReasons: overrides.exclusionReasons ?? [],
    source: 'synthetic-test-fixture',
    fetchedAt: new Date(Date.UTC(2026, 5, 10, 12, 0, 0)).toISOString(),
  };
}

function makeContractsOnExchanges(
  base: string,
  exchanges: ExchangeId[],
  options?: { scaledBase?: string }
): NormalizedContract[] {
  const actualBase = (options?.scaledBase ?? base).toUpperCase();
  return exchanges.map((exchange) => ({
    exchange,
    exchangeSymbol: exchange === 'okx' ? `${actualBase}-USDT-SWAP` : `${actualBase}USDT`,
    canonicalAssetId: actualBase,
    baseCurrency: actualBase,
    quoteCurrency: 'USDT',
    settlementCurrency: 'USDT',
    contractType: 'PERPETUAL',
    active: true,
    contractMultiplier: 1,
    contractValueCurrency: actualBase,
    quantityUnit: 'BASE',
    quantityNormalized: true,
    tickSize: 0.001,
    quantityStep: 1,
    minOrderQty: 1,
    maxOrderQty: 1_000_000,
    minNotional: 5,
    verified: true,
    verificationIssues: [],
    source: 'synthetic-test-fixture',
    fetchedAt: new Date(Date.UTC(2026, 5, 10, 12, 0, 0)).toISOString(),
  }));
}

function cloneDefaultConfig(): AutoSignalConfig {
  return JSON.parse(JSON.stringify(DEFAULT_AUTO_SIGNAL_CONFIG)) as AutoSignalConfig;
}

test('Phase D Profile A (Major Coins): verifies 4/4 contracts, blocks prohibited tokens, under-listed, and ambiguous scaled contracts', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const cfg = cloneDefaultConfig();
  cfg.scanning.profile = 'MAJOR_COINS';
  cfg.scanning.majorWatchlist = ['BTC', 'ETH', 'USDC', 'PARTIAL', 'PEPE'];

  const discoveredAssets: DiscoveredAsset[] = [
    makeSyntheticAsset({ symbol: 'BTC', name: 'Bitcoin', currentPrice: 95000, marketCap: 1_900_000_000_000, volume24h: 35_000_000_000 }),
    makeSyntheticAsset({ symbol: 'ETH', name: 'Ethereum', currentPrice: 3200, marketCap: 380_000_000_000, volume24h: 18_000_000_000 }),
    makeSyntheticAsset({
      symbol: 'USDC',
      name: 'USD Coin',
      currentPrice: 1.0,
      marketCap: 45_000_000_000,
      category: 'Stablecoin',
      classificationConfidence: 'CONFIRMED',
      excluded: true,
      exclusionReasons: ['Excluded: Stablecoin (confirmed symbol list)'],
    }),
  ];

  const allContracts: NormalizedContract[] = [
    ...makeContractsOnExchanges('BTC', [...SUPPORTED_EXCHANGES]),
    ...makeContractsOnExchanges('ETH', [...SUPPORTED_EXCHANGES]),
    ...makeContractsOnExchanges('USDC', [...SUPPORTED_EXCHANGES]),
    ...makeContractsOnExchanges('PARTIAL', ['binance', 'bybit']), // only 2/4
    // Ambiguous scaled contract mismatch: 1000PEPE on binance vs PEPE on okx/bybit/bitget
    ...makeContractsOnExchanges('PEPE', ['binance'], { scaledBase: '1000PEPE' }),
    ...makeContractsOnExchanges('PEPE', ['bybit', 'bitget', 'okx']),
  ];

  const result = buildAutomatedCandidateUniverse({
    discoveredAssets,
    allContracts,
    config: cfg,
    nowMs,
  });

  assert.equal(result.profile, 'MAJOR_COINS');
  assert.equal(result.profileA.active, true);
  assert.equal(result.profileB.active, false);
  assert.equal(result.profileA.requestedCount, 5);
  assert.equal(result.profileA.eligibleCount, 2);
  assert.equal(result.profileA.rejectedCount, 3);
  assert.deepEqual(
    result.eligibleCandidates.map((c) => c.canonicalAssetId),
    ['BTC', 'ETH']
  );

  const usdcRej = result.rejectedCandidates.find((c) => c.canonicalAssetId === 'USDC');
  assert.ok(usdcRej && usdcRej.rejectionReasons.some((r) => r.includes('Stablecoin')));

  const partialRej = result.rejectedCandidates.find((c) => c.canonicalAssetId === 'PARTIAL');
  assert.ok(partialRej && partialRej.rejectionReasons.some((r) => r.includes('2/4')));

  const pepeRej = result.rejectedCandidates.find((c) => c.canonicalAssetId === 'PEPE');
  assert.ok(pepeRej && pepeRej.mappingOutcome === 'AMBIGUOUS');

  assert.equal(result.signal_approved, false);
  assert.equal(result.execution_enabled, false);
});

test('Phase D Profile B (Small-Cap Futures): enforces $1M-$50M band, exclusions, 4/4 listings, volume sort, and cap', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const cfg = cloneDefaultConfig();
  cfg.scanning.profile = 'SMALL_CAP_FUTURES';
  cfg.scanning.minMarketCapUsd = 1_000_000;
  cfg.scanning.maxMarketCapUsd = 50_000_000;
  cfg.scanning.minExchangeListings = 4;
  cfg.scanning.maxAssetsPerScan = 2;

  const discoveredAssets: DiscoveredAsset[] = [
    // Eligible small-caps (4/4 listings)
    makeSyntheticAsset({ symbol: 'ALPHAX', marketCap: 15_000_000, volume24h: 12_000_000 }),
    makeSyntheticAsset({ symbol: 'BETAX', marketCap: 35_000_000, volume24h: 28_000_000 }),
    makeSyntheticAsset({ symbol: 'GAMMAX', marketCap: 8_000_000, volume24h: 4_000_000 }),
    // Outside market-cap band
    makeSyntheticAsset({ symbol: 'TINY', marketCap: 500_000, volume24h: 900_000 }),
    makeSyntheticAsset({ symbol: 'HUGE', marketCap: 120_000_000, volume24h: 50_000_000 }),
    // Excluded prohibited category inside $1M-$50M band
    makeSyntheticAsset({
      symbol: 'PAXG',
      name: 'PAX Gold',
      marketCap: 25_000_000,
      volume24h: 20_000_000,
      category: 'RWA Token',
      classificationConfidence: 'CONFIRMED',
      excluded: true,
      exclusionReasons: ['Excluded: Real-World Asset (RWA) token'],
    }),
    // Inside band but only 3/4 exchanges
    makeSyntheticAsset({ symbol: 'THREEEX', marketCap: 18_000_000, volume24h: 15_000_000 }),
  ];

  const allContracts: NormalizedContract[] = [
    ...makeContractsOnExchanges('ALPHAX', [...SUPPORTED_EXCHANGES]),
    ...makeContractsOnExchanges('BETAX', [...SUPPORTED_EXCHANGES]),
    ...makeContractsOnExchanges('GAMMAX', [...SUPPORTED_EXCHANGES]),
    ...makeContractsOnExchanges('TINY', [...SUPPORTED_EXCHANGES]),
    ...makeContractsOnExchanges('HUGE', [...SUPPORTED_EXCHANGES]),
    ...makeContractsOnExchanges('PAXG', [...SUPPORTED_EXCHANGES]),
    ...makeContractsOnExchanges('THREEEX', ['binance', 'bybit', 'okx']),
  ];

  const result = buildAutomatedCandidateUniverse({
    discoveredAssets,
    allContracts,
    config: cfg,
    nowMs,
  });

  assert.equal(result.profileA.active, false);
  assert.equal(result.profileB.active, true);
  assert.equal(result.profileB.excludedCategoryCount, 1);
  assert.equal(result.profileB.mcapEligibleCount, 4); // ALPHAX, BETAX, GAMMAX, THREEEX
  assert.equal(result.profileB.eligibleCount, 3); // ALPHAX, BETAX, GAMMAX
  assert.equal(result.totalEligibleBeforeCap, 3);
  // Capped to maxAssetsPerScan = 2, sorted by 24h volume desc -> BETAX (28M), ALPHAX (12M)
  assert.deepEqual(
    result.eligibleCandidates.map((c) => c.canonicalAssetId),
    ['BETAX', 'ALPHAX']
  );
  assert.ok(result.excludedSample.some((e) => e.symbol === 'PAXG'));
  const threeRej = result.rejectedCandidates.find((c) => c.canonicalAssetId === 'THREEEX');
  assert.ok(threeRej && threeRej.verifiedExchangeCount === 3);
});

test('Phase D Combined Mode (BOTH): prioritizes Profile A before Profile B, deduplicates overlap, and surfaces provider errors', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const cfg = cloneDefaultConfig();
  cfg.scanning.profile = 'BOTH';
  cfg.scanning.majorWatchlist = ['SOL', 'OVERLAP'];
  cfg.scanning.maxAssetsPerScan = 10;

  const discoveredAssets: DiscoveredAsset[] = [
    makeSyntheticAsset({ symbol: 'SOL', marketCap: 85_000_000_000, volume24h: 4_000_000_000 }),
    // OVERLAP appears in both Profile A watchlist and Profile B $1M-$50M band
    makeSyntheticAsset({ symbol: 'OVERLAP', marketCap: 25_000_000, volume24h: 9_000_000 }),
    makeSyntheticAsset({ symbol: 'SMALLCAP', marketCap: 12_000_000, volume24h: 30_000_000 }),
  ];

  const allContracts: NormalizedContract[] = [
    ...makeContractsOnExchanges('SOL', [...SUPPORTED_EXCHANGES]),
    ...makeContractsOnExchanges('OVERLAP', [...SUPPORTED_EXCHANGES]),
    ...makeContractsOnExchanges('SMALLCAP', [...SUPPORTED_EXCHANGES]),
  ];

  const result = buildAutomatedCandidateUniverse({
    discoveredAssets,
    allContracts,
    config: cfg,
    contractErrors: { binance: 'Simulated HTTP 429 warning' },
    nowMs,
  });

  // Order must be Profile A watchlist order (SOL, OVERLAP) then Profile B (SMALLCAP)
  assert.deepEqual(
    result.eligibleCandidates.map((c) => c.canonicalAssetId),
    ['SOL', 'OVERLAP', 'SMALLCAP']
  );

  const overlap = result.eligibleCandidates.find((c) => c.canonicalAssetId === 'OVERLAP');
  assert.ok(overlap);
  assert.deepEqual(overlap.profiles, ['MAJOR_COINS', 'SMALL_CAP_FUTURES']);
  assert.ok(result.providerErrors.some((e) => e.includes('BINANCE') && e.includes('429')));
  assert.equal(result.signal_approved, false);
  assert.equal(result.execution_enabled, false);
});

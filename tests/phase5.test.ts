import assert from 'node:assert/strict';
import test from 'node:test';
import { runMultiExchangeComparison } from '../server/engines/analyzer.ts';
import {
  clearScannerHistoryForTests,
  DEFAULT_SCANNER_CONFIG,
  getLastScannerRun,
  getScannerHistory,
  runLiveMarketScanner,
} from '../server/engines/scanner.ts';
import { clearDiscoveryCacheForTests } from '../server/providers/coingecko.ts';
import { resetProviderHealthForTests, setFetchImplementation } from '../server/providers/http.ts';
import { clearContractsCacheForTests } from '../server/providers/index.ts';
import { TIMEFRAME_MS, type OhlcvCandle, type Timeframe } from '../src/types/market.ts';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeTrendingCandles(
  count: number,
  timeframe: Timeframe,
  direction: 'UP' | 'DOWN',
  nowMs: number,
  volumeExpansion = true
): OhlcvCandle[] {
  const tfMs = TIMEFRAME_MS[timeframe];
  const lastClosedOpen = nowMs - 10_000 - tfMs;
  const start = lastClosedOpen - (count - 1) * tfMs;
  const candles: OhlcvCandle[] = [];
  let price = direction === 'UP' ? 100 : 400;

  for (let i = 0; i < count; i += 1) {
    const openTime = start + i * tfMs;
    const closeTime = openTime + tfMs;
    const phase = i % 10;
    const delta =
      direction === 'UP'
        ? i < 70
          ? phase < 6
            ? 2.0
            : -0.8
          : phase < 6
            ? 1.8
            : -2.5
        : i < 70
          ? phase < 6
            ? -2.0
            : 0.8
          : phase < 6
            ? -1.8
            : 2.5;
    const open = price;
    const close = Math.max(5, price + delta);
    const high = Math.max(open, close) + 0.5;
    const low = Math.max(1, Math.min(open, close) - 0.5);
    const isLastExpanded = volumeExpansion && i === count - 1;
    const volume = isLastExpanded ? 3000 : 1000;
    const adjOpen = isLastExpanded
      ? direction === 'UP'
        ? Math.max(1, close - 0.8)
        : close + 0.8
      : open;
    const adjHigh = isLastExpanded
      ? direction === 'UP'
        ? close + 0.1
        : Math.max(adjOpen, close) + 0.2
      : high;
    const adjLow = isLastExpanded
      ? direction === 'UP'
        ? Math.max(1, Math.min(adjOpen, close) - 0.2)
        : Math.max(1, close - 0.1)
      : low;

    candles.push({
      openTime,
      closeTime,
      open: adjOpen,
      high: adjHigh,
      low: adjLow,
      close,
      volume,
      quoteVolume: volume * close,
      isClosed: true,
    });
    price = close;
  }
  return candles;
}

function toBybitKlines(candles: OhlcvCandle[]): string[][] {
  return [...candles]
    .reverse()
    .map((c) => [
      String(c.openTime),
      String(c.open),
      String(c.high),
      String(c.low),
      String(c.close),
      String(c.volume),
      String(c.quoteVolume ?? c.volume * c.close),
    ]);
}

test('Phase 5 Scanner Defaults: exact 4-exchange universe, $1M-$50M band, 4-of-4 listings', () => {
  assert.deepEqual(DEFAULT_SCANNER_CONFIG.enabledExchanges, ['binance', 'bybit', 'bitget', 'okx']);
  assert.equal(DEFAULT_SCANNER_CONFIG.minMarketCapUsd, 1_000_000);
  assert.equal(DEFAULT_SCANNER_CONFIG.maxMarketCapUsd, 50_000_000);
  assert.equal(DEFAULT_SCANNER_CONFIG.minExchangeListings, 4);
  assert.equal(DEFAULT_SCANNER_CONFIG.riskRewardReference, 3);
});

test('Phase 5 Scanner Pipeline: runs complete 15-step sequence, excludes prohibited categories, retains rejected/blocked audit trail, supports configurable thresholds & candidate history', async () => {
  try {
    resetProviderHealthForTests();
    clearContractsCacheForTests();
    clearDiscoveryCacheForTests();
    clearScannerHistoryForTests();

    const now = Date.now();
    const up15m = makeTrendingCandles(108, '15m', 'UP', now);
    const down15m = makeTrendingCandles(108, '15m', 'DOWN', now);
    const up1h = makeTrendingCandles(108, '1h', 'UP', now);
    const up4h = makeTrendingCandles(108, '4h', 'UP', now);
    const lastClose = up1h[up1h.length - 1].close;

    setFetchImplementation(async (input) => {
      const url = String(input);

      // CoinGecko discovery
      if (url.includes('api.coingecko.com')) {
        const page = new URL(url).searchParams.get('page');
        if (page !== '1') return jsonResponse([]);
        return jsonResponse([
          // Excluded categories (must NOT enter mcapEligible)
          { id: 'tether', symbol: 'usdt', name: 'Tether', current_price: 1, market_cap: 20_000_000, market_cap_rank: 1, total_volume: 10_000_000, price_change_percentage_24h: 0 },
          { id: 'usd-peg', symbol: 'usdx', name: 'Synthetic USD Dollar', current_price: 1.0, market_cap: 15_000_000, market_cap_rank: 2, total_volume: 1_000_000, price_change_percentage_24h: 0 },
          { id: 'pax-gold', symbol: 'paxg', name: 'PAX Gold', current_price: 2500, market_cap: 25_000_000, market_cap_rank: 3, total_volume: 2_000_000, price_change_percentage_24h: 0.1 },
          { id: 'btcup', symbol: 'btcup', name: 'BTCUP Leveraged', current_price: 12, market_cap: 10_000_000, market_cap_rank: 4, total_volume: 1_000_000, price_change_percentage_24h: 2 },
          // Eligible in $1M-$50M band
          { id: 'alpha', symbol: 'alpha', name: 'Alpha Protocol', current_price: lastClose, market_cap: 25_000_000, market_cap_rank: 5, total_volume: 12_000_000, price_change_percentage_24h: 4.5 },
          { id: 'beta', symbol: 'beta', name: 'Beta Network', current_price: lastClose, market_cap: 18_000_000, market_cap_rank: 6, total_volume: 9_000_000, price_change_percentage_24h: 1.2 },
          { id: 'gamma', symbol: 'gamma', name: 'Gamma Token', current_price: lastClose, market_cap: 12_000_000, market_cap_rank: 7, total_volume: 5_000_000, price_change_percentage_24h: 0.8 },
          { id: 'pepe', symbol: 'pepe', name: 'Pepe', current_price: 0.00001, market_cap: 30_000_000, market_cap_rank: 8, total_volume: 15_000_000, price_change_percentage_24h: 3.1 },
          // Above $50M default max (for configurable threshold test)
          { id: 'large', symbol: 'large', name: 'Large Cap', current_price: lastClose, market_cap: 500_000_000, market_cap_rank: 9, total_volume: 80_000_000, price_change_percentage_24h: 2.0 },
        ]);
      }

      // Binance contracts: ALPHA, BETA, GAMMA, 1000PEPE (scaled!), LARGE
      if (url.includes('fapi.binance.com/fapi/v1/exchangeInfo')) {
        const mk = (sym: string, base: string) => ({
          symbol: sym,
          baseAsset: base,
          quoteAsset: 'USDT',
          marginAsset: 'USDT',
          contractType: 'PERPETUAL',
          status: 'TRADING',
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.01' },
            { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '10000' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
          ],
        });
        return jsonResponse({
          symbols: [
            mk('ALPHAUSDT', 'ALPHA'),
            mk('BETAUSDT', 'BETA'),
            mk('GAMMAUSDT', 'GAMMA'),
            mk('1000PEPEUSDT', '1000PEPE'),
            mk('LARGEUSDT', 'LARGE'),
          ],
        });
      }

      // Bybit contracts: ALPHA, BETA, GAMMA, LARGE
      if (url.includes('api.bybit.com/v5/market/instruments-info')) {
        const mk = (sym: string, base: string) => ({
          symbol: sym,
          baseCoin: base,
          quoteCoin: 'USDT',
          settleCoin: 'USDT',
          contractType: 'LinearPerpetual',
          status: 'Trading',
          priceFilter: { tickSize: '0.01' },
          lotSizeFilter: { qtyStep: '0.01', minOrderQty: '0.01', maxOrderQty: '10000', minNotionalValue: '5' },
        });
        return jsonResponse({
          retCode: 0,
          result: {
            list: [
              mk('ALPHAUSDT', 'ALPHA'),
              mk('BETAUSDT', 'BETA'),
              mk('GAMMAUSDT', 'GAMMA'),
              mk('LARGEUSDT', 'LARGE'),
            ],
          },
        });
      }

      // Bitget contracts: ALPHA, BETA, LARGE (no GAMMA -> only 2 exchanges!)
      if (url.includes('api.bitget.com/api/v2/mix/market/contracts')) {
        const mk = (sym: string, base: string) => ({
          symbol: sym,
          baseCoin: base,
          quoteCoin: 'USDT',
          symbolType: 'perpetual',
          symbolStatus: 'normal',
          pricePlace: '2',
          priceEndStep: '1',
          sizeMultiplier: '0.01',
          minTradeNum: '0.01',
          minTradeUSDT: '5',
        });
        return jsonResponse({
          code: '00000',
          data: [mk('ALPHAUSDT', 'ALPHA'), mk('BETAUSDT', 'BETA'), mk('LARGEUSDT', 'LARGE')],
        });
      }

      // OKX contracts: ALPHA, BETA, PEPE (unscaled -> creates AMBIGUOUS with 1000PEPE!), LARGE
      if (url.includes('www.okx.com/api/v5/public/instruments')) {
        const mk = (instId: string, base: string) => ({
          instId,
          instType: 'SWAP',
          uly: `${base}-USDT`,
          ctType: 'linear',
          settleCcy: 'USDT',
          state: 'live',
          ctVal: '1',
          ctMult: '1',
          ctValCcy: base,
          tickSz: '0.01',
          lotSz: '1',
          minSz: '1',
        });
        return jsonResponse({
          code: '0',
          data: [
            mk('ALPHA-USDT-SWAP', 'ALPHA'),
            mk('BETA-USDT-SWAP', 'BETA'),
            mk('PEPE-USDT-SWAP', 'PEPE'),
            mk('LARGE-USDT-SWAP', 'LARGE'),
          ],
        });
      }

      // Bybit market data for deep evaluation (preferredExchange = bybit)
      if (url.includes('api.bybit.com/v5/market/tickers')) {
        const sym = new URL(url).searchParams.get('symbol') ?? 'ALPHAUSDT';
        return jsonResponse({
          retCode: 0,
          time: Date.now(),
          result: {
            list: [
              {
                symbol: sym,
                lastPrice: String(lastClose),
                bid1Price: String(lastClose - 0.02),
                ask1Price: String(lastClose + 0.02),
                volume24h: '5000',
                turnover24h: String(5000 * lastClose),
                markPrice: String(lastClose),
                indexPrice: String(lastClose),
                fundingRate: '0.0001',
                nextFundingTime: String(Date.now() + 3600_000),
                openInterest: '12000',
                openInterestValue: String(12000 * lastClose),
              },
            ],
          },
        });
      }

      if (url.includes('api.bybit.com/v5/market/orderbook')) {
        return jsonResponse({
          retCode: 0,
          result: {
            ts: Date.now() - 300,
            b: [[String(lastClose - 0.02), '120']],
            a: [[String(lastClose + 0.02), '120']],
          },
        });
      }

      if (url.includes('api.bybit.com/v5/market/kline')) {
        const parsed = new URL(url);
        const sym = parsed.searchParams.get('symbol');
        const interval = parsed.searchParams.get('interval');
        // BETA has conflicting 15m confirmation downtrend vs 1h uptrend -> REJECTED at MTF/Verifier!
        if (sym === 'BETAUSDT' && interval === '15') {
          return jsonResponse({ retCode: 0, result: { list: toBybitKlines(down15m) } });
        }
        const list =
          interval === '15' ? toBybitKlines(up15m) : interval === '240' ? toBybitKlines(up4h) : toBybitKlines(up1h);
        return jsonResponse({ retCode: 0, result: { list } });
      }

      throw new Error(`Unexpected URL in Phase 5 scanner test: ${url}`);
    });

    // Run 1: Default thresholds ($1M-$50M, 4 of 4 exchanges)
    const run1 = await runLiveMarketScanner();
    assert.equal(run1.scanMode, 'MANUAL_ON_DEMAND');
    assert.equal(run1.discoveredCount, 9);
    assert.equal(run1.excludedAssetsCount, 4); // USDT, USDX, PAXG, BTCUP excluded
    assert.equal(run1.mcapEligibleCount, 4); // ALPHA, BETA, GAMMA, PEPE (LARGE excluded by >$50M cap)
    assert.equal(run1.mappingEligibleCount, 2); // ALPHA, BETA on all 4 verified exchanges
    assert.equal(run1.evaluatedCount, 2);

    const alpha = run1.candidates.find((c) => c.canonicalAssetId === 'ALPHA');
    const beta = run1.candidates.find((c) => c.canonicalAssetId === 'BETA');
    const gamma = run1.candidates.find((c) => c.canonicalAssetId === 'GAMMA');
    const pepe = run1.candidates.find((c) => c.canonicalAssetId === 'PEPE');

    // ALPHA passes all 15 steps, but NEVER sets signal_approved or execution_enabled to true!
    assert.ok(alpha);
    assert.equal(alpha.overallStatus, 'FILTERS_PASSED');
    assert.equal(alpha.steps.length, 15);
    assert.equal(alpha.verificationStatus, 'PASS');
    assert.equal(alpha.signal_approved, false);
    assert.equal(alpha.execution_enabled, false);

    // BETA rejected at MTF/Verifier and remains visible in audit trail
    assert.ok(beta);
    assert.equal(beta.overallStatus, 'REJECTED');
    assert.equal(beta.mtfCheckStatus, 'FAIL');
    assert.ok(beta.blockingReasons.length > 0);
    assert.equal(beta.signal_approved, false);

    // GAMMA rejected at Step 2 (2/4 listings) and remains visible in audit trail
    assert.ok(gamma);
    assert.equal(gamma.overallStatus, 'REJECTED');
    assert.equal(gamma.verifiedExchangeCount, 2);
    assert.equal(gamma.signal_approved, false);

    // PEPE blocked as AMBIGUOUS (1000PEPE vs PEPE scaled mismatch) and remains visible
    assert.ok(pepe);
    assert.equal(pepe.overallStatus, 'BLOCKED');
    assert.equal(pepe.signal_approved, false);

    // Run 2: Configurable thresholds (widen MCap to $1B, lower minExchangeListings to 2)
    const run2 = await runLiveMarketScanner({
      minMarketCapUsd: 1_000_000,
      maxMarketCapUsd: 1_000_000_000,
      minExchangeListings: 2,
    });
    assert.equal(run2.mcapEligibleCount, 5); // Now includes LARGE
    assert.equal(run2.mappingEligibleCount, 4); // ALPHA, BETA, GAMMA, LARGE
    assert.ok(run2.candidates.find((c) => c.canonicalAssetId === 'GAMMA')?.overallStatus === 'FILTERS_PASSED');
    assert.ok(run2.candidates.find((c) => c.canonicalAssetId === 'LARGE')?.overallStatus === 'FILTERS_PASSED');

    // Candidate History retains both runs newest-first
    const history = getScannerHistory();
    assert.equal(history.length, 2);
    assert.equal(history[0].runId, run2.runId);
    assert.equal(history[1].runId, run1.runId);
    assert.equal(getLastScannerRun()?.runId, run2.runId);
  } finally {
    setFetchImplementation(null);
    clearContractsCacheForTests();
    clearDiscoveryCacheForTests();
    clearScannerHistoryForTests();
    resetProviderHealthForTests();
  }
});

test('Phase 5 Multi-Exchange Comparison: computes price dispersion, detects stale snapshots, highlights depth divergence & missing providers', async () => {
  try {
    resetProviderHealthForTests();
    clearContractsCacheForTests();

    const now = Date.now();

    setFetchImplementation(async (input) => {
      const url = String(input);

      // Contracts across 3 exchanges (Bitget missing BTC to verify missing-provider highlight)
      if (url.includes('fapi.binance.com/fapi/v1/exchangeInfo')) {
        return jsonResponse({
          symbols: [
            {
              symbol: 'BTCUSDT',
              baseAsset: 'BTC',
              quoteAsset: 'USDT',
              marginAsset: 'USDT',
              contractType: 'PERPETUAL',
              status: 'TRADING',
              filters: [
                { filterType: 'PRICE_FILTER', tickSize: '0.1' },
                { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '100' },
                { filterType: 'MIN_NOTIONAL', notional: '5' },
              ],
            },
          ],
        });
      }
      if (url.includes('api.bybit.com/v5/market/instruments-info')) {
        return jsonResponse({
          retCode: 0,
          result: {
            list: [
              {
                symbol: 'BTCUSDT',
                baseCoin: 'BTC',
                quoteCoin: 'USDT',
                settleCoin: 'USDT',
                contractType: 'LinearPerpetual',
                status: 'Trading',
                priceFilter: { tickSize: '0.1' },
                lotSizeFilter: { qtyStep: '0.001', minOrderQty: '0.001', maxOrderQty: '100', minNotionalValue: '5' },
              },
            ],
          },
        });
      }
      if (url.includes('api.bitget.com/api/v2/mix/market/contracts')) {
        return jsonResponse({ code: '00000', data: [] }); // BTC absent on Bitget
      }
      if (url.includes('www.okx.com/api/v5/public/instruments')) {
        return jsonResponse({
          code: '0',
          data: [
            {
              instId: 'BTC-USDT-SWAP',
              instType: 'SWAP',
              ctType: 'linear',
              settleCcy: 'USDT',
              state: 'live',
              ctVal: '0.01',
              ctMult: '1',
              ctValCcy: 'BTC',
              tickSz: '0.1',
              lotSz: '1',
              minSz: '1',
            },
          ],
        });
      }

      // Binance market data: last=100000, deep book, fresh
      if (url.includes('fapi.binance.com/fapi/v1/ticker/24hr')) {
        return jsonResponse({ lastPrice: '100000', volume: '1000', quoteVolume: '100000000', closeTime: now });
      }
      if (url.includes('fapi.binance.com/fapi/v1/ticker/bookTicker')) {
        return jsonResponse({ bidPrice: '99999', askPrice: '100001', time: now });
      }
      if (url.includes('fapi.binance.com/fapi/v1/premiumIndex')) {
        return jsonResponse({ markPrice: '100000', indexPrice: '100000', lastFundingRate: '0.0001', nextFundingTime: now + 3600_000, time: now });
      }
      if (url.includes('fapi.binance.com/fapi/v1/openInterest')) {
        return jsonResponse({ openInterest: '5000', time: now });
      }
      if (url.includes('fapi.binance.com/fapi/v1/depth')) {
        return jsonResponse({ T: now - 500, bids: [['99999', '10']], asks: [['100001', '10']] }); // 1M USDT depth
      }
      if (url.includes('fapi.binance.com/fapi/v1/klines')) {
        return jsonResponse([]);
      }

      // Bybit market data: last=100250 (+25 bps dispersion!), thin book, STALE (20s old!)
      if (url.includes('api.bybit.com/v5/market/tickers')) {
        return jsonResponse({
          retCode: 0,
          time: now,
          result: {
            list: [
              {
                symbol: 'BTCUSDT',
                lastPrice: '100250',
                bid1Price: '100249',
                ask1Price: '100251',
                volume24h: '500',
                turnover24h: '50000000',
                fundingRate: '0.0002',
                nextFundingTime: String(now + 3600_000),
                openInterest: '3000',
              },
            ],
          },
        });
      }
      if (url.includes('api.bybit.com/v5/market/orderbook')) {
        return jsonResponse({
          retCode: 0,
          result: { ts: now - 20_000, b: [['100249', '1']], a: [['100251', '1']] }, // 100k USDT (10x thinner) & STALE
        });
      }
      if (url.includes('api.bybit.com/v5/market/kline')) {
        return jsonResponse({ retCode: 0, result: { list: [] } });
      }

      // OKX market data: last=100050, normalized contracts (ctVal=0.01)
      if (url.includes('www.okx.com/api/v5/market/ticker')) {
        return jsonResponse({
          code: '0',
          data: [{ instId: 'BTC-USDT-SWAP', last: '100050', bidPx: '100049', askPx: '100051', vol24h: '50000', volCcy24h: '500', ts: String(now) }],
        });
      }
      if (url.includes('www.okx.com/api/v5/public/funding-rate')) {
        return jsonResponse({ code: '0', data: [{ fundingRate: '0.00015', nextFundingTime: String(now + 3600_000), ts: String(now) }] });
      }
      if (url.includes('www.okx.com/api/v5/public/open-interest')) {
        return jsonResponse({ code: '0', data: [{ oi: '100000', oiCcy: '1000', ts: String(now) }] });
      }
      if (url.includes('www.okx.com/api/v5/public/mark-price')) {
        return jsonResponse({ code: '0', data: [{ markPx: '100050' }] });
      }
      if (url.includes('www.okx.com/api/v5/market/books')) {
        return jsonResponse({ code: '0', data: [{ ts: String(now - 500), bids: [['100049', '500', '0', '5']], asks: [['100051', '500', '0', '5']] }] });
      }
      if (url.includes('www.okx.com/api/v5/market/candles')) {
        return jsonResponse({ code: '0', data: [] });
      }

      throw new Error(`Unexpected URL in Multi-Exchange test: ${url}`);
    });

    const report = await runMultiExchangeComparison('BTC', 10);
    assert.equal(report.canonicalAssetId, 'BTC');
    assert.equal(report.rows.length, 4);
    assert.equal(report.minPrice, 100000);
    assert.equal(report.maxPrice, 100250);
    assert.ok(report.priceDispersionBps !== null && Math.abs(report.priceDispersionBps - 25) < 0.01);

    const bitgetRow = report.rows.find((r) => r.exchange === 'bitget');
    assert.equal(bitgetRow?.contractVerified, false);
    assert.ok(bitgetRow?.error);

    const bybitRow = report.rows.find((r) => r.exchange === 'bybit');
    assert.equal(bybitRow?.stale, true);

    assert.ok(report.highlights.some((h) => h.includes('dispersion')));
    assert.ok(report.highlights.some((h) => h.includes('BITGET')));
    assert.ok(report.highlights.some((h) => h.includes('BYBIT')));
    assert.ok(report.highlights.some((h) => h.includes('depth divergence')));
  } finally {
    setFetchImplementation(null);
    clearContractsCacheForTests();
    resetProviderHealthForTests();
  }
});

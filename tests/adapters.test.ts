import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCanonicalInstrumentMapping } from '../server/engines/normalization.ts';
import {
  fetchBinanceCandles,
  fetchBinanceContracts,
  fetchBinanceFunding,
  fetchBinanceOpenInterest,
  fetchBinanceOrderBook,
  fetchBinanceTicker,
} from '../server/providers/binance.ts';
import {
  fetchBitgetCandles,
  fetchBitgetContracts,
  fetchBitgetOrderBook,
  fetchBitgetTickerAndFunding,
} from '../server/providers/bitget.ts';
import {
  fetchBybitCandles,
  fetchBybitContracts,
  fetchBybitOrderBook,
  fetchBybitTickerBundle,
} from '../server/providers/bybit.ts';
import { clearDiscoveryCacheForTests, fetchCoinGeckoDiscovery } from '../server/providers/coingecko.ts';
import {
  getProviderHealth,
  resetProviderHealthForTests,
  safeFetchJson,
  setFetchImplementation,
} from '../server/providers/http.ts';
import { clearContractsCacheForTests, fetchMarketDataBundle } from '../server/providers/index.ts';
import {
  fetchOkxCandles,
  fetchOkxContracts,
  fetchOkxOrderBook,
  fetchOkxTickerFundingOi,
} from '../server/providers/okx.ts';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function textResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

test.afterEach(() => {
  setFetchImplementation(null);
  resetProviderHealthForTests();
  clearContractsCacheForTests();
  clearDiscoveryCacheForTests();
});

test('HTTP Transport: enforces SSRF allowlist, handles HTTP 429 retries, timeouts, malformed JSON, and provider errors', async () => {
  await assert.rejects(
    () =>
      safeFetchJson({
        provider: 'binance',
        url: 'https://evil.example.com/api',
      }),
    /Disallowed outbound host/
  );

  // Rate limit retry (429 -> 200)
  let attempts = 0;
  setFetchImplementation(async () => {
    attempts += 1;
    if (attempts === 1) {
      return jsonResponse({ code: -1003, msg: 'Too many requests' }, 429, {
        'retry-after': '0',
        'x-mbx-used-weight-1m': '1200',
      });
    }
    return jsonResponse({ ok: true }, 200, { 'x-mbx-used-weight-1m': '12' });
  });

  const rlRes = await safeFetchJson<{ ok: boolean }>({
    provider: 'binance',
    url: 'https://fapi.binance.com/fapi/v1/ping',
    retries: 1,
    retryBaseDelayMs: 0,
  });
  assert.equal(rlRes.ok, true);
  assert.equal(attempts, 2);
  const healthAfterRl = getProviderHealth('binance');
  assert.equal(healthAfterRl.rateLimitErrors, 1);
  assert.equal(healthAfterRl.status, 'OPERATIONAL');
  assert.equal(healthAfterRl.rateLimitRemaining, '12');

  // Malformed JSON response on HTTP 200
  setFetchImplementation(async () => textResponse('<html>502 Bad Gateway</html>', 200));
  const malformedRes = await safeFetchJson({
    provider: 'bybit',
    url: 'https://api.bybit.com/v5/market/time',
    retries: 0,
  });
  assert.equal(malformedRes.ok, false);
  assert.match(malformedRes.error ?? '', /Malformed JSON response from bybit/);
  assert.equal(getProviderHealth('bybit').status, 'DEGRADED');

  // Geo-blocked / Unavailable HTTP 451 with JSON body detail
  setFetchImplementation(async () => jsonResponse({ code: 0, msg: 'Service unavailable from restricted location' }, 451));
  const blockedRes = await safeFetchJson({
    provider: 'binance',
    url: 'https://fapi.binance.com/fapi/v1/exchangeInfo',
    retries: 0,
  });
  assert.equal(blockedRes.ok, false);
  assert.match(blockedRes.error ?? '', /HTTP 451.*restricted location/);
  assert.equal(getProviderHealth('binance').status, 'UNAVAILABLE');

  // Timeout via AbortController
  setFetchImplementation(async (_url, init) => {
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
  });
  const timeoutRes = await safeFetchJson({
    provider: 'okx',
    url: 'https://www.okx.com/api/v5/public/time',
    timeoutMs: 25,
    retries: 0,
  });
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.error ?? '', /Request timeout/);
  assert.equal(getProviderHealth('okx').status, 'UNAVAILABLE');
});

test('Binance USD-M Adapter: contracts, ticker, candles, order book (verified & fail-closed), funding, OI', async () => {
  const now = Date.now();
  const closedOpen = now - 7_200_000;
  const closedClose = now - 3_600_000;
  const formingOpen = now - 60_000;
  const formingClose = now + 3_540_000;

  setFetchImplementation(async (input) => {
    const url = String(input);
    if (url.includes('/fapi/v1/exchangeInfo')) {
      return jsonResponse({
        symbols: [
          {
            symbol: 'BTCUSDT',
            pair: 'BTCUSDT',
            contractType: 'PERPETUAL',
            status: 'TRADING',
            baseAsset: 'BTC',
            quoteAsset: 'USDT',
            marginAsset: 'USDT',
            filters: [
              { filterType: 'PRICE_FILTER', tickSize: '0.10' },
              { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '1000' },
              { filterType: 'MIN_NOTIONAL', notional: '5' },
            ],
          },
          {
            symbol: 'BROKENUSDT',
            pair: 'BROKENUSDT',
            contractType: 'PERPETUAL',
            status: 'TRADING',
            baseAsset: 'BROKEN',
            quoteAsset: 'USDT',
            marginAsset: 'USDT',
            filters: [], // Missing tickSize & stepSize -> must NOT invent specs
          },
          {
            symbol: 'BTCUSDT_260626',
            pair: 'BTCUSDT',
            contractType: 'CURRENT_QUARTER',
            status: 'TRADING',
            baseAsset: 'BTC',
            quoteAsset: 'USDT',
            marginAsset: 'USDT',
            filters: [],
          },
        ],
      });
    }
    if (url.includes('/fapi/v1/ticker/24hr')) {
      return jsonResponse({ lastPrice: '90000.5', volume: '12000', quoteVolume: '1080000000', closeTime: now });
    }
    if (url.includes('/fapi/v1/ticker/bookTicker')) {
      return jsonResponse({ bidPrice: '90000.0', askPrice: '90001.0', time: now });
    }
    if (url.includes('/fapi/v1/premiumIndex')) {
      return jsonResponse({
        markPrice: '90000.4',
        indexPrice: '89999.8',
        lastFundingRate: '0.0001',
        nextFundingTime: now + 3_600_000,
        time: now,
      });
    }
    if (url.includes('/fapi/v1/klines')) {
      return jsonResponse([
        [closedOpen, '89500', '90200', '89400', '90000', '150', closedClose, '13500000'],
        [formingOpen, '90000', '90100', '89900', '90050', '12', formingClose, '1080000'],
      ]);
    }
    if (url.includes('/fapi/v1/depth')) {
      return jsonResponse({
        T: now,
        bids: [['90000.0', '2.5']],
        asks: [['90001.0', '1.5']],
      });
    }
    if (url.includes('/fapi/v1/openInterest')) {
      return jsonResponse({ openInterest: '45123.45', time: now });
    }
    return jsonResponse({ code: -1121, msg: 'Unknown endpoint' }, 400);
  });

  const { contracts, error: cErr } = await fetchBinanceContracts();
  assert.equal(cErr, null);
  assert.equal(contracts.length, 2); // Excludes CURRENT_QUARTER
  const btc = contracts.find((c) => c.exchangeSymbol === 'BTCUSDT')!;
  const broken = contracts.find((c) => c.exchangeSymbol === 'BROKENUSDT')!;
  assert.equal(btc.verified, true);
  assert.equal(btc.tickSize, 0.1);
  assert.equal(btc.quantityStep, 0.001);
  assert.equal(broken.verified, false);
  assert.equal(broken.tickSize, null); // Never invented
  assert.equal(broken.quantityStep, null);

  const tickerRes = await fetchBinanceTicker('BTCUSDT');
  assert.equal(tickerRes.error, null);
  assert.equal(tickerRes.ticker?.lastPrice, 90000.5);
  assert.equal(tickerRes.ticker?.markPrice, 90000.4);
  assert.ok((tickerRes.ticker?.spreadBps ?? 0) > 0);

  const candlesRes = await fetchBinanceCandles('BTCUSDT', '1h', 100);
  assert.equal(candlesRes.error, null);
  assert.equal(candlesRes.candles.length, 2);
  assert.equal(candlesRes.candles[0].isClosed, true);
  assert.equal(candlesRes.candles[1].isClosed, false);

  const obVerified = await fetchBinanceOrderBook('BTCUSDT', btc);
  assert.equal(obVerified.error, null);
  assert.equal(obVerified.orderBook?.quantityNormalized, true);
  assert.equal(obVerified.orderBook?.asks[0].baseQuantity, 1.5);
  assert.equal(obVerified.orderBook?.asks[0].quoteNotional, 90001 * 1.5);

  // Fail-closed when contract spec is missing
  const obMissing = await fetchBinanceOrderBook('BTCUSDT', null);
  assert.equal(obMissing.orderBook?.quantityNormalized, false);
  assert.equal(obMissing.orderBook?.asks[0].baseQuantity, null);

  const fundRes = await fetchBinanceFunding('BTCUSDT');
  assert.equal(fundRes.error, null);
  assert.equal(fundRes.funding?.fundingRate, 0.0001);

  const oiRes = await fetchBinanceOpenInterest('BTCUSDT');
  assert.equal(oiRes.error, null);
  assert.equal(oiRes.openInterest?.openInterestBase, 45123.45);
});

test('Bybit V5 Linear Adapter: multi-page contracts, ticker/funding/OI bundle, kline ordering, order book, error codes', async () => {
  const now = Date.now();
  setFetchImplementation(async (input) => {
    const url = String(input);
    if (url.includes('/v5/market/instruments-info') && !url.includes('cursor=')) {
      return jsonResponse({
        retCode: 0,
        retMsg: 'OK',
        result: {
          nextPageCursor: 'page2',
          list: [
            {
              symbol: 'BTCUSDT',
              contractType: 'LinearPerpetual',
              status: 'Trading',
              baseCoin: 'BTC',
              quoteCoin: 'USDT',
              settleCoin: 'USDT',
              priceFilter: { tickSize: '0.10' },
              lotSizeFilter: { qtyStep: '0.001', minOrderQty: '0.001', maxOrderQty: '500', minNotionalValue: '5' },
            },
          ],
        },
      });
    }
    if (url.includes('/v5/market/instruments-info') && url.includes('cursor=page2')) {
      return jsonResponse({
        retCode: 0,
        retMsg: 'OK',
        result: {
          nextPageCursor: '',
          list: [
            {
              symbol: 'ETHUSDT',
              contractType: 'LinearPerpetual',
              status: 'Trading',
              baseCoin: 'ETH',
              quoteCoin: 'USDT',
              settleCoin: 'USDT',
              priceFilter: { tickSize: '0.01' },
              lotSizeFilter: { qtyStep: '0.01', minOrderQty: '0.01' },
            },
          ],
        },
      });
    }
    if (url.includes('/v5/market/tickers')) {
      return jsonResponse({
        retCode: 0,
        retMsg: 'OK',
        time: now,
        result: {
          list: [
            {
              symbol: 'BTCUSDT',
              lastPrice: '90010',
              bid1Price: '90009',
              ask1Price: '90011',
              volume24h: '9000',
              turnover24h: '810000000',
              markPrice: '90010.2',
              indexPrice: '90009.5',
              fundingRate: '0.00012',
              nextFundingTime: String(now + 7200_000),
              fundingIntervalHour: '8',
              openInterest: '32000',
              openInterestValue: '2880320000',
            },
          ],
        },
      });
    }
    if (url.includes('/v5/market/kline')) {
      // Bybit returns newest first; adapter must sort chronologically ascending
      return jsonResponse({
        retCode: 0,
        retMsg: 'OK',
        result: {
          list: [
            [String(now - 3_600_000), '90000', '90200', '89900', '90100', '50', '4500000'],
            [String(now - 7_200_000), '89500', '90050', '89400', '90000', '70', '6300000'],
          ],
        },
      });
    }
    if (url.includes('/v5/market/orderbook')) {
      return jsonResponse({
        retCode: 0,
        retMsg: 'OK',
        result: {
          ts: now,
          b: [['90009', '3']],
          a: [['90011', '2']],
        },
      });
    }
    return jsonResponse({ retCode: 10001, retMsg: 'Params Error' }, 200);
  });

  const { contracts, error } = await fetchBybitContracts();
  assert.equal(error, null);
  assert.equal(contracts.length, 2); // Verified cursor pagination picked up both pages
  const btc = contracts.find((c) => c.exchangeSymbol === 'BTCUSDT')!;
  assert.equal(btc.verified, true);

  const bundle = await fetchBybitTickerBundle('BTCUSDT');
  assert.equal(bundle.error, null);
  assert.equal(bundle.ticker?.lastPrice, 90010);
  assert.equal(bundle.funding?.fundingRate, 0.00012);
  assert.equal(bundle.funding?.fundingIntervalHours, 8);
  assert.equal(bundle.openInterest?.openInterestBase, 32000);

  const candles = await fetchBybitCandles('BTCUSDT', '1h', 100);
  assert.equal(candles.error, null);
  assert.equal(candles.candles.length, 2);
  assert.ok(candles.candles[0].openTime < candles.candles[1].openTime);

  const obOk = await fetchBybitOrderBook('BTCUSDT', btc);
  assert.equal(obOk.orderBook?.quantityNormalized, true);
  assert.equal(obOk.orderBook?.bids[0].quoteNotional, 90009 * 3);

  const obFailClosed = await fetchBybitOrderBook('BTCUSDT', null);
  assert.equal(obFailClosed.orderBook?.quantityNormalized, false);
  assert.equal(obFailClosed.orderBook?.bids[0].baseQuantity, null);

  // Provider error propagation on non-zero retCode
  setFetchImplementation(async () => jsonResponse({ retCode: 10001, retMsg: 'symbol invalid' }));
  const badTicker = await fetchBybitTickerBundle('INVALID');
  assert.equal(badTicker.ticker, null);
  assert.match(badTicker.error ?? '', /retCode 10001: symbol invalid/);
});

test('Bitget V2 USDT-FUTURES Adapter: tickSize calculation, partial errors, candles, merge-depth fail-closed', async () => {
  const now = Date.now();
  setFetchImplementation(async (input) => {
    const url = String(input);
    if (url.includes('/api/v2/mix/market/contracts')) {
      return jsonResponse({
        code: '00000',
        msg: 'success',
        data: [
          {
            symbol: 'BTCUSDT',
            baseCoin: 'BTC',
            quoteCoin: 'USDT',
            symbolType: 'perpetual',
            symbolStatus: 'normal',
            sizeMultiplier: '0.001',
            minTradeNum: '0.001',
            minTradeUSDT: '5',
            pricePlace: '1',
            priceEndStep: '1',
            supportMarginCoins: ['USDT'],
          },
        ],
      });
    }
    if (url.includes('/api/v2/mix/market/ticker')) {
      return jsonResponse({
        code: '00000',
        msg: 'success',
        data: [
          {
            lastPr: '90005',
            bidPr: '90004',
            askPr: '90006',
            baseVolume: '5500',
            quoteVolume: '495000000',
            markPrice: '90005.1',
            indexPrice: '90004.9',
            fundingRate: '0.0001',
            holdingAmount: '21000',
            ts: String(now),
          },
        ],
      });
    }
    if (url.includes('/api/v2/mix/market/current-fund-rate')) {
      return jsonResponse({ code: '40001', msg: 'funding endpoint degraded' }, 200);
    }
    if (url.includes('/api/v2/mix/market/open-interest')) {
      return jsonResponse({
        code: '00000',
        msg: 'success',
        data: { openInterestList: [{ size: '21500' }], timestamp: String(now) },
      });
    }
    if (url.includes('/api/v2/mix/market/candles')) {
      return jsonResponse({
        code: '00000',
        msg: 'success',
        data: [[String(now - 7_200_000), '89900', '90100', '89800', '90005', '120', '10800000']],
      });
    }
    if (url.includes('/api/v2/mix/market/merge-depth')) {
      return jsonResponse({
        code: '00000',
        msg: 'success',
        data: { bids: [['90004', '4']], asks: [['90006', '2']], ts: String(now) },
      });
    }
    return jsonResponse({ code: '40000', msg: 'bad request' }, 400);
  });

  const { contracts, error } = await fetchBitgetContracts();
  assert.equal(error, null);
  assert.equal(contracts.length, 1);
  assert.equal(contracts[0].tickSize, 0.1);
  assert.equal(contracts[0].verified, true);

  const bundle = await fetchBitgetTickerAndFunding('BTCUSDT');
  assert.equal(bundle.error, null);
  assert.equal(bundle.ticker?.lastPrice, 90005);
  assert.equal(bundle.openInterest?.openInterestBase, 21500);
  // Partial funding endpoint error must be surfaced instead of silently swallowed
  assert.ok((bundle.partialErrors ?? []).some((e) => e.includes('40001')));

  const candles = await fetchBitgetCandles('BTCUSDT', '1h', 100);
  assert.equal(candles.error, null);
  assert.equal(candles.candles.length, 1);
  assert.equal(candles.candles[0].isClosed, true);

  const obOk = await fetchBitgetOrderBook('BTCUSDT', contracts[0]);
  assert.equal(obOk.orderBook?.quantityNormalized, true);
  assert.equal(obOk.orderBook?.asks[0].quoteNotional, 90006 * 2);

  const obNoSpec = await fetchBitgetOrderBook('BTCUSDT', null);
  assert.equal(obNoSpec.orderBook?.quantityNormalized, false);
  assert.equal(obNoSpec.orderBook?.asks[0].baseQuantity, null);
});

test('OKX V5 SWAP Adapter: strict ctVal*ctMult normalization, mark price, confirm candle flag, fail-closed order book', async () => {
  const now = Date.now();
  setFetchImplementation(async (input) => {
    const url = String(input);
    if (url.includes('/api/v5/public/instruments')) {
      return jsonResponse({
        code: '0',
        msg: '',
        data: [
          {
            instId: 'BTC-USDT-SWAP',
            instType: 'SWAP',
            uly: 'BTC-USDT',
            settleCcy: 'USDT',
            ctType: 'linear',
            ctVal: '0.01',
            ctMult: '1',
            ctValCcy: 'BTC',
            state: 'live',
            tickSz: '0.1',
            lotSz: '1',
            minSz: '1',
          },
          {
            instId: 'MYSTERY-USDT-SWAP',
            instType: 'SWAP',
            uly: 'MYSTERY-USDT',
            settleCcy: 'USDT',
            ctType: 'linear',
            ctVal: '10',
            ctMult: '1',
            ctValCcy: 'USDT', // Mismatch vs base MYSTERY -> must fail closed!
            state: 'live',
            tickSz: '0.01',
            lotSz: '1',
            minSz: '1',
          },
        ],
      });
    }
    if (url.includes('/api/v5/market/ticker')) {
      return jsonResponse({
        code: '0',
        msg: '',
        data: [{ last: '90008', bidPx: '90007', askPx: '90009', vol24h: '500000', volCcy24h: '5000', ts: String(now) }],
      });
    }
    if (url.includes('/api/v5/public/mark-price')) {
      return jsonResponse({ code: '0', msg: '', data: [{ markPx: '90008.3', ts: String(now) }] });
    }
    if (url.includes('/api/v5/public/funding-rate')) {
      return jsonResponse({
        code: '0',
        msg: '',
        data: [
          {
            fundingRate: '0.00015',
            fundingTime: String(now + 3_600_000),
            nextFundingTime: String(now + 3_600_000 + 8 * 3_600_000),
            ts: String(now),
          },
        ],
      });
    }
    if (url.includes('/api/v5/public/open-interest')) {
      return jsonResponse({
        code: '0',
        msg: '',
        data: [{ oi: '2500000', oiCcy: '25000', oiUsd: '2250200000', ts: String(now) }],
      });
    }
    if (url.includes('/api/v5/market/candles')) {
      return jsonResponse({
        code: '0',
        msg: '',
        data: [
          [String(now - 60_000), '90000', '90020', '89990', '90008', '100', '1.0', '90008', '0'],
          [String(now - 3_600_000), '89800', '90050', '89750', '90000', '5000', '50.0', '4500000', '1'],
        ],
      });
    }
    if (url.includes('/api/v5/market/books')) {
      return jsonResponse({
        code: '0',
        msg: '',
        data: [{ bids: [['90007', '200', '0', '3']], asks: [['90009', '150', '0', '2']], ts: String(now) }],
      });
    }
    return jsonResponse({ code: '51001', msg: 'Instrument ID does not exist' }, 400);
  });

  const { contracts, error } = await fetchOkxContracts();
  assert.equal(error, null);
  assert.equal(contracts.length, 2);
  const btc = contracts.find((c) => c.exchangeSymbol === 'BTC-USDT-SWAP')!;
  const mystery = contracts.find((c) => c.exchangeSymbol === 'MYSTERY-USDT-SWAP')!;
  assert.equal(btc.verified, true);
  assert.equal(btc.contractMultiplier, 0.01);
  assert.equal(btc.quantityUnit, 'CONTRACT');
  assert.equal(mystery.verified, false);
  assert.equal(mystery.contractMultiplier, null);
  assert.equal(mystery.quantityNormalized, false);

  const bundle = await fetchOkxTickerFundingOi('BTC-USDT-SWAP');
  assert.equal(bundle.error, null);
  assert.equal(bundle.ticker?.markPrice, 90008.3);
  assert.equal(bundle.funding?.fundingRate, 0.00015);
  assert.equal(bundle.funding?.fundingIntervalHours, 8);
  assert.equal(bundle.openInterest?.openInterestBase, 25000);
  assert.equal(bundle.openInterest?.openInterestContracts, 2500000);

  const candles = await fetchOkxCandles('BTC-USDT-SWAP', '1h', 100);
  assert.equal(candles.error, null);
  assert.equal(candles.candles.length, 2);
  assert.equal(candles.candles[0].isClosed, true);
  assert.equal(candles.candles[1].isClosed, false);

  const obNormalized = await fetchOkxOrderBook('BTC-USDT-SWAP', btc);
  assert.equal(obNormalized.orderBook?.quantityNormalized, true);
  // 150 contracts * 0.01 BTC/contract = 1.5 BTC
  assert.equal(obNormalized.orderBook?.asks[0].baseQuantity, 1.5);
  assert.equal(obNormalized.orderBook?.asks[0].quoteNotional, 90009 * 1.5);

  // Fail closed when contract multiplier is unverified or missing
  const obBlocked = await fetchOkxOrderBook('MYSTERY-USDT-SWAP', mystery);
  assert.equal(obBlocked.orderBook?.quantityNormalized, false);
  assert.equal(obBlocked.orderBook?.asks[0].baseQuantity, null);
});

test('Discovery, Canonical Mapping & Bundle Orchestrator: surfaces exact provider failures when symbol is unknown', async () => {
  setFetchImplementation(async (input) => {
    const url = String(input);
    if (url.includes('api.coingecko.com')) {
      return jsonResponse([
        {
          id: 'bitcoin',
          symbol: 'btc',
          name: 'Bitcoin',
          current_price: 90000,
          market_cap: 1_780_000_000_000,
          market_cap_rank: 1,
          total_volume: 42_000_000_000,
          price_change_percentage_24h: 1.5,
        },
        {
          id: 'tether',
          symbol: 'usdt',
          name: 'Tether',
          current_price: 1,
          market_cap: 140_000_000_000,
          market_cap_rank: 3,
          total_volume: 60_000_000_000,
          price_change_percentage_24h: 0.01,
        },
      ]);
    }
    if (url.includes('/fapi/v1/exchangeInfo')) {
      return jsonResponse({ symbols: [] });
    }
    return jsonResponse({ code: -1121, msg: 'Invalid symbol.' }, 400);
  });

  const discovery = await fetchCoinGeckoDiscovery({ pages: 1, forceRefresh: true });
  assert.equal(discovery.error, null);
  assert.equal(discovery.assets.length, 2);
  assert.equal(discovery.assets[0].excluded, false);
  assert.equal(discovery.assets[1].excluded, true);

  const bundle = await fetchMarketDataBundle('binance', 'NO_SUCH_COIN', '1h', 50);
  assert.equal(bundle.contract, null);
  assert.equal(bundle.ticker, null);
  assert.ok(bundle.providerErrors.some((e) => e.includes('Contract specification not found')));
  assert.ok(bundle.providerErrors.some((e) => e.includes('Invalid symbol.')));

  // Verify mapping rejects ambiguous scaled vs unscaled contracts
  const mapped = buildCanonicalInstrumentMapping(
    [
      {
        exchange: 'binance',
        exchangeSymbol: '1000PEPEUSDT',
        canonicalAssetId: '1000PEPE',
        baseCurrency: '1000PEPE',
        quoteCurrency: 'USDT',
        settlementCurrency: 'USDT',
        contractType: 'PERPETUAL',
        active: true,
        contractMultiplier: 1,
        contractValueCurrency: '1000PEPE',
        quantityUnit: 'BASE',
        quantityNormalized: true,
        tickSize: 0.0001,
        quantityStep: 1,
        minOrderQty: 1,
        maxOrderQty: null,
        minNotional: 5,
        verified: true,
        verificationIssues: [],
        source: 'test',
        fetchedAt: new Date().toISOString(),
      },
    ],
    1
  );
  assert.equal(mapped[0].outcome, 'AMBIGUOUS');
  assert.equal(mapped[0].eligible, false);
});

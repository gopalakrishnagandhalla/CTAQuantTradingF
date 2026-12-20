import {
  SUPPORTED_EXCHANGES,
  type ExchangeId,
  type MarketDataBundle,
  type NormalizedContract,
  type OhlcvCandle,
  type Timeframe,
} from '../../src/types/market.ts';
import {
  fetchBinanceCandles,
  fetchBinanceContracts,
  fetchBinanceFunding,
  fetchBinanceOpenInterest,
  fetchBinanceOrderBook,
  fetchBinanceTicker,
} from './binance.ts';
import {
  fetchBitgetCandles,
  fetchBitgetContracts,
  fetchBitgetOrderBook,
  fetchBitgetTickerAndFunding,
} from './bitget.ts';
import {
  fetchBybitCandles,
  fetchBybitContracts,
  fetchBybitOrderBook,
  fetchBybitTickerBundle,
} from './bybit.ts';
import {
  fetchOkxCandles,
  fetchOkxContracts,
  fetchOkxOrderBook,
  fetchOkxTickerFundingOi,
} from './okx.ts';

interface ContractsCacheEntry {
  contracts: NormalizedContract[];
  fetchedAt: number;
  error: string | null;
}

const contractsCache = new Map<ExchangeId, ContractsCacheEntry>();
const CONTRACTS_TTL_MS = 5 * 60 * 1000;

export function clearContractsCacheForTests(): void {
  contractsCache.clear();
}

export async function getExchangeContracts(
  exchange: ExchangeId,
  forceRefresh = false
): Promise<{ contracts: NormalizedContract[]; error: string | null; cached: boolean }> {
  const cached = contractsCache.get(exchange);
  if (!forceRefresh && cached && cached.contracts.length > 0 && Date.now() - cached.fetchedAt < CONTRACTS_TTL_MS) {
    return { contracts: cached.contracts, error: cached.error, cached: true };
  }

  let result: { contracts: NormalizedContract[]; error: string | null };
  switch (exchange) {
    case 'binance':
      result = await fetchBinanceContracts();
      break;
    case 'bybit':
      result = await fetchBybitContracts();
      break;
    case 'bitget':
      result = await fetchBitgetContracts();
      break;
    case 'okx':
      result = await fetchOkxContracts();
      break;
  }

  contractsCache.set(exchange, {
    contracts: result.contracts,
    fetchedAt: Date.now(),
    error: result.error,
  });

  return { ...result, cached: false };
}

export async function getAllExchangeContracts(
  forceRefresh = false,
  exchanges: ExchangeId[] = SUPPORTED_EXCHANGES
): Promise<{
  byExchange: Record<ExchangeId, NormalizedContract[]>;
  allContracts: NormalizedContract[];
  errors: Partial<Record<ExchangeId, string>>;
  fetchedAt: string;
}> {
  const byExchange: Record<ExchangeId, NormalizedContract[]> = {
    binance: [],
    bybit: [],
    bitget: [],
    okx: [],
  };
  const errors: Partial<Record<ExchangeId, string>> = {};
  const allContracts: NormalizedContract[] = [];

  await Promise.all(
    exchanges.map(async (ex) => {
      const res = await getExchangeContracts(ex, forceRefresh);
      byExchange[ex] = res.contracts;
      allContracts.push(...res.contracts);
      if (res.error) errors[ex] = res.error;
    })
  );

  return {
    byExchange,
    allContracts,
    errors,
    fetchedAt: new Date().toISOString(),
  };
}

export async function findVerifiedContract(
  exchange: ExchangeId,
  exchangeSymbol: string
): Promise<{ contract: NormalizedContract | null; contractError: string | null }> {
  const { contracts, error } = await getExchangeContracts(exchange, false);
  const upper = exchangeSymbol.toUpperCase();
  const contract = contracts.find((c) => c.exchangeSymbol.toUpperCase() === upper) ?? null;
  return { contract, contractError: error };
}

export async function fetchCandlesForExchange(
  exchange: ExchangeId,
  exchangeSymbol: string,
  timeframe: Timeframe,
  limit = 220,
  beforeMs?: number
): Promise<{ candles: OhlcvCandle[]; fetchedAt: string; error: string | null }> {
  switch (exchange) {
    case 'binance':
      return fetchBinanceCandles(exchangeSymbol, timeframe, limit, beforeMs);
    case 'bybit':
      return fetchBybitCandles(exchangeSymbol, timeframe, limit, beforeMs);
    case 'bitget':
      return fetchBitgetCandles(exchangeSymbol, timeframe, limit, beforeMs);
    case 'okx':
      return fetchOkxCandles(exchangeSymbol, timeframe, limit, beforeMs);
  }
}

export async function fetchMarketDataBundle(
  exchange: ExchangeId,
  exchangeSymbol: string,
  timeframe: Timeframe,
  candleLimit = 220
): Promise<MarketDataBundle> {
  const requestTimestamp = new Date().toISOString();
  const providerErrors: string[] = [];
  const { contract, contractError } = await findVerifiedContract(exchange, exchangeSymbol);

  if (contractError) {
    providerErrors.push(`Contract catalog error (${exchange.toUpperCase()}): ${contractError}`);
  } else if (!contract) {
    providerErrors.push(
      `Contract specification not found in active ${exchange.toUpperCase()} USDT perpetual universe for ${exchangeSymbol}; order-book normalization fails closed.`
    );
  }

  if (exchange === 'binance') {
    const [tickerRes, candlesRes, bookRes, fundRes, oiRes] = await Promise.all([
      fetchBinanceTicker(exchangeSymbol),
      fetchBinanceCandles(exchangeSymbol, timeframe, candleLimit),
      fetchBinanceOrderBook(exchangeSymbol, contract),
      fetchBinanceFunding(exchangeSymbol),
      fetchBinanceOpenInterest(exchangeSymbol),
    ]);
    if (tickerRes.error) providerErrors.push(tickerRes.error);
    if (tickerRes.partialErrors?.length) providerErrors.push(...tickerRes.partialErrors);
    if (candlesRes.error) providerErrors.push(candlesRes.error);
    if (bookRes.error) providerErrors.push(bookRes.error);
    if (fundRes.error) providerErrors.push(fundRes.error);
    if (oiRes.error) providerErrors.push(oiRes.error);

    const freshnessMs =
      bookRes.orderBook?.ageMs ??
      (tickerRes.ticker?.exchangeTimestamp ? Math.max(0, Date.now() - tickerRes.ticker.exchangeTimestamp) : null);

    return {
      exchange,
      exchangeSymbol,
      canonicalAssetId: contract?.canonicalAssetId ?? null,
      timeframe,
      contract,
      ticker: tickerRes.ticker,
      candles: candlesRes.candles,
      orderBook: bookRes.orderBook,
      funding: fundRes.funding,
      openInterest: oiRes.openInterest,
      requestTimestamp,
      dataFreshnessMs: freshnessMs,
      providerErrors,
      mode: 'ON_DEMAND_REST',
    };
  }

  if (exchange === 'bybit') {
    const [bundleRes, candlesRes, bookRes] = await Promise.all([
      fetchBybitTickerBundle(exchangeSymbol),
      fetchBybitCandles(exchangeSymbol, timeframe, candleLimit),
      fetchBybitOrderBook(exchangeSymbol, contract),
    ]);
    if (bundleRes.error) providerErrors.push(bundleRes.error);
    if (bundleRes.partialErrors?.length) providerErrors.push(...bundleRes.partialErrors);
    if (candlesRes.error) providerErrors.push(candlesRes.error);
    if (bookRes.error) providerErrors.push(bookRes.error);

    const freshnessMs =
      bookRes.orderBook?.ageMs ??
      (bundleRes.ticker?.exchangeTimestamp ? Math.max(0, Date.now() - bundleRes.ticker.exchangeTimestamp) : null);

    return {
      exchange,
      exchangeSymbol,
      canonicalAssetId: contract?.canonicalAssetId ?? null,
      timeframe,
      contract,
      ticker: bundleRes.ticker,
      candles: candlesRes.candles,
      orderBook: bookRes.orderBook,
      funding: bundleRes.funding,
      openInterest: bundleRes.openInterest,
      requestTimestamp,
      dataFreshnessMs: freshnessMs,
      providerErrors,
      mode: 'ON_DEMAND_REST',
    };
  }

  if (exchange === 'bitget') {
    const [bundleRes, candlesRes, bookRes] = await Promise.all([
      fetchBitgetTickerAndFunding(exchangeSymbol),
      fetchBitgetCandles(exchangeSymbol, timeframe, candleLimit),
      fetchBitgetOrderBook(exchangeSymbol, contract),
    ]);
    if (bundleRes.error) providerErrors.push(bundleRes.error);
    if (bundleRes.partialErrors?.length) providerErrors.push(...bundleRes.partialErrors);
    if (candlesRes.error) providerErrors.push(candlesRes.error);
    if (bookRes.error) providerErrors.push(bookRes.error);

    const freshnessMs =
      bookRes.orderBook?.ageMs ??
      (bundleRes.ticker?.exchangeTimestamp ? Math.max(0, Date.now() - bundleRes.ticker.exchangeTimestamp) : null);

    return {
      exchange,
      exchangeSymbol,
      canonicalAssetId: contract?.canonicalAssetId ?? null,
      timeframe,
      contract,
      ticker: bundleRes.ticker,
      candles: candlesRes.candles,
      orderBook: bookRes.orderBook,
      funding: bundleRes.funding,
      openInterest: bundleRes.openInterest,
      requestTimestamp,
      dataFreshnessMs: freshnessMs,
      providerErrors,
      mode: 'ON_DEMAND_REST',
    };
  }

  // OKX
  const [bundleRes, candlesRes, bookRes] = await Promise.all([
    fetchOkxTickerFundingOi(exchangeSymbol),
    fetchOkxCandles(exchangeSymbol, timeframe, candleLimit),
    fetchOkxOrderBook(exchangeSymbol, contract),
  ]);
  if (bundleRes.error) providerErrors.push(bundleRes.error);
  if (bundleRes.partialErrors?.length) providerErrors.push(...bundleRes.partialErrors);
  if (candlesRes.error) providerErrors.push(candlesRes.error);
  if (bookRes.error) providerErrors.push(bookRes.error);

  const freshnessMs =
    bookRes.orderBook?.ageMs ??
    (bundleRes.ticker?.exchangeTimestamp ? Math.max(0, Date.now() - bundleRes.ticker.exchangeTimestamp) : null);

  return {
    exchange,
    exchangeSymbol,
    canonicalAssetId: contract?.canonicalAssetId ?? null,
    timeframe,
    contract,
    ticker: bundleRes.ticker,
    candles: candlesRes.candles,
    orderBook: bookRes.orderBook,
    funding: bundleRes.funding,
    openInterest: bundleRes.openInterest,
    requestTimestamp,
    dataFreshnessMs: freshnessMs,
    providerErrors,
    mode: 'ON_DEMAND_REST',
  };
}

export async function fetchTickerForExchange(
  exchange: ExchangeId,
  exchangeSymbol: string
): Promise<{
  markPrice: number | null;
  lastPrice: number | null;
  bidPrice: number | null;
  askPrice: number | null;
  spreadBps: number | null;
  exchangeTimestamp: number | null;
  fundingRate: number | null;
  source: string | null;
  fetchedAt: string;
  error: string | null;
}> {
  const fetchedAt = new Date().toISOString();
  switch (exchange) {
    case 'binance': {
      const [tRes, fRes] = await Promise.all([
        fetchBinanceTicker(exchangeSymbol),
        fetchBinanceFunding(exchangeSymbol),
      ]);
      return {
        markPrice: tRes.ticker?.markPrice ?? tRes.ticker?.lastPrice ?? null,
        lastPrice: tRes.ticker?.lastPrice ?? null,
        bidPrice: tRes.ticker?.bidPrice ?? null,
        askPrice: tRes.ticker?.askPrice ?? null,
        spreadBps: tRes.ticker?.spreadBps ?? null,
        exchangeTimestamp: tRes.ticker?.exchangeTimestamp ?? null,
        fundingRate: fRes.funding?.fundingRate ?? null,
        source: tRes.ticker?.source ?? null,
        fetchedAt: tRes.ticker?.fetchedAt ?? fetchedAt,
        error: tRes.error,
      };
    }
    case 'bybit': {
      const res = await fetchBybitTickerBundle(exchangeSymbol);
      return {
        markPrice: res.ticker?.markPrice ?? res.ticker?.lastPrice ?? null,
        lastPrice: res.ticker?.lastPrice ?? null,
        bidPrice: res.ticker?.bidPrice ?? null,
        askPrice: res.ticker?.askPrice ?? null,
        spreadBps: res.ticker?.spreadBps ?? null,
        exchangeTimestamp: res.ticker?.exchangeTimestamp ?? null,
        fundingRate: res.funding?.fundingRate ?? null,
        source: res.ticker?.source ?? null,
        fetchedAt: res.ticker?.fetchedAt ?? fetchedAt,
        error: res.error,
      };
    }
    case 'bitget': {
      const res = await fetchBitgetTickerAndFunding(exchangeSymbol);
      return {
        markPrice: res.ticker?.markPrice ?? res.ticker?.lastPrice ?? null,
        lastPrice: res.ticker?.lastPrice ?? null,
        bidPrice: res.ticker?.bidPrice ?? null,
        askPrice: res.ticker?.askPrice ?? null,
        spreadBps: res.ticker?.spreadBps ?? null,
        exchangeTimestamp: res.ticker?.exchangeTimestamp ?? null,
        fundingRate: res.funding?.fundingRate ?? null,
        source: res.ticker?.source ?? null,
        fetchedAt: res.ticker?.fetchedAt ?? fetchedAt,
        error: res.error,
      };
    }
    case 'okx': {
      const res = await fetchOkxTickerFundingOi(exchangeSymbol);
      return {
        markPrice: res.ticker?.markPrice ?? res.ticker?.lastPrice ?? null,
        lastPrice: res.ticker?.lastPrice ?? null,
        bidPrice: res.ticker?.bidPrice ?? null,
        askPrice: res.ticker?.askPrice ?? null,
        spreadBps: res.ticker?.spreadBps ?? null,
        exchangeTimestamp: res.ticker?.exchangeTimestamp ?? null,
        fundingRate: res.funding?.fundingRate ?? null,
        source: res.ticker?.source ?? null,
        fetchedAt: res.ticker?.fetchedAt ?? fetchedAt,
        error: res.error,
      };
    }
  }
}

export async function fetchVenueExecutionSnapshot(
  exchange: ExchangeId,
  contract: NormalizedContract
): Promise<{
  orderBook: import('../../src/types/market.ts').OrderBookSnapshot | null;
  funding: import('../../src/types/market.ts').FundingSnapshot | null;
  ticker: import('../../src/types/market.ts').TickerSnapshot | null;
  error: string | null;
}> {
  const symbol = contract.exchangeSymbol;
  switch (exchange) {
    case 'binance': {
      const [bookRes, fundRes, tickerRes] = await Promise.all([
        fetchBinanceOrderBook(symbol, contract),
        fetchBinanceFunding(symbol),
        fetchBinanceTicker(symbol),
      ]);
      const errors = [bookRes.error, fundRes.error, tickerRes.error].filter((e): e is string => Boolean(e));
      return {
        orderBook: bookRes.orderBook,
        funding: fundRes.funding,
        ticker: tickerRes.ticker,
        error: errors.length > 0 ? errors.join(' | ') : null,
      };
    }
    case 'bybit': {
      const [bookRes, bundleRes] = await Promise.all([
        fetchBybitOrderBook(symbol, contract),
        fetchBybitTickerBundle(symbol),
      ]);
      const errors = [bookRes.error, bundleRes.error].filter((e): e is string => Boolean(e));
      return {
        orderBook: bookRes.orderBook,
        funding: bundleRes.funding,
        ticker: bundleRes.ticker,
        error: errors.length > 0 ? errors.join(' | ') : null,
      };
    }
    case 'bitget': {
      const [bookRes, bundleRes] = await Promise.all([
        fetchBitgetOrderBook(symbol, contract),
        fetchBitgetTickerAndFunding(symbol),
      ]);
      const errors = [bookRes.error, bundleRes.error].filter((e): e is string => Boolean(e));
      return {
        orderBook: bookRes.orderBook,
        funding: bundleRes.funding,
        ticker: bundleRes.ticker,
        error: errors.length > 0 ? errors.join(' | ') : null,
      };
    }
    case 'okx': {
      const [bookRes, bundleRes] = await Promise.all([
        fetchOkxOrderBook(symbol, contract),
        fetchOkxTickerFundingOi(symbol),
      ]);
      const errors = [bookRes.error, bundleRes.error].filter((e): e is string => Boolean(e));
      return {
        orderBook: bookRes.orderBook,
        funding: bundleRes.funding,
        ticker: bundleRes.ticker,
        error: errors.length > 0 ? errors.join(' | ') : null,
      };
    }
  }
}



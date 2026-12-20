import {
  TIMEFRAME_MS,
  type FundingSnapshot,
  type NormalizedContract,
  type OhlcvCandle,
  type OpenInterestSnapshot,
  type OrderBookLevel,
  type OrderBookSnapshot,
  type TickerSnapshot,
  type Timeframe,
} from '../../src/types/market.ts';
import { safeFetchJson } from './http.ts';

const BASE_URL = 'https://api.bybit.com';

const BYBIT_INTERVAL_MAP: Record<Timeframe, string> = {
  '3m': '3',
  '5m': '5',
  '15m': '15',
  '1h': '60',
  '4h': '240',
  '1d': 'D',
  '1w': 'W',
};

function toFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

interface BybitInstrumentsResponse {
  retCode: number;
  retMsg: string;
  result?: {
    nextPageCursor?: string;
    list?: Array<{
      symbol: string;
      contractType: string;
      status: string;
      baseCoin: string;
      quoteCoin: string;
      settleCoin: string;
      fundingInterval?: number;
      priceFilter?: { tickSize?: string };
      lotSizeFilter?: {
        qtyStep?: string;
        minOrderQty?: string;
        maxOrderQty?: string;
        minNotionalValue?: string;
      };
    }>;
  };
}

export async function fetchBybitContracts(): Promise<{ contracts: NormalizedContract[]; error: string | null }> {
  const contracts: NormalizedContract[] = [];
  const seenSymbols = new Set<string>();
  let cursor = '';
  const maxPages = 4;

  for (let page = 0; page < maxPages; page += 1) {
    const cursorQuery = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const res = await safeFetchJson<BybitInstrumentsResponse>({
      provider: 'bybit',
      url: `${BASE_URL}/v5/market/instruments-info?category=linear&limit=1000${cursorQuery}`,
    });

    if (!res.ok || !res.data || res.data.retCode !== 0 || !Array.isArray(res.data.result?.list)) {
      const errMsg =
        res.error ??
        (res.data ? `Bybit retCode ${res.data.retCode}: ${res.data.retMsg}` : 'Invalid Bybit instruments response');
      if (contracts.length > 0) {
        return { contracts, error: `Partial Bybit contract list (page ${page + 1} failed): ${errMsg}` };
      }
      return { contracts: [], error: errMsg };
    }

    for (const item of res.data.result.list) {
      if (!item || typeof item.symbol !== 'string') continue;
      if (item.contractType !== 'LinearPerpetual' || item.quoteCoin !== 'USDT' || item.settleCoin !== 'USDT') {
        continue;
      }
      if (seenSymbols.has(item.symbol)) continue;
      seenSymbols.add(item.symbol);

      const active = item.status === 'Trading';
      const baseCoin = typeof item.baseCoin === 'string' ? item.baseCoin.toUpperCase().trim() : '';
      const tickSize = toFiniteNumber(item.priceFilter?.tickSize);
      const quantityStep = toFiniteNumber(item.lotSizeFilter?.qtyStep);
      const minOrderQty = toFiniteNumber(item.lotSizeFilter?.minOrderQty);
      const maxOrderQty = toFiniteNumber(item.lotSizeFilter?.maxOrderQty);
      const minNotional = toFiniteNumber(item.lotSizeFilter?.minNotionalValue);

      const issues: string[] = [];
      if (!active) issues.push(`Contract status is ${item.status}`);
      if (!baseCoin) issues.push('Missing baseCoin');
      if (tickSize === null || tickSize <= 0) issues.push('Missing or invalid tickSize');
      if (quantityStep === null || quantityStep <= 0) issues.push('Missing or invalid qtyStep');

      contracts.push({
        exchange: 'bybit',
        exchangeSymbol: item.symbol,
        canonicalAssetId: baseCoin || null,
        baseCurrency: baseCoin,
        quoteCurrency: item.quoteCoin.toUpperCase(),
        settlementCurrency: item.settleCoin.toUpperCase(),
        contractType: 'PERPETUAL',
        active,
        contractMultiplier: baseCoin ? 1 : null,
        contractValueCurrency: baseCoin || null,
        quantityUnit: 'BASE',
        quantityNormalized: Boolean(baseCoin) && tickSize !== null && tickSize > 0 && quantityStep !== null && quantityStep > 0,
        tickSize,
        quantityStep,
        minOrderQty,
        maxOrderQty,
        minNotional,
        verified: issues.length === 0,
        verificationIssues: issues,
        source: 'Bybit V5 Linear (/v5/market/instruments-info)',
        fetchedAt: res.fetchedAt,
      });
    }

    const nextCursor = typeof res.data.result.nextPageCursor === 'string' ? res.data.result.nextPageCursor.trim() : '';
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }

  return { contracts, error: null };
}

interface BybitTickerResponse {
  retCode: number;
  retMsg: string;
  time?: number;
  result?: {
    list?: Array<{
      symbol: string;
      lastPrice?: string;
      bid1Price?: string;
      ask1Price?: string;
      volume24h?: string;
      turnover24h?: string;
      markPrice?: string;
      indexPrice?: string;
      fundingRate?: string;
      nextFundingTime?: string;
      fundingIntervalHour?: string;
      openInterest?: string;
      openInterestValue?: string;
    }>;
  };
}

export async function fetchBybitTickerBundle(symbol: string): Promise<{
  ticker: TickerSnapshot | null;
  funding: FundingSnapshot | null;
  openInterest: OpenInterestSnapshot | null;
  error: string | null;
  partialErrors?: string[];
}> {
  const encoded = encodeURIComponent(symbol);
  const res = await safeFetchJson<BybitTickerResponse>({
    provider: 'bybit',
    url: `${BASE_URL}/v5/market/tickers?category=linear&symbol=${encoded}`,
  });

  if (!res.ok || !res.data || res.data.retCode !== 0 || !res.data.result?.list?.[0]) {
    return {
      ticker: null,
      funding: null,
      openInterest: null,
      error:
        res.error ??
        (res.data
          ? `Bybit ticker retCode ${res.data.retCode}: ${res.data.retMsg || 'Symbol not found'}`
          : 'Invalid Bybit ticker response'),
    };
  }

  const row = res.data.result.list[0];
  const lastPrice = toFiniteNumber(row.lastPrice);
  const bidPrice = toFiniteNumber(row.bid1Price);
  const askPrice = toFiniteNumber(row.ask1Price);
  const spread = bidPrice !== null && askPrice !== null ? askPrice - bidPrice : null;
  const mid = bidPrice !== null && askPrice !== null && bidPrice + askPrice > 0 ? (bidPrice + askPrice) / 2 : null;
  const spreadBps = spread !== null && mid !== null ? (spread / mid) * 10000 : null;
  const exchTs = typeof res.data.time === 'number' && Number.isFinite(res.data.time) ? res.data.time : null;

  const ticker: TickerSnapshot = {
    exchange: 'bybit',
    exchangeSymbol: symbol,
    lastPrice,
    bidPrice,
    askPrice,
    spread,
    spreadBps,
    volume24hBase: toFiniteNumber(row.volume24h),
    volume24hQuote: toFiniteNumber(row.turnover24h),
    markPrice: toFiniteNumber(row.markPrice),
    indexPrice: toFiniteNumber(row.indexPrice),
    exchangeTimestamp: exchTs,
    fetchedAt: res.fetchedAt,
    source: 'Bybit V5 Linear (/v5/market/tickers)',
  };

  const fundingRate = toFiniteNumber(row.fundingRate);
  const funding: FundingSnapshot = {
    exchange: 'bybit',
    exchangeSymbol: symbol,
    fundingRate,
    nextFundingTime: toFiniteNumber(row.nextFundingTime),
    fundingIntervalHours: toFiniteNumber(row.fundingIntervalHour),
    exchangeTimestamp: exchTs,
    fetchedAt: res.fetchedAt,
    source: 'Bybit V5 Linear (/v5/market/tickers)',
  };

  const oiBase = toFiniteNumber(row.openInterest);
  const openInterest: OpenInterestSnapshot = {
    exchange: 'bybit',
    exchangeSymbol: symbol,
    openInterestBase: oiBase,
    openInterestContracts: null,
    openInterestNotionalUsd: toFiniteNumber(row.openInterestValue),
    unit: 'BASE',
    comparableBase: oiBase !== null,
    exchangeTimestamp: exchTs,
    fetchedAt: res.fetchedAt,
    source: 'Bybit V5 Linear (/v5/market/tickers)',
  };

  return { ticker, funding, openInterest, error: null, partialErrors: [] };
}

export async function fetchBybitCandles(
  symbol: string,
  timeframe: Timeframe,
  limit = 220,
  beforeMs?: number
): Promise<{ candles: OhlcvCandle[]; fetchedAt: string; error: string | null }> {
  const encoded = encodeURIComponent(symbol);
  const interval = BYBIT_INTERVAL_MAP[timeframe];
  const capped = Math.min(Math.max(limit, 10), 1000);
  const endParam =
    beforeMs !== undefined && Number.isFinite(beforeMs) && beforeMs > 0
      ? `&end=${Math.floor(beforeMs) - 1}`
      : '';
  const res = await safeFetchJson<{
    retCode: number;
    retMsg: string;
    result?: { list?: Array<string[]> };
  }>({
    provider: 'bybit',
    url: `${BASE_URL}/v5/market/kline?category=linear&symbol=${encoded}&interval=${interval}&limit=${capped}${endParam}`,
  });

  if (!res.ok || !res.data || res.data.retCode !== 0 || !Array.isArray(res.data.result?.list)) {
    return {
      candles: [],
      fetchedAt: res.fetchedAt,
      error:
        res.error ??
        (res.data ? `Bybit kline retCode ${res.data.retCode}: ${res.data.retMsg}` : 'Invalid Bybit kline response'),
    };
  }

  const now = Date.now();
  const tfMs = TIMEFRAME_MS[timeframe];
  const candles: OhlcvCandle[] = [];
  let malformedRows = 0;

  for (const row of res.data.result.list) {
    if (!Array.isArray(row) || row.length < 6) {
      malformedRows += 1;
      continue;
    }
    const openTime = toFiniteNumber(row[0]);
    const open = toFiniteNumber(row[1]);
    const high = toFiniteNumber(row[2]);
    const low = toFiniteNumber(row[3]);
    const close = toFiniteNumber(row[4]);
    const volume = toFiniteNumber(row[5]);

    if (
      openTime === null ||
      open === null ||
      high === null ||
      low === null ||
      close === null ||
      volume === null
    ) {
      malformedRows += 1;
      continue;
    }

    const closeTime = openTime + tfMs;
    candles.push({
      openTime,
      closeTime,
      open,
      high,
      low,
      close,
      volume,
      quoteVolume: toFiniteNumber(row[6]),
      isClosed: now >= closeTime,
    });
  }

  if (res.data.result.list.length > 0 && candles.length === 0) {
    return {
      candles: [],
      fetchedAt: res.fetchedAt,
      error: `Malformed Bybit kline payload (${malformedRows} invalid rows)`,
    };
  }

  candles.sort((a, b) => a.openTime - b.openTime);
  return { candles, fetchedAt: res.fetchedAt, error: null };
}

export async function fetchBybitOrderBook(
  symbol: string,
  contract: NormalizedContract | null
): Promise<{ orderBook: OrderBookSnapshot | null; error: string | null }> {
  const encoded = encodeURIComponent(symbol);
  const res = await safeFetchJson<{
    retCode: number;
    retMsg: string;
    result?: {
      b?: Array<[string, string]>;
      a?: Array<[string, string]>;
      ts?: number;
    };
  }>({
    provider: 'bybit',
    url: `${BASE_URL}/v5/market/orderbook?category=linear&symbol=${encoded}&limit=50`,
  });

  if (!res.ok || !res.data || res.data.retCode !== 0 || !Array.isArray(res.data.result?.b) || !Array.isArray(res.data.result?.a)) {
    return {
      orderBook: null,
      error:
        res.error ??
        (res.data ? `Bybit orderbook retCode ${res.data.retCode}: ${res.data.retMsg}` : 'Invalid Bybit orderbook response'),
    };
  }

  const normalized = Boolean(contract && contract.verified && contract.quantityNormalized && contract.quantityUnit === 'BASE');
  const multiplier = normalized ? (contract?.contractMultiplier ?? 1) : null;

  const parseLevels = (rows: Array<[string, string]>): OrderBookLevel[] => {
    const out: OrderBookLevel[] = [];
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 2) continue;
      const price = toFiniteNumber(row[0]);
      const rawQuantity = toFiniteNumber(row[1]);
      if (price === null || price <= 0 || rawQuantity === null || rawQuantity < 0) continue;
      const baseQuantity = normalized ? rawQuantity : null;
      const quoteNotional = baseQuantity !== null ? price * baseQuantity : null;
      out.push({ price, rawQuantity, baseQuantity, quoteNotional });
    }
    return out;
  };

  const bids = parseLevels(res.data.result.b);
  const asks = parseLevels(res.data.result.a);
  if ((res.data.result.b.length > 0 && bids.length === 0) || (res.data.result.a.length > 0 && asks.length === 0)) {
    return { orderBook: null, error: 'Malformed Bybit orderbook levels (non-numeric prices/quantities)' };
  }

  const exchTs = typeof res.data.result.ts === 'number' && Number.isFinite(res.data.result.ts) ? res.data.result.ts : null;
  const ageMs = exchTs !== null ? Math.max(0, Date.now() - exchTs) : null;

  return {
    orderBook: {
      exchange: 'bybit',
      exchangeSymbol: symbol,
      bids,
      asks,
      exchangeTimestamp: exchTs,
      fetchedAt: res.fetchedAt,
      ageMs,
      quantityUnit: 'BASE',
      contractMultiplier: multiplier,
      quantityNormalized: normalized,
      source: 'Bybit V5 Linear (/v5/market/orderbook)',
    },
    error: null,
  };
}

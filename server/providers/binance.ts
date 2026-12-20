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

const BASE_URL = 'https://fapi.binance.com';

interface BinanceExchangeInfo {
  symbols: Array<{
    symbol: string;
    pair: string;
    contractType: string;
    status: string;
    baseAsset: string;
    quoteAsset: string;
    marginAsset: string;
    filters?: Array<{
      filterType: string;
      tickSize?: string;
      stepSize?: string;
      minQty?: string;
      maxQty?: string;
      notional?: string;
    }>;
  }>;
}

function toFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export async function fetchBinanceContracts(): Promise<{ contracts: NormalizedContract[]; error: string | null }> {
  const res = await safeFetchJson<BinanceExchangeInfo>({
    provider: 'binance',
    url: `${BASE_URL}/fapi/v1/exchangeInfo`,
  });

  if (!res.ok || !res.data || !Array.isArray(res.data.symbols)) {
    return { contracts: [], error: res.error ?? 'Invalid Binance exchangeInfo payload' };
  }

  const contracts: NormalizedContract[] = [];

  for (const s of res.data.symbols) {
    if (!s || typeof s.symbol !== 'string') continue;
    if (s.contractType !== 'PERPETUAL' || s.quoteAsset !== 'USDT' || s.marginAsset !== 'USDT') {
      continue;
    }

    const filters = Array.isArray(s.filters) ? s.filters : [];
    const priceFilter = filters.find((f) => f?.filterType === 'PRICE_FILTER');
    const lotFilter = filters.find((f) => f?.filterType === 'LOT_SIZE');
    const minNotionalFilter = filters.find((f) => f?.filterType === 'MIN_NOTIONAL');

    const tickSize = toFiniteNumber(priceFilter?.tickSize);
    const quantityStep = toFiniteNumber(lotFilter?.stepSize);
    const minOrderQty = toFiniteNumber(lotFilter?.minQty);
    const maxOrderQty = toFiniteNumber(lotFilter?.maxQty);
    const minNotional = toFiniteNumber(minNotionalFilter?.notional);
    const active = s.status === 'TRADING';
    const baseAsset = typeof s.baseAsset === 'string' ? s.baseAsset.toUpperCase().trim() : '';

    const issues: string[] = [];
    if (!active) issues.push(`Contract status is ${s.status}`);
    if (!baseAsset) issues.push('Missing baseAsset');
    if (tickSize === null || tickSize <= 0) issues.push('Missing or invalid tickSize');
    if (quantityStep === null || quantityStep <= 0) issues.push('Missing or invalid quantityStep');

    contracts.push({
      exchange: 'binance',
      exchangeSymbol: s.symbol,
      canonicalAssetId: baseAsset || null,
      baseCurrency: baseAsset,
      quoteCurrency: s.quoteAsset.toUpperCase(),
      settlementCurrency: s.marginAsset.toUpperCase(),
      contractType: 'PERPETUAL',
      active,
      contractMultiplier: baseAsset ? 1 : null,
      contractValueCurrency: baseAsset || null,
      quantityUnit: 'BASE',
      quantityNormalized: Boolean(baseAsset) && tickSize !== null && tickSize > 0 && quantityStep !== null && quantityStep > 0,
      tickSize,
      quantityStep,
      minOrderQty,
      maxOrderQty,
      minNotional,
      verified: issues.length === 0,
      verificationIssues: issues,
      source: 'Binance USD-M Futures (/fapi/v1/exchangeInfo)',
      fetchedAt: res.fetchedAt,
    });
  }

  return { contracts, error: null };
}

export async function fetchBinanceTicker(symbol: string): Promise<{
  ticker: TickerSnapshot | null;
  error: string | null;
  partialErrors?: string[];
}> {
  const encoded = encodeURIComponent(symbol);
  const [t24, book, prem] = await Promise.all([
    safeFetchJson<{ lastPrice?: string; volume?: string; quoteVolume?: string; closeTime?: number }>({
      provider: 'binance',
      url: `${BASE_URL}/fapi/v1/ticker/24hr?symbol=${encoded}`,
    }),
    safeFetchJson<{ bidPrice?: string; askPrice?: string; time?: number }>({
      provider: 'binance',
      url: `${BASE_URL}/fapi/v1/ticker/bookTicker?symbol=${encoded}`,
    }),
    safeFetchJson<{ markPrice?: string; indexPrice?: string; time?: number }>({
      provider: 'binance',
      url: `${BASE_URL}/fapi/v1/premiumIndex?symbol=${encoded}`,
    }),
  ]);

  if (!t24.ok && !book.ok) {
    return { ticker: null, error: t24.error ?? book.error ?? 'Binance ticker unavailable' };
  }

  const partialErrors: string[] = [];
  if (!t24.ok && t24.error) partialErrors.push(`Binance 24hr ticker: ${t24.error}`);
  if (!book.ok && book.error) partialErrors.push(`Binance bookTicker: ${book.error}`);
  if (!prem.ok && prem.error) partialErrors.push(`Binance premiumIndex: ${prem.error}`);

  const lastPrice = toFiniteNumber(t24.data?.lastPrice);
  const bidPrice = toFiniteNumber(book.data?.bidPrice);
  const askPrice = toFiniteNumber(book.data?.askPrice);
  const spread = bidPrice !== null && askPrice !== null ? askPrice - bidPrice : null;
  const mid = bidPrice !== null && askPrice !== null && bidPrice + askPrice > 0 ? (bidPrice + askPrice) / 2 : null;
  const spreadBps = spread !== null && mid !== null ? (spread / mid) * 10000 : null;

  return {
    ticker: {
      exchange: 'binance',
      exchangeSymbol: symbol,
      lastPrice,
      bidPrice,
      askPrice,
      spread,
      spreadBps,
      volume24hBase: toFiniteNumber(t24.data?.volume),
      volume24hQuote: toFiniteNumber(t24.data?.quoteVolume),
      markPrice: toFiniteNumber(prem.data?.markPrice),
      indexPrice: toFiniteNumber(prem.data?.indexPrice),
      exchangeTimestamp: book.data?.time ?? t24.data?.closeTime ?? null,
      fetchedAt: book.fetchedAt || t24.fetchedAt,
      source: 'Binance USD-M Futures (/fapi/v1/ticker/24hr + bookTicker + premiumIndex)',
    },
    error: null,
    partialErrors,
  };
}

export async function fetchBinanceCandles(
  symbol: string,
  timeframe: Timeframe,
  limit = 220,
  beforeMs?: number
): Promise<{ candles: OhlcvCandle[]; fetchedAt: string; error: string | null }> {
  const encoded = encodeURIComponent(symbol);
  const capped = Math.min(Math.max(limit, 10), 1000);
  const endParam =
    beforeMs !== undefined && Number.isFinite(beforeMs) && beforeMs > 0
      ? `&endTime=${Math.floor(beforeMs) - 1}`
      : '';
  const res = await safeFetchJson<Array<Array<string | number>>>({
    provider: 'binance',
    url: `${BASE_URL}/fapi/v1/klines?symbol=${encoded}&interval=${timeframe}&limit=${capped}${endParam}`,
  });

  if (!res.ok || !Array.isArray(res.data)) {
    return { candles: [], fetchedAt: res.fetchedAt, error: res.error ?? 'Invalid Binance klines payload' };
  }

  const now = Date.now();
  const tfMs = TIMEFRAME_MS[timeframe];
  const candles: OhlcvCandle[] = [];
  let malformedRows = 0;

  for (const row of res.data) {
    if (!Array.isArray(row) || row.length < 7) {
      malformedRows += 1;
      continue;
    }
    const openTime = toFiniteNumber(row[0]);
    const open = toFiniteNumber(row[1]);
    const high = toFiniteNumber(row[2]);
    const low = toFiniteNumber(row[3]);
    const close = toFiniteNumber(row[4]);
    const volume = toFiniteNumber(row[5]);
    const closeTime = toFiniteNumber(row[6]);

    if (
      openTime === null ||
      closeTime === null ||
      open === null ||
      high === null ||
      low === null ||
      close === null ||
      volume === null
    ) {
      malformedRows += 1;
      continue;
    }

    const quoteVolume = toFiniteNumber(row[7]);
    const expectedClose = openTime + tfMs;
    const isClosed = now >= Math.max(closeTime, expectedClose);

    candles.push({
      openTime,
      closeTime,
      open,
      high,
      low,
      close,
      volume,
      quoteVolume,
      isClosed,
    });
  }

  if (res.data.length > 0 && candles.length === 0) {
    return {
      candles: [],
      fetchedAt: res.fetchedAt,
      error: `Malformed Binance klines payload (${malformedRows} invalid rows)`,
    };
  }

  candles.sort((a, b) => a.openTime - b.openTime);
  return { candles, fetchedAt: res.fetchedAt, error: null };
}

export async function fetchBinanceOrderBook(
  symbol: string,
  contract: NormalizedContract | null
): Promise<{ orderBook: OrderBookSnapshot | null; error: string | null }> {
  const encoded = encodeURIComponent(symbol);
  const res = await safeFetchJson<{
    E?: number;
    T?: number;
    bids?: Array<[string, string]>;
    asks?: Array<[string, string]>;
  }>({
    provider: 'binance',
    url: `${BASE_URL}/fapi/v1/depth?symbol=${encoded}&limit=50`,
  });

  if (!res.ok || !res.data || !Array.isArray(res.data.bids) || !Array.isArray(res.data.asks)) {
    return { orderBook: null, error: res.error ?? 'Invalid Binance depth payload' };
  }

  // Strictly require a verified contract specification before marking quantities normalized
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

  const bids = parseLevels(res.data.bids);
  const asks = parseLevels(res.data.asks);
  if ((res.data.bids.length > 0 && bids.length === 0) || (res.data.asks.length > 0 && asks.length === 0)) {
    return { orderBook: null, error: 'Malformed Binance depth levels (non-numeric prices/quantities)' };
  }

  const exchTs = typeof res.data.T === 'number' ? res.data.T : typeof res.data.E === 'number' ? res.data.E : null;
  const ageMs = exchTs !== null ? Math.max(0, Date.now() - exchTs) : null;

  return {
    orderBook: {
      exchange: 'binance',
      exchangeSymbol: symbol,
      bids,
      asks,
      exchangeTimestamp: exchTs,
      fetchedAt: res.fetchedAt,
      ageMs,
      quantityUnit: 'BASE',
      contractMultiplier: multiplier,
      quantityNormalized: normalized,
      source: 'Binance USD-M Futures (/fapi/v1/depth)',
    },
    error: null,
  };
}

export async function fetchBinanceFunding(symbol: string): Promise<{ funding: FundingSnapshot | null; error: string | null }> {
  const encoded = encodeURIComponent(symbol);
  const res = await safeFetchJson<{
    lastFundingRate?: string;
    nextFundingTime?: number;
    time?: number;
  }>({
    provider: 'binance',
    url: `${BASE_URL}/fapi/v1/premiumIndex?symbol=${encoded}`,
  });

  if (!res.ok || !res.data) {
    return { funding: null, error: res.error ?? 'Binance funding unavailable' };
  }

  const fundingRate = toFiniteNumber(res.data.lastFundingRate);
  if (fundingRate === null) {
    return { funding: null, error: 'Malformed Binance premiumIndex payload (missing lastFundingRate)' };
  }

  return {
    funding: {
      exchange: 'binance',
      exchangeSymbol: symbol,
      fundingRate,
      nextFundingTime: typeof res.data.nextFundingTime === 'number' && Number.isFinite(res.data.nextFundingTime)
        ? res.data.nextFundingTime
        : null,
      fundingIntervalHours: null,
      exchangeTimestamp: typeof res.data.time === 'number' && Number.isFinite(res.data.time) ? res.data.time : null,
      fetchedAt: res.fetchedAt,
      source: 'Binance USD-M Futures (/fapi/v1/premiumIndex)',
    },
    error: null,
  };
}

export async function fetchBinanceOpenInterest(symbol: string): Promise<{ openInterest: OpenInterestSnapshot | null; error: string | null }> {
  const encoded = encodeURIComponent(symbol);
  const res = await safeFetchJson<{ openInterest?: string; time?: number }>({
    provider: 'binance',
    url: `${BASE_URL}/fapi/v1/openInterest?symbol=${encoded}`,
  });

  if (!res.ok || !res.data) {
    return { openInterest: null, error: res.error ?? 'Binance open interest unavailable' };
  }

  const oiBase = toFiniteNumber(res.data.openInterest);
  if (oiBase === null) {
    return { openInterest: null, error: 'Malformed Binance openInterest payload (missing numeric openInterest)' };
  }

  return {
    openInterest: {
      exchange: 'binance',
      exchangeSymbol: symbol,
      openInterestBase: oiBase,
      openInterestContracts: null,
      openInterestNotionalUsd: null,
      unit: 'BASE',
      comparableBase: true,
      exchangeTimestamp: typeof res.data.time === 'number' && Number.isFinite(res.data.time) ? res.data.time : null,
      fetchedAt: res.fetchedAt,
      source: 'Binance USD-M Futures (/fapi/v1/openInterest)',
    },
    error: null,
  };
}

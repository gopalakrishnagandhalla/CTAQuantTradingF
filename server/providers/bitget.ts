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

const BASE_URL = 'https://api.bitget.com';

const BITGET_GRANULARITY_MAP: Record<Timeframe, string> = {
  '3m': '3m',
  '5m': '5m',
  '15m': '15m',
  '1h': '1H',
  '4h': '4H',
  '1d': '1D',
  '1w': '1W',
};

function toFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

interface BitgetContractsResponse {
  code: string;
  msg: string;
  data?: Array<{
    symbol: string;
    baseCoin: string;
    quoteCoin: string;
    symbolType: string;
    symbolStatus: string;
    sizeMultiplier?: string;
    minTradeNum?: string;
    minTradeUSDT?: string;
    maxSymbolOrderNum?: string;
    pricePlace?: string;
    priceEndStep?: string;
    supportMarginCoins?: string[];
  }>;
}

export async function fetchBitgetContracts(): Promise<{ contracts: NormalizedContract[]; error: string | null }> {
  const res = await safeFetchJson<BitgetContractsResponse>({
    provider: 'bitget',
    url: `${BASE_URL}/api/v2/mix/market/contracts?productType=USDT-FUTURES`,
  });

  if (!res.ok || !res.data || res.data.code !== '00000' || !Array.isArray(res.data.data)) {
    return {
      contracts: [],
      error: res.error ?? (res.data ? `Bitget error ${res.data.code}: ${res.data.msg}` : 'Invalid Bitget contracts payload'),
    };
  }

  const contracts: NormalizedContract[] = [];
  for (const item of res.data.data) {
    if (!item || typeof item.symbol !== 'string') continue;
    if (item.symbolType !== 'perpetual' || item.quoteCoin !== 'USDT') continue;

    const active = item.symbolStatus === 'normal';
    const baseCoin = typeof item.baseCoin === 'string' ? item.baseCoin.toUpperCase().trim() : '';
    const pricePlace = toFiniteNumber(item.pricePlace);
    const priceEndStep = toFiniteNumber(item.priceEndStep);
    const tickSize =
      pricePlace !== null && priceEndStep !== null && pricePlace >= 0 && priceEndStep > 0
        ? Number((priceEndStep * Math.pow(10, -pricePlace)).toFixed(12))
        : null;
    const quantityStep = toFiniteNumber(item.sizeMultiplier);
    const minOrderQty = toFiniteNumber(item.minTradeNum);
    const minNotional = toFiniteNumber(item.minTradeUSDT);
    const maxOrderQty = toFiniteNumber(item.maxSymbolOrderNum);

    const settlesUsdt =
      !item.supportMarginCoins || item.supportMarginCoins.length === 0 || item.supportMarginCoins.includes('USDT');

    const issues: string[] = [];
    if (!active) issues.push(`Contract status is ${item.symbolStatus}`);
    if (!settlesUsdt) issues.push('USDT not listed in supportMarginCoins');
    if (!baseCoin) issues.push('Missing baseCoin');
    if (tickSize === null || tickSize <= 0) issues.push('Missing or invalid tickSize');
    if (quantityStep === null || quantityStep <= 0) issues.push('Missing or invalid sizeMultiplier');

    contracts.push({
      exchange: 'bitget',
      exchangeSymbol: item.symbol,
      canonicalAssetId: baseCoin || null,
      baseCurrency: baseCoin,
      quoteCurrency: item.quoteCoin.toUpperCase(),
      settlementCurrency: settlesUsdt ? 'USDT' : (item.supportMarginCoins?.[0] ?? 'UNKNOWN'),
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
      source: 'Bitget V2 USDT-FUTURES (/api/v2/mix/market/contracts)',
      fetchedAt: res.fetchedAt,
    });
  }

  return { contracts, error: null };
}

export async function fetchBitgetTickerAndFunding(symbol: string): Promise<{
  ticker: TickerSnapshot | null;
  funding: FundingSnapshot | null;
  openInterest: OpenInterestSnapshot | null;
  error: string | null;
  partialErrors?: string[];
}> {
  const encoded = encodeURIComponent(symbol);
  const [tickerRes, fundRes, oiRes] = await Promise.all([
    safeFetchJson<{
      code: string;
      msg: string;
      data?: Array<{
        lastPr?: string;
        bidPr?: string;
        askPr?: string;
        baseVolume?: string;
        quoteVolume?: string;
        markPrice?: string;
        indexPrice?: string;
        fundingRate?: string;
        holdingAmount?: string;
        ts?: string;
      }>;
    }>({
      provider: 'bitget',
      url: `${BASE_URL}/api/v2/mix/market/ticker?productType=USDT-FUTURES&symbol=${encoded}`,
    }),
    safeFetchJson<{
      code: string;
      msg: string;
      data?: Array<{
        fundingRate?: string;
        nextUpdate?: string;
        fundingRateInterval?: string;
      }>;
    }>({
      provider: 'bitget',
      url: `${BASE_URL}/api/v2/mix/market/current-fund-rate?productType=USDT-FUTURES&symbol=${encoded}`,
    }),
    safeFetchJson<{
      code: string;
      msg: string;
      data?: {
        openInterestList?: Array<{ size?: string }>;
        timestamp?: string;
      };
    }>({
      provider: 'bitget',
      url: `${BASE_URL}/api/v2/mix/market/open-interest?productType=USDT-FUTURES&symbol=${encoded}`,
    }),
  ]);

  if (!tickerRes.ok || !tickerRes.data || tickerRes.data.code !== '00000' || !tickerRes.data.data?.[0]) {
    return {
      ticker: null,
      funding: null,
      openInterest: null,
      error:
        tickerRes.error ??
        (tickerRes.data ? `Bitget ticker error ${tickerRes.data.code}: ${tickerRes.data.msg}` : 'Bitget ticker unavailable'),
    };
  }

  const partialErrors: string[] = [];
  if (!fundRes.ok || fundRes.data?.code !== '00000') {
    partialErrors.push(
      `Bitget funding-rate: ${fundRes.error ?? (fundRes.data ? `${fundRes.data.code} ${fundRes.data.msg}` : 'unavailable')}`
    );
  }
  if (!oiRes.ok || oiRes.data?.code !== '00000') {
    partialErrors.push(
      `Bitget open-interest: ${oiRes.error ?? (oiRes.data ? `${oiRes.data.code} ${oiRes.data.msg}` : 'unavailable')}`
    );
  }

  const row = tickerRes.data.data[0];
  const lastPrice = toFiniteNumber(row.lastPr);
  const bidPrice = toFiniteNumber(row.bidPr);
  const askPrice = toFiniteNumber(row.askPr);
  const spread = bidPrice !== null && askPrice !== null ? askPrice - bidPrice : null;
  const mid = bidPrice !== null && askPrice !== null && bidPrice + askPrice > 0 ? (bidPrice + askPrice) / 2 : null;
  const spreadBps = spread !== null && mid !== null ? (spread / mid) * 10000 : null;
  const exchTs = toFiniteNumber(row.ts);

  const ticker: TickerSnapshot = {
    exchange: 'bitget',
    exchangeSymbol: symbol,
    lastPrice,
    bidPrice,
    askPrice,
    spread,
    spreadBps,
    volume24hBase: toFiniteNumber(row.baseVolume),
    volume24hQuote: toFiniteNumber(row.quoteVolume),
    markPrice: toFiniteNumber(row.markPrice),
    indexPrice: toFiniteNumber(row.indexPrice),
    exchangeTimestamp: exchTs,
    fetchedAt: tickerRes.fetchedAt,
    source: 'Bitget V2 USDT-FUTURES (/api/v2/mix/market/ticker)',
  };

  const fundRow = fundRes.ok && fundRes.data?.code === '00000' ? fundRes.data.data?.[0] : undefined;
  const funding: FundingSnapshot = {
    exchange: 'bitget',
    exchangeSymbol: symbol,
    fundingRate: toFiniteNumber(fundRow?.fundingRate ?? row.fundingRate),
    nextFundingTime: toFiniteNumber(fundRow?.nextUpdate),
    fundingIntervalHours: toFiniteNumber(fundRow?.fundingRateInterval),
    exchangeTimestamp: exchTs,
    fetchedAt: fundRes.fetchedAt || tickerRes.fetchedAt,
    source: 'Bitget V2 USDT-FUTURES (/api/v2/mix/market/current-fund-rate)',
  };

  const oiSize = toFiniteNumber(oiRes.data?.data?.openInterestList?.[0]?.size ?? row.holdingAmount);
  const openInterest: OpenInterestSnapshot = {
    exchange: 'bitget',
    exchangeSymbol: symbol,
    openInterestBase: oiSize,
    openInterestContracts: null,
    openInterestNotionalUsd: oiSize !== null && lastPrice !== null ? oiSize * lastPrice : null,
    unit: 'BASE',
    comparableBase: oiSize !== null,
    exchangeTimestamp: toFiniteNumber(oiRes.data?.data?.timestamp) ?? exchTs,
    fetchedAt: oiRes.fetchedAt || tickerRes.fetchedAt,
    source: 'Bitget V2 USDT-FUTURES (/api/v2/mix/market/open-interest)',
  };

  return { ticker, funding, openInterest, error: null, partialErrors };
}

export async function fetchBitgetCandles(
  symbol: string,
  timeframe: Timeframe,
  limit = 220,
  beforeMs?: number
): Promise<{ candles: OhlcvCandle[]; fetchedAt: string; error: string | null }> {
  const encoded = encodeURIComponent(symbol);
  const granularity = BITGET_GRANULARITY_MAP[timeframe];
  const capped = Math.min(Math.max(limit, 10), 200);
  const endParam =
    beforeMs !== undefined && Number.isFinite(beforeMs) && beforeMs > 0
      ? `&endTime=${Math.floor(beforeMs) - 1}`
      : '';
  const res = await safeFetchJson<{
    code: string;
    msg: string;
    data?: Array<string[]>;
  }>({
    provider: 'bitget',
    url: `${BASE_URL}/api/v2/mix/market/candles?productType=USDT-FUTURES&symbol=${encoded}&granularity=${granularity}&limit=${capped}${endParam}`,
  });

  if (!res.ok || !res.data || res.data.code !== '00000' || !Array.isArray(res.data.data)) {
    return {
      candles: [],
      fetchedAt: res.fetchedAt,
      error: res.error ?? (res.data ? `Bitget candles error ${res.data.code}: ${res.data.msg}` : 'Invalid Bitget candles response'),
    };
  }

  const now = Date.now();
  const tfMs = TIMEFRAME_MS[timeframe];
  const candles: OhlcvCandle[] = [];
  let malformedRows = 0;

  for (const row of res.data.data) {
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

  if (res.data.data.length > 0 && candles.length === 0) {
    return {
      candles: [],
      fetchedAt: res.fetchedAt,
      error: `Malformed Bitget candles payload (${malformedRows} invalid rows)`,
    };
  }

  candles.sort((a, b) => a.openTime - b.openTime);
  return { candles, fetchedAt: res.fetchedAt, error: null };
}

export async function fetchBitgetOrderBook(
  symbol: string,
  contract: NormalizedContract | null
): Promise<{ orderBook: OrderBookSnapshot | null; error: string | null }> {
  const encoded = encodeURIComponent(symbol);
  const res = await safeFetchJson<{
    code: string;
    msg: string;
    data?: {
      bids?: Array<[string, string]>;
      asks?: Array<[string, string]>;
      ts?: string;
    };
  }>({
    provider: 'bitget',
    url: `${BASE_URL}/api/v2/mix/market/merge-depth?productType=USDT-FUTURES&symbol=${encoded}&limit=50`,
  });

  if (!res.ok || !res.data || res.data.code !== '00000' || !Array.isArray(res.data.data?.bids) || !Array.isArray(res.data.data?.asks)) {
    return {
      orderBook: null,
      error: res.error ?? (res.data ? `Bitget depth error ${res.data.code}: ${res.data.msg}` : 'Invalid Bitget depth response'),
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

  const bids = parseLevels(res.data.data.bids);
  const asks = parseLevels(res.data.data.asks);
  if ((res.data.data.bids.length > 0 && bids.length === 0) || (res.data.data.asks.length > 0 && asks.length === 0)) {
    return { orderBook: null, error: 'Malformed Bitget merge-depth levels (non-numeric prices/quantities)' };
  }

  const exchTs = toFiniteNumber(res.data.data.ts);
  const ageMs = exchTs !== null ? Math.max(0, Date.now() - exchTs) : null;

  return {
    orderBook: {
      exchange: 'bitget',
      exchangeSymbol: symbol,
      bids,
      asks,
      exchangeTimestamp: exchTs,
      fetchedAt: res.fetchedAt,
      ageMs,
      quantityUnit: 'BASE',
      contractMultiplier: multiplier,
      quantityNormalized: normalized,
      source: 'Bitget V2 USDT-FUTURES (/api/v2/mix/market/merge-depth)',
    },
    error: null,
  };
}

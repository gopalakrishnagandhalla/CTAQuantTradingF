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

const BASE_URL = 'https://www.okx.com';

const OKX_BAR_MAP: Record<Timeframe, string> = {
  '3m': '3m',
  '5m': '5m',
  '15m': '15m',
  '1h': '1H',
  '4h': '4H',
  '1d': '1Dutc',
  '1w': '1Wutc',
};

function toFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

interface OkxInstrumentsResponse {
  code: string;
  msg: string;
  data?: Array<{
    instId: string;
    instType: string;
    uly: string;
    settleCcy: string;
    ctType: string;
    ctVal: string;
    ctMult: string;
    ctValCcy: string;
    state: string;
    tickSz: string;
    lotSz: string;
    minSz: string;
    maxLmtSz?: string;
  }>;
}

export async function fetchOkxContracts(): Promise<{ contracts: NormalizedContract[]; error: string | null }> {
  const res = await safeFetchJson<OkxInstrumentsResponse>({
    provider: 'okx',
    url: `${BASE_URL}/api/v5/public/instruments?instType=SWAP`,
  });

  if (!res.ok || !res.data || res.data.code !== '0' || !Array.isArray(res.data.data)) {
    return {
      contracts: [],
      error: res.error ?? (res.data ? `OKX error ${res.data.code}: ${res.data.msg}` : 'Invalid OKX instruments payload'),
    };
  }

  const contracts: NormalizedContract[] = [];
  for (const item of res.data.data) {
    if (!item || typeof item.instId !== 'string') continue;
    if (item.instType !== 'SWAP' || item.settleCcy !== 'USDT' || item.ctType !== 'linear') {
      continue;
    }

    const ulyParts = (item.uly || '').split('-');
    const baseFromUly = ulyParts[0]?.toUpperCase().trim() || '';
    const quoteFromUly = ulyParts[1]?.toUpperCase().trim() || 'USDT';
    if (quoteFromUly !== 'USDT') continue;

    const active = item.state === 'live';
    const ctVal = toFiniteNumber(item.ctVal);
    const ctMult = toFiniteNumber(item.ctMult);
    const ctValCcy = (item.ctValCcy || '').toUpperCase().trim();
    const tickSize = toFiniteNumber(item.tickSz);
    const quantityStep = toFiniteNumber(item.lotSz);
    const minOrderQty = toFiniteNumber(item.minSz);
    const maxOrderQty = toFiniteNumber(item.maxLmtSz);

    // OKX SWAP quantities are in CONTRACTS. Only normalize to base currency if ctVal, ctMult are valid AND ctValCcy === baseFromUly
    const hasVerifiedMultiplier =
      ctVal !== null && ctVal > 0 && ctMult !== null && ctMult > 0 && ctValCcy !== '' && ctValCcy === baseFromUly;
    const contractMultiplier = hasVerifiedMultiplier ? ctVal * ctMult : null;

    const issues: string[] = [];
    if (!active) issues.push(`Contract state is ${item.state}`);
    if (!baseFromUly) issues.push('Missing underlying base currency');
    if (!hasVerifiedMultiplier) {
      issues.push(
        `Cannot normalize contract quantity: ctVal=${item.ctVal}, ctMult=${item.ctMult}, ctValCcy=${item.ctValCcy} vs base=${baseFromUly}`
      );
    }
    if (tickSize === null || tickSize <= 0) issues.push('Missing or invalid tickSz');
    if (quantityStep === null || quantityStep <= 0) issues.push('Missing or invalid lotSz');

    contracts.push({
      exchange: 'okx',
      exchangeSymbol: item.instId,
      canonicalAssetId: baseFromUly || null,
      baseCurrency: baseFromUly,
      quoteCurrency: quoteFromUly,
      settlementCurrency: item.settleCcy.toUpperCase(),
      contractType: 'PERPETUAL',
      active,
      contractMultiplier,
      contractValueCurrency: ctValCcy || null,
      quantityUnit: 'CONTRACT',
      quantityNormalized: hasVerifiedMultiplier && tickSize !== null && tickSize > 0 && quantityStep !== null && quantityStep > 0,
      tickSize,
      quantityStep,
      minOrderQty,
      maxOrderQty,
      minNotional: null,
      verified: issues.length === 0,
      verificationIssues: issues,
      source: 'OKX V5 SWAP (/api/v5/public/instruments)',
      fetchedAt: res.fetchedAt,
    });
  }

  return { contracts, error: null };
}

export async function fetchOkxTickerFundingOi(symbol: string): Promise<{
  ticker: TickerSnapshot | null;
  funding: FundingSnapshot | null;
  openInterest: OpenInterestSnapshot | null;
  error: string | null;
  partialErrors?: string[];
}> {
  const encoded = encodeURIComponent(symbol);
  const [tickerRes, markRes, fundRes, oiRes] = await Promise.all([
    safeFetchJson<{
      code: string;
      msg: string;
      data?: Array<{
        last?: string;
        bidPx?: string;
        askPx?: string;
        vol24h?: string;
        volCcy24h?: string;
        ts?: string;
      }>;
    }>({
      provider: 'okx',
      url: `${BASE_URL}/api/v5/market/ticker?instId=${encoded}`,
    }),
    safeFetchJson<{
      code: string;
      msg: string;
      data?: Array<{
        markPx?: string;
        ts?: string;
      }>;
    }>({
      provider: 'okx',
      url: `${BASE_URL}/api/v5/public/mark-price?instType=SWAP&instId=${encoded}`,
    }),
    safeFetchJson<{
      code: string;
      msg: string;
      data?: Array<{
        fundingRate?: string;
        nextFundingTime?: string;
        fundingTime?: string;
        ts?: string;
      }>;
    }>({
      provider: 'okx',
      url: `${BASE_URL}/api/v5/public/funding-rate?instId=${encoded}`,
    }),
    safeFetchJson<{
      code: string;
      msg: string;
      data?: Array<{
        oi?: string;
        oiCcy?: string;
        oiUsd?: string;
        ts?: string;
      }>;
    }>({
      provider: 'okx',
      url: `${BASE_URL}/api/v5/public/open-interest?instType=SWAP&instId=${encoded}`,
    }),
  ]);

  if (!tickerRes.ok || !tickerRes.data || tickerRes.data.code !== '0' || !tickerRes.data.data?.[0]) {
    return {
      ticker: null,
      funding: null,
      openInterest: null,
      error:
        tickerRes.error ??
        (tickerRes.data ? `OKX ticker error ${tickerRes.data.code}: ${tickerRes.data.msg}` : 'OKX ticker unavailable'),
    };
  }

  const partialErrors: string[] = [];
  if (!markRes.ok || markRes.data?.code !== '0') {
    partialErrors.push(
      `OKX mark-price: ${markRes.error ?? (markRes.data ? `${markRes.data.code} ${markRes.data.msg}` : 'unavailable')}`
    );
  }
  if (!fundRes.ok || fundRes.data?.code !== '0') {
    partialErrors.push(
      `OKX funding-rate: ${fundRes.error ?? (fundRes.data ? `${fundRes.data.code} ${fundRes.data.msg}` : 'unavailable')}`
    );
  }
  if (!oiRes.ok || oiRes.data?.code !== '0') {
    partialErrors.push(
      `OKX open-interest: ${oiRes.error ?? (oiRes.data ? `${oiRes.data.code} ${oiRes.data.msg}` : 'unavailable')}`
    );
  }

  const row = tickerRes.data.data[0];
  const markRow = markRes.ok && markRes.data?.code === '0' ? markRes.data.data?.[0] : undefined;
  const lastPrice = toFiniteNumber(row.last);
  const bidPrice = toFiniteNumber(row.bidPx);
  const askPrice = toFiniteNumber(row.askPx);
  const spread = bidPrice !== null && askPrice !== null ? askPrice - bidPrice : null;
  const mid = bidPrice !== null && askPrice !== null && bidPrice + askPrice > 0 ? (bidPrice + askPrice) / 2 : null;
  const spreadBps = spread !== null && mid !== null ? (spread / mid) * 10000 : null;
  const volBase = toFiniteNumber(row.volCcy24h);
  const exchTs = toFiniteNumber(row.ts);

  const ticker: TickerSnapshot = {
    exchange: 'okx',
    exchangeSymbol: symbol,
    lastPrice,
    bidPrice,
    askPrice,
    spread,
    spreadBps,
    volume24hBase: volBase,
    volume24hQuote: volBase !== null && lastPrice !== null ? volBase * lastPrice : null,
    markPrice: toFiniteNumber(markRow?.markPx),
    indexPrice: null,
    exchangeTimestamp: exchTs,
    fetchedAt: tickerRes.fetchedAt,
    source: 'OKX V5 SWAP (/api/v5/market/ticker + mark-price)',
  };

  const fRow = fundRes.ok && fundRes.data?.code === '0' ? fundRes.data.data?.[0] : undefined;
  const fundingTimeMs = toFiniteNumber(fRow?.fundingTime);
  const nextFundingTimeMs = toFiniteNumber(fRow?.nextFundingTime);
  const derivedIntervalHours =
    fundingTimeMs !== null && nextFundingTimeMs !== null && nextFundingTimeMs > fundingTimeMs
      ? Number(((nextFundingTimeMs - fundingTimeMs) / 3600000).toFixed(2))
      : null;

  const funding: FundingSnapshot = {
    exchange: 'okx',
    exchangeSymbol: symbol,
    fundingRate: toFiniteNumber(fRow?.fundingRate),
    nextFundingTime: fundingTimeMs ?? nextFundingTimeMs,
    fundingIntervalHours: derivedIntervalHours,
    exchangeTimestamp: toFiniteNumber(fRow?.ts) ?? exchTs,
    fetchedAt: fundRes.fetchedAt || tickerRes.fetchedAt,
    source: 'OKX V5 SWAP (/api/v5/public/funding-rate)',
  };

  const oiRow = oiRes.ok && oiRes.data?.code === '0' ? oiRes.data.data?.[0] : undefined;
  const oiBase = toFiniteNumber(oiRow?.oiCcy);
  const oiContracts = toFiniteNumber(oiRow?.oi);
  const oiUsd = toFiniteNumber(oiRow?.oiUsd);
  const openInterest: OpenInterestSnapshot = {
    exchange: 'okx',
    exchangeSymbol: symbol,
    openInterestBase: oiBase,
    openInterestContracts: oiContracts,
    openInterestNotionalUsd: oiUsd ?? (oiBase !== null && lastPrice !== null ? oiBase * lastPrice : null),
    unit: oiBase !== null ? 'BASE' : 'CONTRACT',
    comparableBase: oiBase !== null,
    exchangeTimestamp: toFiniteNumber(oiRow?.ts) ?? exchTs,
    fetchedAt: oiRes.fetchedAt || tickerRes.fetchedAt,
    source: 'OKX V5 SWAP (/api/v5/public/open-interest)',
  };

  return { ticker, funding, openInterest, error: null, partialErrors };
}

export async function fetchOkxCandles(
  symbol: string,
  timeframe: Timeframe,
  limit = 220,
  beforeMs?: number
): Promise<{ candles: OhlcvCandle[]; fetchedAt: string; error: string | null }> {
  const encoded = encodeURIComponent(symbol);
  const bar = OKX_BAR_MAP[timeframe];
  const capped = Math.min(Math.max(limit, 10), 300);
  const afterParam =
    beforeMs !== undefined && Number.isFinite(beforeMs) && beforeMs > 0
      ? `&after=${Math.floor(beforeMs)}`
      : '';
  const res = await safeFetchJson<{
    code: string;
    msg: string;
    data?: Array<string[]>;
  }>({
    provider: 'okx',
    url: `${BASE_URL}/api/v5/market/candles?instId=${encoded}&bar=${bar}&limit=${capped}${afterParam}`,
  });

  if (!res.ok || !res.data || res.data.code !== '0' || !Array.isArray(res.data.data)) {
    return {
      candles: [],
      fetchedAt: res.fetchedAt,
      error: res.error ?? (res.data ? `OKX candles error ${res.data.code}: ${res.data.msg}` : 'Invalid OKX candles response'),
    };
  }

  const tfMs = TIMEFRAME_MS[timeframe];
  const candles: OhlcvCandle[] = [];
  let malformedRows = 0;

  for (const row of res.data.data) {
    if (!Array.isArray(row) || row.length < 9) {
      malformedRows += 1;
      continue;
    }
    const openTime = toFiniteNumber(row[0]);
    const open = toFiniteNumber(row[1]);
    const high = toFiniteNumber(row[2]);
    const low = toFiniteNumber(row[3]);
    const close = toFiniteNumber(row[4]);
    const volume = toFiniteNumber(row[6]); // index 6 = volCcy (base currency volume)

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
      quoteVolume: toFiniteNumber(row[7]),
      isClosed: row[8] === '1',
    });
  }

  if (res.data.data.length > 0 && candles.length === 0) {
    return {
      candles: [],
      fetchedAt: res.fetchedAt,
      error: `Malformed OKX candles payload (${malformedRows} invalid rows)`,
    };
  }

  candles.sort((a, b) => a.openTime - b.openTime);
  return { candles, fetchedAt: res.fetchedAt, error: null };
}

export async function fetchOkxOrderBook(
  symbol: string,
  contract: NormalizedContract | null
): Promise<{ orderBook: OrderBookSnapshot | null; error: string | null }> {
  const encoded = encodeURIComponent(symbol);
  const res = await safeFetchJson<{
    code: string;
    msg: string;
    data?: Array<{
      bids?: Array<string[]>;
      asks?: Array<string[]>;
      ts?: string;
    }>;
  }>({
    provider: 'okx',
    url: `${BASE_URL}/api/v5/market/books?instId=${encoded}&sz=50`,
  });

  if (!res.ok || !res.data || res.data.code !== '0' || !Array.isArray(res.data.data?.[0]?.bids) || !Array.isArray(res.data.data?.[0]?.asks)) {
    return {
      orderBook: null,
      error: res.error ?? (res.data ? `OKX orderbook error ${res.data.code}: ${res.data.msg}` : 'Invalid OKX orderbook response'),
    };
  }

  const book = res.data.data[0];
  // Strictly refuse to convert OKX contract counts to base quantities unless verified contractMultiplier is present!
  const multiplier =
    contract &&
    contract.verified &&
    contract.quantityNormalized &&
    contract.contractMultiplier !== null &&
    contract.contractMultiplier > 0
      ? contract.contractMultiplier
      : null;
  const quantityNormalized = multiplier !== null;

  const parseLevels = (rows: Array<string[]>): OrderBookLevel[] => {
    const out: OrderBookLevel[] = [];
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 2) continue;
      const price = toFiniteNumber(row[0]);
      const rawQuantity = toFiniteNumber(row[1]);
      if (price === null || price <= 0 || rawQuantity === null || rawQuantity < 0) continue;
      const baseQuantity = multiplier !== null ? rawQuantity * multiplier : null;
      const quoteNotional = baseQuantity !== null ? price * baseQuantity : null;
      out.push({ price, rawQuantity, baseQuantity, quoteNotional });
    }
    return out;
  };

  const bids = parseLevels(book.bids ?? []);
  const asks = parseLevels(book.asks ?? []);
  if (((book.bids?.length ?? 0) > 0 && bids.length === 0) || ((book.asks?.length ?? 0) > 0 && asks.length === 0)) {
    return { orderBook: null, error: 'Malformed OKX orderbook levels (non-numeric prices/quantities)' };
  }

  const exchTs = toFiniteNumber(book.ts);
  const ageMs = exchTs !== null ? Math.max(0, Date.now() - exchTs) : null;

  return {
    orderBook: {
      exchange: 'okx',
      exchangeSymbol: symbol,
      bids,
      asks,
      exchangeTimestamp: exchTs,
      fetchedAt: res.fetchedAt,
      ageMs,
      quantityUnit: 'CONTRACT',
      contractMultiplier: multiplier,
      quantityNormalized,
      source: 'OKX V5 SWAP (/api/v5/market/books)',
    },
    error: null,
  };
}

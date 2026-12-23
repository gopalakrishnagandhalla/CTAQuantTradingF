import { safeFetchJson } from './http.ts';

const BASE_URL = 'https://fapi.binance.com';

export interface RatioPoint {
  timeMs: number;
  ratio: number;
}

export interface PriceBar {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface ProviderList<T> {
  data: T[];
  error: string | null;
}

async function getList<T>(path: string, parse: (row: unknown) => T | null): Promise<ProviderList<T>> {
  const res = await safeFetchJson<unknown>({ provider: 'binance', url: `${BASE_URL}${path}`, retries: 1 });
  if (!res.ok || !Array.isArray(res.data)) {
    return { data: [], error: res.error ?? 'Unexpected Binance response' };
  }
  const data = res.data.map(parse).filter((v): v is T => v !== null);
  if (res.data.length > 0 && data.length === 0) {
    return { data: [], error: 'Binance returned rows in an unknown format' };
  }
  return { data, error: null };
}

function positive(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Share of all accounts net long divided by net short, one reading per hour (exchange keeps 30 days). */
export function fetchHourlyLongShortRatio(
  symbol: string,
  startMs: number,
  endMs: number
): Promise<ProviderList<RatioPoint>> {
  const query = `symbol=${encodeURIComponent(symbol)}&period=1h&limit=500&startTime=${startMs}&endTime=${endMs}`;
  return getList(`/futures/data/globalLongShortAccountRatio?${query}`, (row) => {
    const r = row as { timestamp?: unknown; longShortRatio?: unknown } | null;
    const timeMs = positive(r?.timestamp);
    const ratio = positive(r?.longShortRatio);
    return timeMs !== null && ratio !== null ? { timeMs, ratio } : null;
  });
}

/** Includes the bar that is still forming. */
export function fetchPriceBars(
  symbol: string,
  interval: '1m' | '1h',
  startMs: number,
  limit: number
): Promise<ProviderList<PriceBar>> {
  const query = `symbol=${encodeURIComponent(symbol)}&interval=${interval}&startTime=${startMs}&limit=${limit}`;
  return getList(`/fapi/v1/klines?${query}`, (row) => {
    if (!Array.isArray(row)) return null;
    const [openTime, open, high, low, close] = row.slice(0, 5).map(positive);
    if (openTime == null || open == null || high == null || low == null || close == null) return null;
    return { openTime, open, high, low, close };
  });
}

export function fetchFundingRates(
  symbol: string,
  startMs: number,
  endMs: number
): Promise<ProviderList<number>> {
  const query = `symbol=${encodeURIComponent(symbol)}&startTime=${startMs}&endTime=${endMs}&limit=1000`;
  return getList(`/fapi/v1/fundingRate?${query}`, (row) => {
    const raw = (row as { fundingRate?: unknown } | null)?.fundingRate;
    const rate = Number(raw);
    return raw != null && raw !== '' && Number.isFinite(rate) ? rate : null;
  });
}

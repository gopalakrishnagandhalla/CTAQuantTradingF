import type { DiscoveredAsset } from '../../src/types/market.ts';
import { safeFetchJson } from './http.ts';

interface CoinGeckoMarketRow {
  id: string;
  symbol: string;
  name: string;
  current_price: number | null;
  market_cap: number | null;
  market_cap_rank: number | null;
  total_volume: number | null;
  price_change_percentage_24h: number | null;
  last_updated?: string;
}

const KNOWN_STABLECOINS = new Set([
  'USDT', 'USDC', 'DAI', 'FDUSD', 'TUSD', 'USDE', 'USDP', 'GUSD', 'FRAX', 'LUSD',
  'PYUSD', 'USDD', 'BUSD', 'CRVUSD', 'GHO', 'EURC', 'EURT', 'RLUSD', 'USD0', 'USDS',
  'SUSD', 'MIM', 'CUSD', 'USDJ', 'USDX', 'ZUSD', 'AEUR', 'EURI', 'USYC', 'USDY',
]);

const KNOWN_RWA_SYMBOLS = new Set([
  'PAXG', 'XAUT', 'ONDO', 'OUSG', 'BUIDL', 'USDY', 'TBILL', 'STBT', 'CFG', 'MPL', 'SYRUP',
]);

const KNOWN_WRAPPED_OR_DERIVATIVE = new Set([
  'WBTC', 'WETH', 'WSTETH', 'STETH', 'CBETH', 'RETH', 'WEETH', 'EZETH', 'RSETH',
  'BETH', 'WBETH', 'MSOL', 'JITOSOL', 'BNSOL', 'WSOL', 'WBNB', 'BTCB', 'TBTC',
  'SDAI', 'SUSDE', 'SFRAX', 'CBBTC', 'LBTC', 'SOLVBTC',
]);

const LEVERAGED_SUFFIX_RE = /(UP|DOWN|BULL|BEAR|3L|3S|5L|5S)$/;
const USD_PEG_NAME_RE = /\b(usd|usdt|usdc|dollar|stablecoin|tether|euro|eurc|gold)\b/i;
const WRAPPED_NAME_RE = /\b(wrapped|staked|liquid staked|restaked|bridged)\b/i;
const RWA_NAME_RE = /\b(treasury|t-bill|real world asset|gold backed|pax gold|tether gold)\b/i;

export function classifyDiscoveredAsset(row: CoinGeckoMarketRow): {
  category: string;
  classificationConfidence: 'CONFIRMED' | 'UNAVAILABLE';
  excluded: boolean;
  exclusionReasons: string[];
} {
  const sym = (row.symbol || '').toUpperCase().trim();
  const name = (row.name || '').trim();
  const reasons: string[] = [];
  let category = 'Unclassified (provider category unavailable)';
  let confidence: 'CONFIRMED' | 'UNAVAILABLE' = 'UNAVAILABLE';

  if (KNOWN_STABLECOINS.has(sym)) {
    category = 'Stablecoin';
    confidence = 'CONFIRMED';
    reasons.push('Excluded: Stablecoin (confirmed symbol list)');
  } else if (
    USD_PEG_NAME_RE.test(name) &&
    row.current_price !== null &&
    row.current_price >= 0.95 &&
    row.current_price <= 1.05
  ) {
    category = 'USD-Pegged Asset';
    confidence = 'CONFIRMED';
    reasons.push('Excluded: USD-pegged asset (name & $1.00 price peg match)');
  }

  if (KNOWN_RWA_SYMBOLS.has(sym) || RWA_NAME_RE.test(name)) {
    category = 'RWA Token';
    confidence = 'CONFIRMED';
    reasons.push('Excluded: Real-World Asset (RWA) token');
  }

  if (LEVERAGED_SUFFIX_RE.test(sym) && sym.length >= 4 && !['JUP', 'SUPER'].includes(sym)) {
    category = 'Leveraged Token';
    confidence = 'CONFIRMED';
    reasons.push('Excluded: UP/DOWN or leveraged token pattern');
  }

  if (KNOWN_WRAPPED_OR_DERIVATIVE.has(sym) || WRAPPED_NAME_RE.test(name)) {
    category = 'Wrapped / Staked Derivative';
    confidence = 'CONFIRMED';
    reasons.push('Excluded: Wrapped or liquid-staked derivative token');
  }

  return {
    category,
    classificationConfidence: confidence,
    excluded: reasons.length > 0,
    exclusionReasons: reasons,
  };
}

let cachedDiscovery: { assets: DiscoveredAsset[]; fetchedAt: number; pages: number } | null = null;
const DISCOVERY_CACHE_TTL_MS = 120_000;
const DISCOVERY_STALE_FALLBACK_MAX_AGE_MS = 30 * 60_000; // 30m safe stale fallback during CoinGecko 429 outages

export function clearDiscoveryCacheForTests(): void {
  cachedDiscovery = null;
}

export async function fetchCoinGeckoDiscovery(options?: {
  pages?: number;
  forceRefresh?: boolean;
}): Promise<{
  assets: DiscoveredAsset[];
  fetchedAt: string;
  error: string | null;
  cached: boolean;
  pagesFetched?: number;
  staleFallback?: boolean;
}> {
  const pages = Math.min(Math.max(options?.pages ?? 6, 1), 10);
  if (
    !options?.forceRefresh &&
    cachedDiscovery &&
    cachedDiscovery.pages >= pages &&
    Date.now() - cachedDiscovery.fetchedAt < DISCOVERY_CACHE_TTL_MS
  ) {
    return {
      assets: cachedDiscovery.assets,
      fetchedAt: new Date(cachedDiscovery.fetchedAt).toISOString(),
      error: null,
      cached: true,
      pagesFetched: cachedDiscovery.pages,
      staleFallback: false,
    };
  }

  const headers: Record<string, string> = {};
  if (process.env.COINGECKO_API_KEY) {
    headers['x-cg-demo-api-key'] = process.env.COINGECKO_API_KEY;
  }

  const allAssets: DiscoveredAsset[] = [];
  const seenIds = new Set<string>();
  const errors: string[] = [];
  let pagesFetched = 0;
  let consecutiveFailures = 0;
  let hitRateLimit = false;

  for (let page = 1; page <= pages; page += 1) {
    const url = `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=${page}&sparkline=false&price_change_percentage=24h`;
    const res = await safeFetchJson<CoinGeckoMarketRow[]>({
      provider: 'coingecko',
      url,
      headers,
      timeoutMs: 10000,
      retries: 1,
    });

    if (!res.ok || !Array.isArray(res.data)) {
      const errMsg = res.error ?? `CoinGecko page ${page} returned invalid payload`;
      errors.push(`p${page}: ${errMsg}`);
      consecutiveFailures += 1;
      if (res.status === 429 || /429|rate.?limit/i.test(errMsg)) {
        hitRateLimit = true;
        // Stop hammering CoinGecko after a 429, preserving any pages already fetched
        break;
      }
      if (consecutiveFailures >= 2) {
        break;
      }
      continue;
    }

    consecutiveFailures = 0;
    pagesFetched += 1;

    if (res.data.length === 0) {
      // End of available CoinGecko market catalog
      break;
    }

    for (const row of res.data) {
      if (!row || typeof row.id !== 'string' || typeof row.symbol !== 'string' || typeof row.name !== 'string') continue;
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      const classification = classifyDiscoveredAsset(row);
      allAssets.push({
        id: row.id,
        symbol: row.symbol.toUpperCase(),
        name: row.name,
        currentPrice: typeof row.current_price === 'number' && Number.isFinite(row.current_price) ? row.current_price : null,
        marketCap: typeof row.market_cap === 'number' && Number.isFinite(row.market_cap) ? row.market_cap : null,
        volume24h: typeof row.total_volume === 'number' && Number.isFinite(row.total_volume) ? row.total_volume : null,
        marketCapRank: typeof row.market_cap_rank === 'number' ? row.market_cap_rank : null,
        priceChange24hPct:
          typeof row.price_change_percentage_24h === 'number' && Number.isFinite(row.price_change_percentage_24h)
            ? row.price_change_percentage_24h
            : null,
        category: classification.category,
        classificationConfidence: classification.classificationConfidence,
        excluded: classification.excluded,
        exclusionReasons: classification.exclusionReasons,
        source: 'CoinGecko Public API (/coins/markets)',
        fetchedAt: row.last_updated || res.fetchedAt,
      });
    }

    // Stop early if provider returned a partial final page
    if (res.data.length < 250) {
      break;
    }
  }

  const now = Date.now();
  if (allAssets.length > 0) {
    // Merge with previous cache on partial rate-limited refresh so Mid/Micro aren't dropped mid-outage
    if ((hitRateLimit || errors.length > 0) && cachedDiscovery && now - cachedDiscovery.fetchedAt < DISCOVERY_STALE_FALLBACK_MAX_AGE_MS) {
      for (const prev of cachedDiscovery.assets) {
        if (!seenIds.has(prev.id)) {
          seenIds.add(prev.id);
          allAssets.push(prev);
        }
      }
    }
    cachedDiscovery = { assets: allAssets, fetchedAt: now, pages: Math.max(pagesFetched, cachedDiscovery?.pages ?? 0) };
    return {
      assets: allAssets,
      fetchedAt: new Date(now).toISOString(),
      error: errors.length > 0 ? errors.join('; ') : null,
      cached: false,
      pagesFetched,
      staleFallback: false,
    };
  }

  // Total upstream failure: safely fall back to recent cached snapshot while clearly reporting error
  if (cachedDiscovery && now - cachedDiscovery.fetchedAt < DISCOVERY_STALE_FALLBACK_MAX_AGE_MS) {
    return {
      assets: cachedDiscovery.assets,
      fetchedAt: new Date(cachedDiscovery.fetchedAt).toISOString(),
      error: `Using cached CoinGecko catalog (${Math.round((now - cachedDiscovery.fetchedAt) / 1000)}s old): ${errors.join('; ')}`,
      cached: true,
      pagesFetched: cachedDiscovery.pages,
      staleFallback: true,
    };
  }

  return {
    assets: [],
    fetchedAt: new Date(now).toISOString(),
    error: errors.length > 0 ? errors.join('; ') : null,
    cached: false,
    pagesFetched,
    staleFallback: false,
  };
}

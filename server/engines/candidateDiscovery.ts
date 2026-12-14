import crypto from 'crypto';
import {
  SUPPORTED_EXCHANGES,
  type AutomatedCandidateDescriptor,
  type AutomatedCandidateUniverseResult,
  type AutoSignalConfig,
  type CandidateProfileTag,
  type DiscoveredAsset,
  type ExchangeId,
  type NormalizedContract,
  type ScanProfileMode,
} from '../../src/types/market.ts';
import { classifyDiscoveredAsset, fetchCoinGeckoDiscovery } from '../providers/coingecko.ts';
import { getAllExchangeContracts } from '../providers/index.ts';
import {
  computeAutoSignalConfigHash,
  DEFAULT_AUTO_SIGNAL_CONFIG,
  loadAutoSignalConfig,
} from '../storage/signalConfigStore.ts';
import { buildCanonicalInstrumentMapping } from './normalization.ts';

export interface BuildUniverseInput {
  discoveredAssets: DiscoveredAsset[];
  allContracts: NormalizedContract[];
  config?: AutoSignalConfig;
  discoveryError?: string | null;
  contractErrors?: Partial<Record<ExchangeId, string>>;
  nowMs?: number;
}

const discoveryHistory: AutomatedCandidateUniverseResult[] = [];
const MAX_DISCOVERY_HISTORY = 20;

export function getLatestCandidateDiscovery(): AutomatedCandidateUniverseResult | null {
  return discoveryHistory[0] ?? null;
}

export function getCandidateDiscoveryHistory(): AutomatedCandidateUniverseResult[] {
  return [...discoveryHistory];
}

export function clearCandidateDiscoveryHistoryForTests(): void {
  discoveryHistory.length = 0;
}

/**
 * Pure deterministic orchestrator implementing Profile A (Major Coins Watchlist)
 * and Profile B (Small-Cap Futures $1M–$50M) candidate filtering, exclusion enforcement,
 * multi-exchange contract verification, deduplication, and priority capping.
 * Reuses existing CoinGecko asset classification & canonical instrument mapping without duplication.
 */
export function buildAutomatedCandidateUniverse(
  input: BuildUniverseInput
): AutomatedCandidateUniverseResult {
  const nowMs = input.nowMs ?? Date.now();
  const startedAt = new Date(nowMs).toISOString();
  const config = input.config ?? DEFAULT_AUTO_SIGNAL_CONFIG;
  const sc = config.scanning;
  const configHash = computeAutoSignalConfigHash(config);
  const discoveryId = `DISC-${nowMs.toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

  const selectedExchanges: ExchangeId[] =
    sc.selectedExchanges.length > 0
      ? Array.from(new Set(sc.selectedExchanges.filter((e) => SUPPORTED_EXCHANGES.includes(e))))
      : [...SUPPORTED_EXCHANGES];

  const requiredListings = Math.min(sc.minExchangeListings, selectedExchanges.length);
  const selectedSet = new Set<ExchangeId>(selectedExchanges);

  // Filter contracts strictly to the configured exchange universe before canonical mapping
  const scopedContracts = input.allContracts.filter((c) => selectedSet.has(c.exchange));
  const canonicalMaps = buildCanonicalInstrumentMapping(scopedContracts, requiredListings);
  const mapByCanonical = new Map(canonicalMaps.map((m) => [m.canonicalAssetId, m]));

  // Index CoinGecko discovery rows by uppercase symbol (keep highest market-cap row on symbol collision)
  const assetBySymbol = new Map<string, DiscoveredAsset>();
  for (const a of input.discoveredAssets) {
    const sym = a.symbol.toUpperCase().trim();
    const existing = assetBySymbol.get(sym);
    if (!existing || (a.marketCap ?? -1) > (existing.marketCap ?? -1)) {
      assetBySymbol.set(sym, a);
    }
  }

  const providerErrors: string[] = [];
  if (input.discoveryError) {
    providerErrors.push(`CoinGecko discovery: ${input.discoveryError}`);
  }
  if (input.contractErrors) {
    for (const [ex, err] of Object.entries(input.contractErrors)) {
      if (err) providerErrors.push(`${ex.toUpperCase()} contracts: ${err}`);
    }
  }

  const excludedAssets = input.discoveredAssets.filter((a) => a.excluded);
  const excludedSample = excludedAssets.slice(0, 40).map((a) => ({
    symbol: a.symbol,
    name: a.name,
    category: a.category,
    reasons: a.exclusionReasons,
  }));

  const profileAActive = sc.profile === 'MAJOR_COINS' || sc.profile === 'BOTH';
  const profileBActive = sc.profile === 'SMALL_CAP_FUTURES' || sc.profile === 'BOTH';

  const eligibleMap = new Map<string, AutomatedCandidateDescriptor>();
  const rejectedMap = new Map<string, AutomatedCandidateDescriptor>();

  let profileAEligibleCount = 0;
  let profileARejectedCount = 0;

  // =========================================================================
  // PROFILE A — MAJOR COINS WATCHLIST (BTC, ETH, XRP, SOL, BNB by default)
  // =========================================================================
  const cleanWatchlist = Array.from(
    new Set(sc.majorWatchlist.map((s) => s.toUpperCase().trim()).filter((s) => /^[A-Z0-9]{2,15}$/.test(s)))
  );

  if (profileAActive) {
    for (const symbol of cleanWatchlist) {
      const marketAsset = assetBySymbol.get(symbol) ?? null;
      const mapping = mapByCanonical.get(symbol) ?? null;
      const rejectionReasons: string[] = [];

      // Even for manual watchlist entries, enforce prohibited asset exclusions (stablecoin/RWA/UP-DOWN/wrapped)
      const fallbackClass = marketAsset
        ? {
            category: marketAsset.category,
            excluded: marketAsset.excluded,
            exclusionReasons: marketAsset.exclusionReasons,
          }
        : classifyDiscoveredAsset({
            id: symbol.toLowerCase(),
            symbol,
            name: symbol,
            current_price: null,
            market_cap: null,
            market_cap_rank: null,
            total_volume: null,
            price_change_percentage_24h: null,
          });

      if (fallbackClass.excluded) {
        rejectionReasons.push(...fallbackClass.exclusionReasons);
      }

      const verifiedExchanges = mapping ? (Object.keys(mapping.exchanges) as ExchangeId[]) : [];
      const exchangeSymbols: Partial<Record<ExchangeId, string>> = {};
      if (mapping) {
        for (const [ex, contract] of Object.entries(mapping.exchanges)) {
          if (contract) exchangeSymbols[ex as ExchangeId] = contract.exchangeSymbol;
        }
      }

      if (!mapping) {
        rejectionReasons.push(
          `No active verified USDT perpetual contract found for ${symbol} across selected exchanges (${selectedExchanges.map((e) => e.toUpperCase()).join(', ')})`
        );
      } else if (mapping.outcome === 'AMBIGUOUS') {
        rejectionReasons.push(
          `Ambiguous contract mapping for ${symbol}: ${mapping.reasons.join('; ') || 'scaled or duplicate contract conflict'}`
        );
      } else if (mapping.verifiedExchangeCount < requiredListings) {
        rejectionReasons.push(
          `Verified on ${mapping.verifiedExchangeCount}/${requiredListings} required exchanges (${verifiedExchanges.map((e) => e.toUpperCase()).join(', ') || 'none'})`
        );
      }

      const eligible = rejectionReasons.length === 0;
      const descriptor: AutomatedCandidateDescriptor = {
        canonicalAssetId: symbol,
        assetName: marketAsset?.name ?? symbol,
        profiles: ['MAJOR_COINS'],
        eligible,
        marketCapUsd: marketAsset?.marketCap ?? null,
        volume24hUsd: marketAsset?.volume24h ?? null,
        currentPrice: marketAsset?.currentPrice ?? null,
        priceChange24hPct: marketAsset?.priceChange24hPct ?? null,
        mappingOutcome: mapping?.outcome ?? 'UNMATCHED',
        verifiedExchangeCount: mapping?.verifiedExchangeCount ?? 0,
        requiredExchangeCount: requiredListings,
        verifiedExchanges,
        exchangeSymbols,
        category: fallbackClass.category,
        rejectionReasons,
        evaluatedAt: startedAt,
      };

      if (eligible) {
        profileAEligibleCount += 1;
        eligibleMap.set(symbol, descriptor);
      } else {
        profileARejectedCount += 1;
        rejectedMap.set(symbol, descriptor);
      }
    }
  }

  // =========================================================================
  // PROFILE B — SMALL-CAP FUTURES ($1M–$50M USD, verified multi-exchange)
  // =========================================================================
  let mcapEligibleCount = 0;
  let mappingEligibleCount = 0;
  let profileBEligibleCount = 0;
  let profileBRejectedCount = 0;

  if (profileBActive) {
    const mcapCandidates = input.discoveredAssets.filter((a) => {
      if (a.excluded) return false;
      if (a.marketCap === null || !Number.isFinite(a.marketCap)) return false;
      return a.marketCap >= sc.minMarketCapUsd && a.marketCap <= sc.maxMarketCapUsd;
    });
    mcapEligibleCount = mcapCandidates.length;

    // Deduplicate symbols within mcapCandidates (highest volume wins if CoinGecko has duplicate ticker symbols)
    const dedupSmallCap = new Map<string, DiscoveredAsset>();
    for (const a of mcapCandidates) {
      const sym = a.symbol.toUpperCase().trim();
      const prev = dedupSmallCap.get(sym);
      if (!prev || (a.volume24h ?? -1) > (prev.volume24h ?? -1)) {
        dedupSmallCap.set(sym, a);
      }
    }

    for (const [symbol, asset] of dedupSmallCap.entries()) {
      const mapping = mapByCanonical.get(symbol) ?? null;
      const verifiedExchanges = mapping ? (Object.keys(mapping.exchanges) as ExchangeId[]) : [];
      const exchangeSymbols: Partial<Record<ExchangeId, string>> = {};
      if (mapping) {
        for (const [ex, contract] of Object.entries(mapping.exchanges)) {
          if (contract) exchangeSymbols[ex as ExchangeId] = contract.exchangeSymbol;
        }
      }

      const rejectionReasons: string[] = [];
      if (!mapping) {
        rejectionReasons.push(`No verified USDT perpetual futures contract found on selected exchanges`);
      } else if (mapping.outcome === 'AMBIGUOUS') {
        rejectionReasons.push(`Ambiguous futures contract mapping: ${mapping.reasons.join('; ')}`);
      } else if (mapping.verifiedExchangeCount < requiredListings) {
        rejectionReasons.push(
          `Listed on ${mapping.verifiedExchangeCount}/${requiredListings} required exchanges (${verifiedExchanges.map((e) => e.toUpperCase()).join(', ') || 'none'})`
        );
      }

      const eligible = rejectionReasons.length === 0;
      if (eligible) {
        mappingEligibleCount += 1;
        profileBEligibleCount += 1;

        const existingEligible = eligibleMap.get(symbol);
        if (existingEligible) {
          if (!existingEligible.profiles.includes('SMALL_CAP_FUTURES')) {
            existingEligible.profiles.push('SMALL_CAP_FUTURES');
          }
        } else {
          eligibleMap.set(symbol, {
            canonicalAssetId: symbol,
            assetName: asset.name,
            profiles: ['SMALL_CAP_FUTURES'],
            eligible: true,
            marketCapUsd: asset.marketCap,
            volume24hUsd: asset.volume24h,
            currentPrice: asset.currentPrice,
            priceChange24hPct: asset.priceChange24hPct,
            mappingOutcome: mapping!.outcome,
            verifiedExchangeCount: mapping!.verifiedExchangeCount,
            requiredExchangeCount: requiredListings,
            verifiedExchanges,
            exchangeSymbols,
            category: asset.category,
            rejectionReasons: [],
            evaluatedAt: startedAt,
          });
        }
      } else {
        profileBRejectedCount += 1;
        // Retain rejected small-cap candidates that have at least 1 futures listing (most informative for operators)
        if (!rejectedMap.has(symbol) && (mapping?.verifiedExchangeCount ?? 0) > 0) {
          rejectedMap.set(symbol, {
            canonicalAssetId: symbol,
            assetName: asset.name,
            profiles: ['SMALL_CAP_FUTURES'],
            eligible: false,
            marketCapUsd: asset.marketCap,
            volume24hUsd: asset.volume24h,
            currentPrice: asset.currentPrice,
            priceChange24hPct: asset.priceChange24hPct,
            mappingOutcome: mapping?.outcome ?? 'UNMATCHED',
            verifiedExchangeCount: mapping?.verifiedExchangeCount ?? 0,
            requiredExchangeCount: requiredListings,
            verifiedExchanges,
            exchangeSymbols,
            category: asset.category,
            rejectionReasons,
            evaluatedAt: startedAt,
          });
        }
      }
    }
  }

  // Deterministic prioritization:
  // 1) Profile A Major Coins (in configured watchlist order)
  // 2) Profile B Small-Cap Futures sorted by 24h volume descending, then symbol
  const watchlistRank = new Map(cleanWatchlist.map((sym, idx) => [sym, idx]));
  const allEligible = Array.from(eligibleMap.values()).sort((a, b) => {
    const aMajor = a.profiles.includes('MAJOR_COINS');
    const bMajor = b.profiles.includes('MAJOR_COINS');
    if (aMajor && !bMajor) return -1;
    if (!aMajor && bMajor) return 1;
    if (aMajor && bMajor) {
      return (watchlistRank.get(a.canonicalAssetId) ?? 999) - (watchlistRank.get(b.canonicalAssetId) ?? 999);
    }
    const volDiff = (b.volume24hUsd ?? -1) - (a.volume24hUsd ?? -1);
    if (volDiff !== 0) return volDiff;
    return a.canonicalAssetId.localeCompare(b.canonicalAssetId);
  });

  const cappedEligible = allEligible.slice(0, sc.maxAssetsPerScan);

  const rejectedList = Array.from(rejectedMap.values())
    .sort((a, b) => {
      const aMajor = a.profiles.includes('MAJOR_COINS');
      const bMajor = b.profiles.includes('MAJOR_COINS');
      if (aMajor !== bMajor) return aMajor ? -1 : 1;
      return b.verifiedExchangeCount - a.verifiedExchangeCount || (b.volume24hUsd ?? -1) - (a.volume24hUsd ?? -1);
    })
    .slice(0, 60);

  return {
    discoveryId,
    profile: sc.profile,
    configHash,
    selectedExchanges,
    minExchangeListings: requiredListings,
    minMarketCapUsd: sc.minMarketCapUsd,
    maxMarketCapUsd: sc.maxMarketCapUsd,
    maxAssetsPerScan: sc.maxAssetsPerScan,
    profileA: {
      active: profileAActive,
      watchlist: cleanWatchlist,
      requestedCount: profileAActive ? cleanWatchlist.length : 0,
      eligibleCount: profileAEligibleCount,
      rejectedCount: profileARejectedCount,
    },
    profileB: {
      active: profileBActive,
      discoveredCount: profileBActive ? input.discoveredAssets.length : 0,
      excludedCategoryCount: profileBActive ? excludedAssets.length : 0,
      mcapEligibleCount,
      mappingEligibleCount,
      eligibleCount: profileBEligibleCount,
      rejectedCount: profileBRejectedCount,
    },
    totalEligibleBeforeCap: allEligible.length,
    eligibleCandidates: cappedEligible,
    rejectedCandidates: rejectedList,
    excludedSample,
    providerErrors,
    startedAt,
    completedAt: new Date().toISOString(),
    signal_approved: false,
    execution_enabled: false,
  };
}

export interface DiscoveryRunOverrides {
  profile?: ScanProfileMode;
  majorWatchlist?: string[];
  minMarketCapUsd?: number;
  maxMarketCapUsd?: number;
  minExchangeListings?: number;
  maxAssetsPerScan?: number;
  selectedExchanges?: ExchangeId[];
  forceRefresh?: boolean;
}

/**
 * Live automated candidate discovery run using persisted AutoSignalConfig
 * (with optional validated per-call overrides) across CoinGecko & all active exchanges.
 */
export async function runAutomatedCandidateDiscovery(
  overrides?: DiscoveryRunOverrides
): Promise<AutomatedCandidateUniverseResult> {
  const stored = loadAutoSignalConfig().config;
  const effectiveConfig: AutoSignalConfig = {
    ...stored,
    scanning: {
      ...stored.scanning,
      ...(overrides?.profile ? { profile: overrides.profile } : {}),
      ...(overrides?.majorWatchlist ? { majorWatchlist: overrides.majorWatchlist } : {}),
      ...(overrides?.minMarketCapUsd !== undefined ? { minMarketCapUsd: overrides.minMarketCapUsd } : {}),
      ...(overrides?.maxMarketCapUsd !== undefined ? { maxMarketCapUsd: overrides.maxMarketCapUsd } : {}),
      ...(overrides?.minExchangeListings !== undefined ? { minExchangeListings: overrides.minExchangeListings } : {}),
      ...(overrides?.maxAssetsPerScan !== undefined ? { maxAssetsPerScan: overrides.maxAssetsPerScan } : {}),
      ...(overrides?.selectedExchanges && overrides.selectedExchanges.length > 0
        ? { selectedExchanges: overrides.selectedExchanges }
        : {}),
    },
  };

  const sc = effectiveConfig.scanning;
  const needCoinGeckoPages = sc.profile === 'SMALL_CAP_FUTURES' || sc.profile === 'BOTH' ? 4 : 1;

  const [discoveryRes, contractBundle] = await Promise.all([
    fetchCoinGeckoDiscovery({ pages: needCoinGeckoPages, forceRefresh: Boolean(overrides?.forceRefresh) }),
    getAllExchangeContracts(Boolean(overrides?.forceRefresh), sc.selectedExchanges),
  ]);

  const result = buildAutomatedCandidateUniverse({
    discoveredAssets: discoveryRes.assets,
    allContracts: contractBundle.allContracts,
    config: effectiveConfig,
    discoveryError: discoveryRes.error,
    contractErrors: contractBundle.errors,
  });

  discoveryHistory.unshift(result);
  if (discoveryHistory.length > MAX_DISCOVERY_HISTORY) {
    discoveryHistory.length = MAX_DISCOVERY_HISTORY;
  }

  return result;
}

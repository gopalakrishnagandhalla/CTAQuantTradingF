import crypto from 'crypto';
import {
  SUPPORTED_EXCHANGES,
  type AutomatedCandidateDescriptor,
  type AutomatedCandidateUniverseResult,
  type AutoSignalConfig,
  type CandidateProfileTag,
  type CoinRankingWeights,
  type DiscoveredAsset,
  type ExchangeId,
  type MarketCapVerificationRecord,
  type MarketQualityRejectionCode,
  type MarketQualityThresholds,
  type NormalizedContract,
  type ProfileQueueCounts,
  type ProfileQueues,
  type ProfileTierSummary,
  type ScannerProfileKey,
  type ScanProfileMode,
} from '../../src/types/market.ts';
import { classifyDiscoveredAsset, fetchCoinGeckoDiscovery } from '../providers/coingecko.ts';
import { getAllExchangeContracts } from '../providers/index.ts';
import {
  computeAutoSignalConfigHash,
  DEFAULT_AUTO_SIGNAL_CONFIG,
  loadAutoSignalConfig,
} from '../storage/signalConfigStore.ts';
import { DEFAULT_COIN_RANKING_WEIGHTS, rankCoinsDeterministically } from './coinRankingEngine.ts';
import {
  buildMarketCapVerificationIndex,
  checkMarketCapBandEligibility,
} from './marketCapVerification.ts';
import {
  DEFAULT_MARKET_QUALITY_THRESHOLDS,
  evaluateMarketQuality,
} from './marketQualityEngine.ts';
import { buildCanonicalInstrumentMapping } from './normalization.ts';

export const DEFAULT_MID_CAP_MIN_USD = 50_000_000;
export const DEFAULT_MID_CAP_MAX_USD = 500_000_000;
export const DEFAULT_MICRO_CAP_MIN_USD = 1_000_000;
export const DEFAULT_MICRO_CAP_MAX_USD = 50_000_000;

export interface BuildUniverseInput {
  discoveredAssets: DiscoveredAsset[];
  allContracts: NormalizedContract[];
  config?: AutoSignalConfig;
  discoveryError?: string | null;
  contractErrors?: Partial<Record<ExchangeId, string>>;
  minVolume24hQuoteUsd?: number;
  rankingWeights?: Partial<CoinRankingWeights>;
  midCapRange?: { minUsd: number; maxUsd: number };
  microCapRange?: { minUsd: number; maxUsd: number };
  qualityThresholds?: Partial<MarketQualityThresholds>;
  coingeckoPagesFetched?: number;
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
 * Pure deterministic Smart Coin Discovery orchestrator implementing:
 *  - Profile A: Major Coins Watchlist (BTC, ETH, BNB, SOL, XRP — exempt from small-cap mcap bounds)
 *  - Profile B: Mid-Cap Futures ($50M–$500M verified market cap)
 *  - Profile C: Micro-Cap Futures ($1M–$50M verified market cap, strict anomaly checks)
 *  - Backward-compatible SMALL_CAP_FUTURES / BOTH modes alongside MID_CAP / MICRO_CAP / ALL
 *
 * Applies market-cap verification (collision detection, UNVERIFIED exclusion),
 * Market Quality Engine scoring with non-overrideable BLOCKED gates, and
 * transparent multi-factor Coin Ranking. Never creates signals or enables execution.
 */
export function buildAutomatedCandidateUniverse(
  input: BuildUniverseInput
): AutomatedCandidateUniverseResult {
  const nowMs = input.nowMs ?? Date.now();
  const startedAt = new Date(nowMs).toISOString();
  const config = input.config ?? DEFAULT_AUTO_SIGNAL_CONFIG;
  const sc = config.scanning;
  const eq = config.executionQuality;
  const configHash = computeAutoSignalConfigHash(config);
  const discoveryId = `DISC-${nowMs.toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

  const selectedExchanges: ExchangeId[] =
    sc.selectedExchanges.length > 0
      ? Array.from(new Set(sc.selectedExchanges.filter((e) => SUPPORTED_EXCHANGES.includes(e))))
      : [...SUPPORTED_EXCHANGES];

  const requiredListings = Math.min(sc.minExchangeListings, selectedExchanges.length);
  const selectedSet = new Set<ExchangeId>(selectedExchanges);

  const scopedContracts = input.allContracts.filter((c) => selectedSet.has(c.exchange));
  const canonicalMaps = buildCanonicalInstrumentMapping(scopedContracts, requiredListings);
  const mapByCanonical = new Map(canonicalMaps.map((m) => [m.canonicalAssetId, m]));

  // Market-cap verification layer with collision detection & strict UNVERIFIED handling
  const mcapIndex = buildMarketCapVerificationIndex(input.discoveredAssets, { nowMs });

  const assetBySymbol = new Map<string, DiscoveredAsset>();
  for (const a of input.discoveredAssets) {
    const sym = a.symbol.toUpperCase().trim();
    const rec = mcapIndex.bySymbol.get(sym);
    if (rec?.providerAssetId && a.id === rec.providerAssetId) {
      assetBySymbol.set(sym, a);
    } else if (!assetBySymbol.has(sym)) {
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

  const qualityThresholds: MarketQualityThresholds = {
    ...DEFAULT_MARKET_QUALITY_THRESHOLDS,
    minExchangeListings: requiredListings,
    maxSpreadBps: eq.maxSpreadBps,
    minVisibleDepthUsdt: eq.minVisibleDepthUsdt,
    maxOrderBookAgeSec: eq.maxOrderBookAgeSec,
    maxSlippageBps: eq.maxSlippageBps,
    maxAdverseFundingBps: eq.maxAdverseFundingBps,
    ...(input.minVolume24hQuoteUsd !== undefined ? { minVolume24hQuoteUsd: input.minVolume24hQuoteUsd } : {}),
    ...(input.qualityThresholds ?? {}),
  };

  // Profile activation flags (strictly backward compatible)
  const profileAActive = sc.profile === 'MAJOR_COINS' || sc.profile === 'BOTH' || sc.profile === 'ALL';
  const legacySmallCapActive = sc.profile === 'SMALL_CAP_FUTURES' || sc.profile === 'BOTH';
  const midCapActive = sc.profile === 'MID_CAP' || sc.profile === 'ALL';
  const microCapActive = sc.profile === 'MICRO_CAP' || sc.profile === 'ALL';

  const midMin = input.midCapRange?.minUsd ?? DEFAULT_MID_CAP_MIN_USD;
  const midMax = input.midCapRange?.maxUsd ?? DEFAULT_MID_CAP_MAX_USD;
  const microMin = input.microCapRange?.minUsd ?? DEFAULT_MICRO_CAP_MIN_USD;
  const microMax = input.microCapRange?.maxUsd ?? DEFAULT_MICRO_CAP_MAX_USD;

  const eligibleMap = new Map<string, AutomatedCandidateDescriptor>();
  const rejectedMap = new Map<string, AutomatedCandidateDescriptor>();
  const rejectionCodeCounts: Partial<Record<MarketQualityRejectionCode, number>> = {};

  const recordRejectionCodes = (codes: MarketQualityRejectionCode[]) => {
    for (const c of codes) {
      rejectionCodeCounts[c] = (rejectionCodeCounts[c] ?? 0) + 1;
    }
  };

  const evaluateDescriptor = (params: {
    symbol: string;
    profile: CandidateProfileTag;
    marketAsset: DiscoveredAsset | null;
    mcapRec: MarketCapVerificationRecord | null;
    mcapBand: { minUsd: number; maxUsd: number } | null;
    fallbackName?: string;
    applyVolumeFilter?: boolean;
  }): AutomatedCandidateDescriptor => {
    const { symbol, profile, marketAsset, mcapRec, mcapBand } = params;
    const mapping = mapByCanonical.get(symbol) ?? null;

    const fallbackClass = marketAsset
      ? {
          category: marketAsset.category,
          excluded: marketAsset.excluded,
          exclusionReasons: marketAsset.exclusionReasons,
        }
      : classifyDiscoveredAsset({
          id: symbol.toLowerCase(),
          symbol,
          name: params.fallbackName ?? symbol,
          current_price: null,
          market_cap: null,
          market_cap_rank: null,
          total_volume: null,
          price_change_percentage_24h: null,
        });

    const verifiedExchanges = mapping ? (Object.keys(mapping.exchanges) as ExchangeId[]) : [];
    const exchangeSymbols: Partial<Record<ExchangeId, string>> = {};
    let primaryContract: NormalizedContract | null = null;
    if (mapping) {
      for (const [ex, contract] of Object.entries(mapping.exchanges)) {
        if (contract) {
          exchangeSymbols[ex as ExchangeId] = contract.exchangeSymbol;
          if (!primaryContract) primaryContract = contract;
        }
      }
    }

    const effectiveThresholds: MarketQualityThresholds =
      params.applyVolumeFilter === false
        ? { ...qualityThresholds, minVolume24hQuoteUsd: 0 }
        : qualityThresholds;

    const mq = evaluateMarketQuality({
      canonicalAssetId: symbol,
      profile,
      volume24hQuoteUsd:
        profile === 'MAJOR_COINS' && (marketAsset?.volume24h ?? null) === null
          ? null
          : mcapRec?.volume24hUsd ?? marketAsset?.volume24h ?? null,
      priceChange24hPct: marketAsset?.priceChange24hPct ?? null,
      verifiedExchangeCount: mapping?.verifiedExchangeCount ?? 0,
      requiredExchangeCount: requiredListings,
      mappingOutcome: mapping?.outcome ?? 'UNMATCHED',
      primaryContract,
      marketCapVerification: mcapRec,
      mcapBand,
      excludedCategory: fallbackClass.excluded,
      exclusionReasons: fallbackClass.exclusionReasons,
      thresholds: effectiveThresholds,
      requireLiveExecutionFeeds: false,
      nowMs,
    });

    const rejectionReasons: string[] = [];
    const rejectionCodes: MarketQualityRejectionCode[] = [...mq.rejectionCodes];

    if (fallbackClass.excluded) {
      rejectionReasons.push(...fallbackClass.exclusionReasons);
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

    if (profile !== 'MAJOR_COINS' && mcapBand) {
      const mcapCheck = checkMarketCapBandEligibility(mcapRec, mcapBand.minUsd, mcapBand.maxUsd);
      if (!mcapCheck.eligible) {
        rejectionReasons.push(mcapCheck.reason);
      }
    }

    // Add any extra mandatory market quality failures (e.g., low 24h quote vol, wash trading for micro-cap)
    for (const f of mq.filters) {
      if (f.mandatory && (f.status === 'BLOCKED' || f.status === 'FAIL')) {
        if (!rejectionReasons.some((r) => r.toLowerCase().includes(f.label.toLowerCase().slice(0, 10)))) {
          if (f.code === 'LOW_24H_QUOTE_VOLUME' || f.code === 'WASH_TRADING_RISK' || f.code === 'EXCESSIVE_VOLATILITY' || f.code === 'SUSPICIOUS_VOLUME_SPIKE') {
            rejectionReasons.push(f.detail);
          }
        }
      }
    }

    const eligible = rejectionReasons.length === 0 && !mq.mandatoryBlocked;

    return {
      canonicalAssetId: symbol,
      assetName: marketAsset?.name ?? mcapRec?.assetName ?? symbol,
      profiles: [profile],
      eligible,
      marketCapUsd: mcapRec?.marketCapUsd ?? null,
      marketCapVerification: mcapRec ?? undefined,
      volume24hUsd: mcapRec?.volume24hUsd ?? marketAsset?.volume24h ?? null,
      currentPrice: marketAsset?.currentPrice ?? null,
      priceChange24hPct: marketAsset?.priceChange24hPct ?? null,
      mappingOutcome: mapping?.outcome ?? 'UNMATCHED',
      verifiedExchangeCount: mapping?.verifiedExchangeCount ?? 0,
      requiredExchangeCount: requiredListings,
      verifiedExchanges,
      exchangeSymbols,
      category: fallbackClass.category,
      rejectionReasons: Array.from(new Set(rejectionReasons)),
      rejectionCodes: Array.from(new Set(rejectionCodes)),
      marketQuality: mq,
      evaluatedAt: startedAt,
    };
  };

  // =========================================================================
  // PROFILE A — MAJOR COINS WATCHLIST (exempt from small-cap mcap ceiling/floor)
  // =========================================================================
  let profileAEligibleCount = 0;
  let profileARejectedCount = 0;

  const cleanWatchlist = Array.from(
    new Set(sc.majorWatchlist.map((s) => s.toUpperCase().trim()).filter((s) => /^[A-Z0-9]{2,15}$/.test(s)))
  );

  if (profileAActive) {
    for (const symbol of cleanWatchlist) {
      const marketAsset = assetBySymbol.get(symbol) ?? null;
      const mcapRec = mcapIndex.bySymbol.get(symbol) ?? null;
      // Only enforce $5M volume floor when volume metadata is actually provided (or explicit override passed)
      const enforceVol = input.minVolume24hQuoteUsd !== undefined || (marketAsset?.volume24h ?? null) !== null;
      const descriptor = evaluateDescriptor({
        symbol,
        profile: 'MAJOR_COINS',
        marketAsset,
        mcapRec,
        mcapBand: null,
        applyVolumeFilter: enforceVol,
      });

      if (descriptor.eligible) {
        profileAEligibleCount += 1;
        eligibleMap.set(symbol, descriptor);
      } else {
        profileARejectedCount += 1;
        recordRejectionCodes(descriptor.rejectionCodes ?? []);
        rejectedMap.set(symbol, descriptor);
      }
    }
  }

  // Helper to evaluate a market-cap band profile cleanly
  const evaluateCapBandProfile = (params: {
    profile: 'MID_CAP' | 'MICRO_CAP' | 'SMALL_CAP_FUTURES';
    minUsd: number;
    maxUsd: number;
    applyVolumeFilter: boolean;
  }): ProfileTierSummary => {
    let unverifiedMcapCount = 0;
    let mcapEligibleCount = 0;
    let mappingEligibleCount = 0;
    let eligibleCount = 0;
    let rejectedCount = 0;

    for (const [symbol, mcapRec] of mcapIndex.bySymbol.entries()) {
      const marketAsset = assetBySymbol.get(symbol) ?? null;
      if (marketAsset?.excluded) continue;

      if (mcapRec.status !== 'VERIFIED' || mcapRec.marketCapUsd === null) {
        unverifiedMcapCount += 1;
        // Retain rejected collision/unverified items that have an active futures listing for operator visibility
        const mapping = mapByCanonical.get(symbol);
        if (mapping && mapping.verifiedExchangeCount > 0 && !rejectedMap.has(symbol)) {
          const desc = evaluateDescriptor({
            symbol,
            profile: params.profile,
            marketAsset,
            mcapRec,
            mcapBand: { minUsd: params.minUsd, maxUsd: params.maxUsd },
            applyVolumeFilter: params.applyVolumeFilter,
          });
          recordRejectionCodes(desc.rejectionCodes ?? []);
          rejectedMap.set(symbol, desc);
        }
        continue;
      }

      if (mcapRec.marketCapUsd < params.minUsd || mcapRec.marketCapUsd > params.maxUsd) {
        continue;
      }
      mcapEligibleCount += 1;

      const descriptor = evaluateDescriptor({
        symbol,
        profile: params.profile,
        marketAsset,
        mcapRec,
        mcapBand: { minUsd: params.minUsd, maxUsd: params.maxUsd },
        applyVolumeFilter: params.applyVolumeFilter,
      });

      if (descriptor.eligible) {
        mappingEligibleCount += 1;
        eligibleCount += 1;

        const existingEligible = eligibleMap.get(symbol);
        if (existingEligible) {
          if (!existingEligible.profiles.includes(params.profile)) {
            existingEligible.profiles.push(params.profile);
          }
        } else {
          eligibleMap.set(symbol, descriptor);
        }
      } else {
        rejectedCount += 1;
        recordRejectionCodes(descriptor.rejectionCodes ?? []);
        if (!rejectedMap.has(symbol) && (descriptor.verifiedExchangeCount > 0 || (descriptor.rejectionCodes ?? []).length > 0)) {
          rejectedMap.set(symbol, descriptor);
        }
      }
    }

    return {
      active: true,
      minMarketCapUsd: params.minUsd,
      maxMarketCapUsd: params.maxUsd,
      discoveredCount: input.discoveredAssets.length,
      unverifiedMcapCount,
      excludedCategoryCount: excludedAssets.length,
      mcapEligibleCount,
      mappingEligibleCount,
      eligibleCount,
      rejectedCount,
    };
  };

  // =========================================================================
  // LEGACY PROFILE B — SMALL_CAP_FUTURES (preserves exact existing behavior + volume filter only when passed)
  // =========================================================================
  let mcapEligibleCount = 0;
  let mappingEligibleCount = 0;
  let profileBEligibleCount = 0;
  let profileBRejectedCount = 0;

  if (legacySmallCapActive) {
    const legacySummary = evaluateCapBandProfile({
      profile: 'SMALL_CAP_FUTURES',
      minUsd: sc.minMarketCapUsd,
      maxUsd: sc.maxMarketCapUsd,
      applyVolumeFilter: input.minVolume24hQuoteUsd !== undefined,
    });
    mcapEligibleCount = legacySummary.mcapEligibleCount;
    mappingEligibleCount = legacySummary.mappingEligibleCount;
    profileBEligibleCount = legacySummary.eligibleCount;
    profileBRejectedCount = legacySummary.rejectedCount;
  }

  // =========================================================================
  // PROFILE B (SMART) — MID_CAP ($50M–$500M, enforces $5M 24h volume)
  // =========================================================================
  const profileMidCap: ProfileTierSummary = midCapActive
    ? evaluateCapBandProfile({
        profile: 'MID_CAP',
        minUsd: midMin,
        maxUsd: midMax,
        applyVolumeFilter: true,
      })
    : {
        active: false,
        minMarketCapUsd: midMin,
        maxMarketCapUsd: midMax,
        discoveredCount: 0,
        unverifiedMcapCount: 0,
        excludedCategoryCount: 0,
        mcapEligibleCount: 0,
        mappingEligibleCount: 0,
        eligibleCount: 0,
        rejectedCount: 0,
      };

  // =========================================================================
  // PROFILE C (SMART) — MICRO_CAP ($1M–$50M, enforces $5M 24h vol + strict wash/anomaly checks)
  // =========================================================================
  const profileMicroCap: ProfileTierSummary = microCapActive
    ? evaluateCapBandProfile({
        profile: 'MICRO_CAP',
        minUsd: microMin,
        maxUsd: microMax,
        applyVolumeFilter: true,
      })
    : {
        active: false,
        minMarketCapUsd: microMin,
        maxMarketCapUsd: microMax,
        discoveredCount: 0,
        unverifiedMcapCount: 0,
        excludedCategoryCount: 0,
        mcapEligibleCount: 0,
        mappingEligibleCount: 0,
        eligibleCount: 0,
        rejectedCount: 0,
      };

  // Rank eligible candidates transparently using multi-factor weights
  const allEligibleList = Array.from(eligibleMap.values());
  const rankingResult = rankCoinsDeterministically(
    allEligibleList
      .filter((d) => Boolean(d.marketQuality))
      .map((d) => ({
        canonicalAssetId: d.canonicalAssetId,
        profile: d.profiles[0],
        marketQuality: d.marketQuality!,
        absPriceChange24hPct: d.priceChange24hPct !== null ? Math.abs(d.priceChange24hPct) : null,
        nowMs,
      })),
    input.rankingWeights ?? DEFAULT_COIN_RANKING_WEIGHTS
  );
  const rankBySymbol = new Map(rankingResult.entries.map((r) => [r.canonicalAssetId, r]));
  for (const d of allEligibleList) {
    d.ranking = rankBySymbol.get(d.canonicalAssetId);
  }

  // Deterministic ordering inside each profile
  const watchlistRank = new Map(cleanWatchlist.map((sym, idx) => [sym, idx]));
  const sortNonMajor = (a: AutomatedCandidateDescriptor, b: AutomatedCandidateDescriptor) => {
    const scoreDiff = (b.ranking?.totalScore ?? 0) - (a.ranking?.totalScore ?? 0);
    if (Math.abs(scoreDiff) > 1e-6) return scoreDiff;
    const volDiff = (b.volume24hUsd ?? -1) - (a.volume24hUsd ?? -1);
    if (volDiff !== 0) return volDiff;
    return a.canonicalAssetId.localeCompare(b.canonicalAssetId);
  };

  // Build strictly disjoint per-profile queues (no duplicate assets across queues)
  // Precedence: MAJOR_COINS > MID_CAP > MICRO_CAP
  const assignedQueueAssets = new Set<string>();
  const majorQueue: AutomatedCandidateDescriptor[] = [];
  const midCapQueue: AutomatedCandidateDescriptor[] = [];
  const microCapQueue: AutomatedCandidateDescriptor[] = [];

  for (const d of allEligibleList
    .filter((c) => c.profiles.includes('MAJOR_COINS'))
    .sort((a, b) => (watchlistRank.get(a.canonicalAssetId) ?? 999) - (watchlistRank.get(b.canonicalAssetId) ?? 999))) {
    if (assignedQueueAssets.has(d.canonicalAssetId)) continue;
    assignedQueueAssets.add(d.canonicalAssetId);
    majorQueue.push(d);
  }

  for (const d of allEligibleList
    .filter((c) => c.profiles.includes('MID_CAP') && !assignedQueueAssets.has(c.canonicalAssetId))
    .sort(sortNonMajor)) {
    assignedQueueAssets.add(d.canonicalAssetId);
    midCapQueue.push(d);
  }

  for (const d of allEligibleList
    .filter(
      (c) =>
        (c.profiles.includes('MICRO_CAP') || c.profiles.includes('SMALL_CAP_FUTURES')) &&
        !assignedQueueAssets.has(c.canonicalAssetId)
    )
    .sort(sortNonMajor)) {
    assignedQueueAssets.add(d.canonicalAssetId);
    microCapQueue.push(d);
  }

  const profileQueues: ProfileQueues = {
    major: majorQueue,
    midCap: midCapQueue,
    microCap: microCapQueue,
  };
  const profileQueueCounts: ProfileQueueCounts = {
    major: majorQueue.length,
    midCap: midCapQueue.length,
    microCap: microCapQueue.length,
  };

  // Legacy-safe combined sorted list
  const allEligible = [...majorQueue, ...midCapQueue, ...microCapQueue];

  // Fair selection up to maxAssetsPerScan so Major cannot starve Mid-Cap or Micro-Cap when ALL is active
  let cappedEligible: AutomatedCandidateDescriptor[];
  if (sc.profile === 'ALL') {
    const pq = sc.profileQuotas ?? { major: 5, midCap: 7, microCap: 6 };
    const picked = new Set<string>();
    const selected: AutomatedCandidateDescriptor[] = [];
    const pickFrom = (arr: AutomatedCandidateDescriptor[], quota: number) => {
      let taken = 0;
      for (const item of arr) {
        if (taken >= quota || selected.length >= sc.maxAssetsPerScan) break;
        if (picked.has(item.canonicalAssetId)) continue;
        picked.add(item.canonicalAssetId);
        selected.push(item);
        taken += 1;
      }
    };
    const qMajor = Math.max(pq.major, 0);
    const qMid = Math.max(pq.midCap, 0);
    const qMicro = Math.max(pq.microCap, 0);
    pickFrom(majorQueue, qMajor);
    pickFrom(midCapQueue, qMid);
    pickFrom(microCapQueue, qMicro);
    // Redistribute any remaining capacity round-robin across non-empty queues with non-zero quota
    const activeQueues = [
      ...(qMajor > 0 ? [majorQueue] : []),
      ...(qMid > 0 ? [midCapQueue] : []),
      ...(qMicro > 0 ? [microCapQueue] : []),
    ];
    let idx = 0;
    while (selected.length < sc.maxAssetsPerScan && activeQueues.length > 0) {
      let progressed = false;
      for (const q of activeQueues) {
        if (idx < q.length && selected.length < sc.maxAssetsPerScan) {
          const item = q[idx];
          if (!picked.has(item.canonicalAssetId)) {
            picked.add(item.canonicalAssetId);
            selected.push(item);
          }
          progressed = true;
        }
      }
      if (!progressed) break;
      idx += 1;
    }
    cappedEligible = selected;
  } else {
    cappedEligible = allEligible.slice(0, sc.maxAssetsPerScan);
  }

  const rejectedList = Array.from(rejectedMap.values())
    .sort((a, b) => {
      const aMajor = a.profiles.includes('MAJOR_COINS');
      const bMajor = b.profiles.includes('MAJOR_COINS');
      if (aMajor !== bMajor) return aMajor ? -1 : 1;
      return b.verifiedExchangeCount - a.verifiedExchangeCount || (b.volume24hUsd ?? -1) - (a.volume24hUsd ?? -1);
    })
    .slice(0, 120);

  // Build top rejection reason summaries per profile for monitoring dashboard
  const buildTopRejections = (key: ScannerProfileKey): string[] => {
    const counts = new Map<string, number>();
    for (const r of rejectedMap.values()) {
      const matches =
        key === 'MAJOR_COINS'
          ? r.profiles.includes('MAJOR_COINS')
          : key === 'MID_CAP'
            ? r.profiles.includes('MID_CAP')
            : r.profiles.includes('MICRO_CAP') || r.profiles.includes('SMALL_CAP_FUTURES');
      if (!matches) continue;
      for (const code of r.rejectionCodes ?? []) {
        counts.set(code, (counts.get(code) ?? 0) + 1);
      }
      if ((r.rejectionCodes ?? []).length === 0 && r.rejectionReasons[0]) {
        const short = r.rejectionReasons[0].slice(0, 60);
        counts.set(short, (counts.get(short) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([k, v]) => `${k} (${v})`);
  };

  const profileTopRejections: Partial<Record<ScannerProfileKey, string[]>> = {
    MAJOR_COINS: buildTopRejections('MAJOR_COINS'),
    MID_CAP: buildTopRejections('MID_CAP'),
    MICRO_CAP: buildTopRejections('MICRO_CAP'),
  };

  const profileDiscoveryErrors: Partial<Record<ScannerProfileKey, string[]>> = {
    MAJOR_COINS: input.contractErrors
      ? Object.entries(input.contractErrors)
          .filter(([, e]) => Boolean(e))
          .map(([ex, e]) => `${ex.toUpperCase()}: ${e}`)
      : [],
    MID_CAP: input.discoveryError ? [`CoinGecko: ${input.discoveryError}`] : [],
    MICRO_CAP: input.discoveryError ? [`CoinGecko: ${input.discoveryError}`] : [],
  };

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
      active: legacySmallCapActive || midCapActive,
      discoveredCount: legacySmallCapActive || midCapActive ? input.discoveredAssets.length : 0,
      excludedCategoryCount: legacySmallCapActive || midCapActive ? excludedAssets.length : 0,
      mcapEligibleCount: legacySmallCapActive ? mcapEligibleCount : profileMidCap.mcapEligibleCount,
      mappingEligibleCount: legacySmallCapActive ? mappingEligibleCount : profileMidCap.mappingEligibleCount,
      eligibleCount: legacySmallCapActive ? profileBEligibleCount : profileMidCap.eligibleCount,
      rejectedCount: legacySmallCapActive ? profileBRejectedCount : profileMidCap.rejectedCount,
    },
    profileMidCap,
    profileMicroCap,
    profileQueues,
    profileQueueCounts,
    profileDiscoveryErrors,
    profileTopRejections,
    coingeckoPagesFetched: input.coingeckoPagesFetched,
    unverifiedMcapCount: mcapIndex.unverifiedCount,
    tickerCollisionCount: mcapIndex.collisionCount,
    rejectionCodeCounts,
    rankingWeights: rankingResult.weights,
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
  minVolume24hQuoteUsd?: number;
  minExchangeListings?: number;
  maxAssetsPerScan?: number;
  selectedExchanges?: ExchangeId[];
  rankingWeights?: Partial<CoinRankingWeights>;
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
  const needCoinGeckoPages = sc.profile === 'MAJOR_COINS' ? 1 : (sc.coingeckoPages ?? 6);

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
    minVolume24hQuoteUsd: overrides?.minVolume24hQuoteUsd,
    rankingWeights: overrides?.rankingWeights,
    coingeckoPagesFetched: discoveryRes.pagesFetched ?? needCoinGeckoPages,
  });

  discoveryHistory.unshift(result);
  if (discoveryHistory.length > MAX_DISCOVERY_HISTORY) {
    discoveryHistory.length = MAX_DISCOVERY_HISTORY;
  }

  return result;
}

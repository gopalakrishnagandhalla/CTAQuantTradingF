import type {
  DiscoveredAsset,
  MarketCapConfidence,
  MarketCapVerificationRecord,
  MarketCapVerificationStatus,
} from '../../src/types/market.ts';

export const MARKET_CAP_CACHE_TTL_MS = 120_000;
const MAJOR_HIGH_CONFIDENCE_IDS = new Set([
  'bitcoin',
  'ethereum',
  'binancecoin',
  'solana',
  'ripple',
  'cardano',
  'dogecoin',
  'tron',
  'avalanche-2',
  'chainlink',
  'polkadot',
  'litecoin',
  'sui',
  'toncoin',
]);

export interface NormalizedSymbolResult {
  normalized: string;
  multiplier: number;
  strippedPrefix: string | null;
}

/**
 * Normalizes cross-exchange perpetual base symbols (e.g. "1000PEPEUSDT", "kPEPE-USDT-SWAP", "PEPEUSDT")
 * to an uppercase base ticker while retaining any contract scale multiplier.
 */
export function normalizeAssetSymbol(rawSymbol: string): NormalizedSymbolResult {
  const clean = rawSymbol
    .toUpperCase()
    .trim()
    .replace(/[-_/]?(USDT|USDC|USD)[-_]?(SWAP|PERP|FUTURES)?$/i, '')
    .replace(/[-_](SWAP|PERP)$/i, '');

  const numPrefixMatch = clean.match(/^(1000000|100000|10000|1000|100)([A-Z0-9]{2,})$/);
  if (numPrefixMatch) {
    return {
      normalized: numPrefixMatch[2],
      multiplier: Number(numPrefixMatch[1]),
      strippedPrefix: numPrefixMatch[1],
    };
  }

  if (clean.startsWith('K') && clean.length >= 4 && /^(KPEPE|KSHIB|KFLOKI|KBONK|KLUNC|KNEIRO|KDOGS)$/.test(clean)) {
    return {
      normalized: clean.slice(1),
      multiplier: 1000,
      strippedPrefix: 'K',
    };
  }

  return { normalized: clean, multiplier: 1, strippedPrefix: null };
}

/**
 * Evaluates whether a numeric market cap is genuinely usable (strictly positive finite number).
 * Missing, null, NaN, negative, or zero market caps are NEVER treated as 0 — always UNVERIFIED.
 */
export function isValidVerifiedMarketCap(mcap: unknown): mcap is number {
  return typeof mcap === 'number' && Number.isFinite(mcap) && mcap > 0;
}

export interface VerifyMarketCapOptions {
  ttlMs?: number;
  nowMs?: number;
  /** Optional known provider asset ID preference (e.g. major coin disambiguation) */
  preferredIdsBySymbol?: Partial<Record<string, string>>;
}

/**
 * Builds deterministic market-cap verification records from raw discovered assets.
 * Detects ticker collisions (multiple distinct CoinGecko IDs sharing the same normalized symbol),
 * assigns source, timestamp, TTL, and confidence, and marks missing/invalid market caps UNVERIFIED.
 */
export function buildMarketCapVerificationIndex(
  assets: DiscoveredAsset[],
  options?: VerifyMarketCapOptions
): {
  bySymbol: Map<string, MarketCapVerificationRecord>;
  collisions: Array<{ symbol: string; candidateIds: string[]; resolvedId: string | null }>;
  unverifiedCount: number;
  collisionCount: number;
} {
  const ttlMs = options?.ttlMs ?? MARKET_CAP_CACHE_TTL_MS;
  const nowIso = new Date(options?.nowMs ?? Date.now()).toISOString();
  const preferred = options?.preferredIdsBySymbol ?? {
    BTC: 'bitcoin',
    ETH: 'ethereum',
    BNB: 'binancecoin',
    SOL: 'solana',
    XRP: 'ripple',
  };

  const groups = new Map<string, DiscoveredAsset[]>();
  for (const a of assets) {
    const sym = a.symbol.toUpperCase().trim();
    if (!sym) continue;
    const list = groups.get(sym);
    if (list) list.push(a);
    else groups.set(sym, [a]);
  }

  const bySymbol = new Map<string, MarketCapVerificationRecord>();
  const collisions: Array<{ symbol: string; candidateIds: string[]; resolvedId: string | null }> = [];
  let unverifiedCount = 0;
  let collisionCount = 0;

  for (const [symbol, rows] of groups.entries()) {
    // Deduplicate by provider ID
    const uniqueRows = Array.from(new Map(rows.map((r) => [r.id, r])).values());
    const validRows = uniqueRows.filter((r) => isValidVerifiedMarketCap(r.marketCap));
    const distinctIds = uniqueRows.map((r) => r.id);

    // Preferred explicit disambiguation (e.g. BTC -> bitcoin)
    const preferredId = preferred[symbol];
    const preferredMatch = preferredId ? uniqueRows.find((r) => r.id === preferredId) : undefined;

    if (uniqueRows.length > 1 && !preferredMatch) {
      collisionCount += 1;
      // Sort descending by verified market cap to compare dominance
      const ranked = [...validRows].sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0));
      const top = ranked[0];
      const runnerUp = ranked[1];

      // Only resolve automatically if top asset has >= 5x market cap of runner-up AND both have valid data;
      // otherwise mark COLLISION / UNVERIFIED so small-cap/mid-cap profiles fail closed!
      const clearDominant =
        top &&
        isValidVerifiedMarketCap(top.marketCap) &&
        (!runnerUp || (top.marketCap as number) >= (runnerUp.marketCap as number) * 5);

      if (clearDominant && top) {
        collisions.push({ symbol, candidateIds: distinctIds, resolvedId: top.id });
        bySymbol.set(symbol, {
          symbol,
          providerAssetId: top.id,
          assetName: top.name,
          marketCapUsd: top.marketCap,
          marketCapRank: top.marketCapRank,
          volume24hUsd: top.volume24h,
          chainPlatform: null,
          contractAddress: null,
          status: 'VERIFIED',
          confidence: 'MEDIUM',
          collisionDetected: true,
          collisionCandidates: distinctIds,
          source: top.source || 'CoinGecko Public API (/coins/markets)',
          fetchedAt: top.fetchedAt || nowIso,
          ttlMs,
          notes: [
            `Ticker collision detected across [${distinctIds.join(', ')}]; selected dominant asset "${top.id}" (>= 5x mcap ratio). Chain/contract verification unavailable from markets endpoint.`,
          ],
        });
      } else {
        collisions.push({ symbol, candidateIds: distinctIds, resolvedId: null });
        unverifiedCount += 1;
        const primary = uniqueRows[0];
        bySymbol.set(symbol, {
          symbol,
          providerAssetId: null,
          assetName: primary.name,
          marketCapUsd: null,
          marketCapRank: null,
          volume24hUsd: null,
          chainPlatform: null,
          contractAddress: null,
          status: 'COLLISION',
          confidence: 'UNVERIFIED',
          collisionDetected: true,
          collisionCandidates: distinctIds,
          source: primary.source || 'CoinGecko Public API (/coins/markets)',
          fetchedAt: primary.fetchedAt || nowIso,
          ttlMs,
          notes: [
            `Unresolved ticker collision for ${symbol} across [${distinctIds.join(', ')}]; excluded from market-cap-dependent profiles (fail closed).`,
          ],
        });
      }
      continue;
    }

    const chosen = preferredMatch ?? uniqueRows[0];
    const hasValidMcap = isValidVerifiedMarketCap(chosen.marketCap);
    let status: MarketCapVerificationStatus = hasValidMcap ? 'VERIFIED' : 'UNVERIFIED';
    let confidence: MarketCapConfidence = 'UNVERIFIED';
    const notes: string[] = [];

    if (!hasValidMcap) {
      unverifiedCount += 1;
      status = 'UNVERIFIED';
      confidence = 'UNVERIFIED';
      notes.push('Market cap missing, null, non-positive, or non-finite; marked UNVERIFIED (never coerced to 0).');
    } else if (MAJOR_HIGH_CONFIDENCE_IDS.has(chosen.id) || (chosen.marketCapRank !== null && chosen.marketCapRank <= 150)) {
      confidence = 'HIGH';
      notes.push('Verified market cap from top-ranked reputable market feed.');
    } else if (chosen.volume24h !== null && Number.isFinite(chosen.volume24h) && chosen.volume24h > 0) {
      confidence = 'MEDIUM';
      notes.push('Verified market cap with active reported 24h volume. On-chain contract identity unavailable from summary endpoint.');
    } else {
      confidence = 'LOW';
      notes.push('Market cap reported but 24h volume is missing or zero; treat with caution.');
    }

    bySymbol.set(symbol, {
      symbol,
      providerAssetId: chosen.id,
      assetName: chosen.name,
      marketCapUsd: hasValidMcap ? chosen.marketCap : null,
      marketCapRank: chosen.marketCapRank,
      volume24hUsd:
        typeof chosen.volume24h === 'number' && Number.isFinite(chosen.volume24h) && chosen.volume24h >= 0
          ? chosen.volume24h
          : null,
      chainPlatform: null,
      contractAddress: null,
      status,
      confidence,
      collisionDetected: uniqueRows.length > 1,
      collisionCandidates: uniqueRows.length > 1 ? distinctIds : [],
      source: chosen.source || 'CoinGecko Public API (/coins/markets)',
      fetchedAt: chosen.fetchedAt || nowIso,
      ttlMs,
      notes,
    });
  }

  return { bySymbol, collisions, unverifiedCount, collisionCount };
}

/**
 * Checks whether a verification record is strictly eligible for a market-cap band.
 * Missing/unverified/collision records always return eligible=false with explicit rejection code.
 */
export function checkMarketCapBandEligibility(
  record: MarketCapVerificationRecord | null,
  minUsd: number,
  maxUsd: number
): {
  eligible: boolean;
  code: 'OK' | 'MCAP_UNVERIFIED' | 'MCAP_TICKER_COLLISION' | 'MCAP_OUT_OF_RANGE';
  reason: string;
} {
  if (record?.status === 'COLLISION') {
    return {
      eligible: false,
      code: 'MCAP_TICKER_COLLISION',
      reason: record.notes[0] ?? 'Unresolved ticker collision; excluded from market-cap-dependent profile',
    };
  }
  if (!record || record.status === 'UNVERIFIED' || !isValidVerifiedMarketCap(record.marketCapUsd)) {
    return {
      eligible: false,
      code: 'MCAP_UNVERIFIED',
      reason: record?.notes[0] ?? 'Market cap unavailable or UNVERIFIED; excluded from market-cap-dependent profile',
    };
  }
  if (record.marketCapUsd < minUsd || record.marketCapUsd > maxUsd) {
    return {
      eligible: false,
      code: 'MCAP_OUT_OF_RANGE',
      reason: `Market cap $${Math.round(record.marketCapUsd).toLocaleString()} outside [$${Math.round(minUsd).toLocaleString()}, $${Math.round(maxUsd).toLocaleString()}]`,
    };
  }
  return {
    eligible: true,
    code: 'OK',
    reason: `Verified market cap $${Math.round(record.marketCapUsd).toLocaleString()} (${record.confidence})`,
  };
}

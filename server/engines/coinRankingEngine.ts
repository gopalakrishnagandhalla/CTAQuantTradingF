import type {
  CandidateProfileTag,
  CoinRankingEntry,
  CoinRankingFactorBreakdown,
  CoinRankingWeights,
  MarketQualityAssessment,
} from '../../src/types/market.ts';

export const DEFAULT_COIN_RANKING_WEIGHTS: CoinRankingWeights = {
  liquidity: 0.22,
  relativeVolume: 0.14,
  volatilitySuitability: 0.12,
  trendQuality: 0.14,
  structureQuality: 0.12,
  funding: 0.08,
  exchangeCoverage: 0.08,
  dataQuality: 0.10,
};

export interface CoinRankingInput {
  canonicalAssetId: string;
  profile: CandidateProfileTag;
  marketQuality: MarketQualityAssessment;
  /** Optional relative volume ratio (e.g. 1.35x trailing average) */
  relativeVolume?: number | null;
  /** Optional 24h absolute price move % (used to favor healthy trend volatility over flat or chaotic pumps) */
  absPriceChange24hPct?: number | null;
  /** Optional ADX or trend strength score (0–100) */
  trendStrengthScore?: number | null;
  /** Optional structure clarity score (0–100) */
  structureClarityScore?: number | null;
  nowMs?: number;
}

function normalizeWeights(weights: Partial<CoinRankingWeights> | undefined): CoinRankingWeights {
  const merged: CoinRankingWeights = {
    liquidity: Math.max(0, weights?.liquidity ?? DEFAULT_COIN_RANKING_WEIGHTS.liquidity),
    relativeVolume: Math.max(0, weights?.relativeVolume ?? DEFAULT_COIN_RANKING_WEIGHTS.relativeVolume),
    volatilitySuitability: Math.max(
      0,
      weights?.volatilitySuitability ?? DEFAULT_COIN_RANKING_WEIGHTS.volatilitySuitability
    ),
    trendQuality: Math.max(0, weights?.trendQuality ?? DEFAULT_COIN_RANKING_WEIGHTS.trendQuality),
    structureQuality: Math.max(0, weights?.structureQuality ?? DEFAULT_COIN_RANKING_WEIGHTS.structureQuality),
    funding: Math.max(0, weights?.funding ?? DEFAULT_COIN_RANKING_WEIGHTS.funding),
    exchangeCoverage: Math.max(0, weights?.exchangeCoverage ?? DEFAULT_COIN_RANKING_WEIGHTS.exchangeCoverage),
    dataQuality: Math.max(0, weights?.dataQuality ?? DEFAULT_COIN_RANKING_WEIGHTS.dataQuality),
  };

  // Prevent degenerate 100%-volume-only ranking by requiring positive sum across factors
  const sum = Object.values(merged).reduce((a, b) => a + b, 0);
  if (!Number.isFinite(sum) || sum <= 0) {
    return { ...DEFAULT_COIN_RANKING_WEIGHTS };
  }
  return {
    liquidity: merged.liquidity / sum,
    relativeVolume: merged.relativeVolume / sum,
    volatilitySuitability: merged.volatilitySuitability / sum,
    trendQuality: merged.trendQuality / sum,
    structureQuality: merged.structureQuality / sum,
    funding: merged.funding / sum,
    exchangeCoverage: merged.exchangeCoverage / sum,
    dataQuality: merged.dataQuality / sum,
  };
}

function scoreLiquidity(mq: MarketQualityAssessment): { score: number; detail: string } {
  const vol = mq.metrics.volume24hQuoteUsd;
  const spread = mq.metrics.spreadBps;
  const depth = mq.metrics.visibleDepthUsdt;
  let score = 0;

  if (vol !== null && vol > 0) {
    score += Math.min(50, Math.round(Math.log10(Math.max(vol / 1_000_000, 1)) * 18 + 14));
  }
  if (spread !== null) {
    score += Math.max(0, Math.round(25 * (1 - spread / 12)));
  } else {
    score += 12;
  }
  if (depth !== null) {
    score += Math.min(25, Math.round((depth / 50_000) * 25));
  } else {
    score += 12;
  }

  return {
    score: Math.max(0, Math.min(100, score)),
    detail: `24h Vol ${vol !== null ? `$${(vol / 1e6).toFixed(1)}M` : 'N/A'} · Spread ${spread !== null ? `${spread.toFixed(1)}bps` : 'pending'}`,
  };
}

function scoreVolatilitySuitability(absChg: number | null): { score: number; detail: string } {
  if (absChg === null || !Number.isFinite(absChg)) {
    return { score: 50, detail: 'Volatility neutral (24h change unavailable)' };
  }
  // Sweet spot: 1.5%–12% daily move. Dead (<0.5%) or chaotic (>40%) penalized.
  if (absChg >= 1.5 && absChg <= 12) {
    return { score: 92, detail: `Healthy swing volatility (${absChg.toFixed(1)}%)` };
  }
  if (absChg > 12 && absChg <= 25) {
    return { score: 70, detail: `Elevated volatility (${absChg.toFixed(1)}%)` };
  }
  if (absChg > 25 && absChg <= 50) {
    return { score: 40, detail: `High volatility caution (${absChg.toFixed(1)}%)` };
  }
  if (absChg > 50) {
    return { score: 15, detail: `Extreme dislocation risk (${absChg.toFixed(1)}%)` };
  }
  return { score: 45, detail: `Low/choppy range (${absChg.toFixed(1)}%)` };
}

function scoreFunding(adverseBps: number | null): { score: number; detail: string } {
  if (adverseBps === null || !Number.isFinite(adverseBps)) {
    return { score: 55, detail: 'Funding check pending live venue snapshot' };
  }
  const s = Math.max(0, Math.min(100, Math.round(100 - adverseBps * 12)));
  return { score: s, detail: `Adverse funding ${adverseBps.toFixed(2)} bps/interval` };
}

function scoreRelativeVolume(rvol: number | null): { score: number; detail: string } {
  if (rvol === null || !Number.isFinite(rvol) || rvol <= 0) {
    return { score: 50, detail: 'Relative volume pending candle analysis' };
  }
  if (rvol >= 1.0 && rvol <= 3.5) {
    return { score: 85, detail: `Healthy participation (${rvol.toFixed(2)}x)` };
  }
  if (rvol > 3.5 && rvol <= 8) {
    return { score: 65, detail: `Strong expansion (${rvol.toFixed(2)}x)` };
  }
  if (rvol > 8) {
    return { score: 35, detail: `Climax/spike volume caution (${rvol.toFixed(2)}x)` };
  }
  return { score: Math.max(20, Math.round(rvol * 55)), detail: `Below-average volume (${rvol.toFixed(2)}x)` };
}

/**
 * Ranks coins transparently using configurable multi-factor weights.
 * NEVER ranks purely on 24h gain or volume.
 * NEVER creates trading signals or bypasses mandatory Market Quality BLOCKED gates.
 */
export function rankCoinsDeterministically(
  items: CoinRankingInput[],
  rawWeights?: Partial<CoinRankingWeights>
): { weights: CoinRankingWeights; entries: CoinRankingEntry[] } {
  const weights = normalizeWeights(rawWeights);
  const nowIso = new Date().toISOString();

  const entries: CoinRankingEntry[] = items.map((item) => {
    const mq = item.marketQuality;
    const computedAt = new Date(item.nowMs ?? Date.now()).toISOString() || nowIso;

    const liq = scoreLiquidity(mq);
    const rv = scoreRelativeVolume(item.relativeVolume ?? null);
    const volSuit = scoreVolatilitySuitability(item.absPriceChange24hPct ?? null);
    const trendRaw =
      item.trendStrengthScore !== null && item.trendStrengthScore !== undefined && Number.isFinite(item.trendStrengthScore)
        ? Math.max(0, Math.min(100, item.trendStrengthScore))
        : 50;
    const structRaw =
      item.structureClarityScore !== null &&
      item.structureClarityScore !== undefined &&
      Number.isFinite(item.structureClarityScore)
        ? Math.max(0, Math.min(100, item.structureClarityScore))
        : 50;
    const fund = scoreFunding(mq.metrics.adverseFundingBps);
    const exchRaw = Math.min(100, mq.metrics.verifiedExchangeCount * 25);
    const dqRaw = mq.mandatoryBlocked ? Math.min(mq.qualityScore, 40) : mq.qualityScore;

    const factorRows: Array<{
      key: keyof CoinRankingWeights;
      label: string;
      rawScore: number;
      detail: string;
    }> = [
      { key: 'liquidity', label: 'Liquidity & Spread', rawScore: liq.score, detail: liq.detail },
      { key: 'relativeVolume', label: 'Relative Volume', rawScore: rv.score, detail: rv.detail },
      {
        key: 'volatilitySuitability',
        label: 'Volatility Suitability',
        rawScore: volSuit.score,
        detail: volSuit.detail,
      },
      {
        key: 'trendQuality',
        label: 'Trend Quality',
        rawScore: trendRaw,
        detail: item.trendStrengthScore != null ? `Trend score ${trendRaw.toFixed(0)}/100` : 'Neutral (pre-candle)',
      },
      {
        key: 'structureQuality',
        label: 'Structure Quality',
        rawScore: structRaw,
        detail:
          item.structureClarityScore != null ? `Structure score ${structRaw.toFixed(0)}/100` : 'Neutral (pre-candle)',
      },
      { key: 'funding', label: 'Funding Health', rawScore: fund.score, detail: fund.detail },
      {
        key: 'exchangeCoverage',
        label: 'Exchange Coverage',
        rawScore: exchRaw,
        detail: `${mq.metrics.verifiedExchangeCount} verified exchanges`,
      },
      {
        key: 'dataQuality',
        label: 'Data & Quality Integrity',
        rawScore: dqRaw,
        detail: `Quality ${mq.status} (${mq.qualityScore}/100)`,
      },
    ];

    const breakdown: CoinRankingFactorBreakdown[] = factorRows.map((row) => ({
      key: row.key,
      label: row.label,
      rawScore: row.rawScore,
      weight: weights[row.key],
      weightedContribution: Number((row.rawScore * weights[row.key]).toFixed(2)),
      detail: row.detail,
    }));

    const totalScore = Number(
      breakdown.reduce((acc, b) => acc + b.weightedContribution, 0).toFixed(2)
    );
    const eligibleForPipeline = !mq.mandatoryBlocked && mq.status !== 'BLOCKED';

    const topFactors = [...breakdown]
      .sort((a, b) => b.weightedContribution - a.weightedContribution)
      .slice(0, 2)
      .map((f) => `${f.label} (${f.rawScore})`)
      .join(', ');

    const rankingReason = eligibleForPipeline
      ? `Balanced score ${totalScore.toFixed(1)}/100 driven by ${topFactors}`
      : `BLOCKED (non-overrideable): ${mq.rejectionCodes.join(', ') || 'Mandatory quality gate failed'}`;

    return {
      rank: 0,
      canonicalAssetId: item.canonicalAssetId,
      profile: item.profile,
      totalScore,
      eligibleForPipeline,
      marketQualityStatus: mq.status,
      rankingReason,
      breakdown,
      computedAt,
      signal_approved: false,
      execution_enabled: false,
    };
  });

  // Sort eligible items strictly above BLOCKED items, then by totalScore descending, then symbol
  entries.sort((a, b) => {
    if (a.eligibleForPipeline !== b.eligibleForPipeline) {
      return a.eligibleForPipeline ? -1 : 1;
    }
    const diff = b.totalScore - a.totalScore;
    if (Math.abs(diff) > 1e-6) return diff;
    return a.canonicalAssetId.localeCompare(b.canonicalAssetId);
  });

  entries.forEach((e, idx) => {
    e.rank = idx + 1;
  });

  return { weights, entries };
}

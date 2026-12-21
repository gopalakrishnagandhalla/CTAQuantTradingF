import type {
  CheckStatus,
  CorrelationFilterResult,
  OhlcvCandle,
  PublishedResearchSignal,
} from '../../src/types/market.ts';

export const DEFAULT_MAX_CORRELATION_THRESHOLD = 0.8;
export const DEFAULT_CORRELATION_LOOKBACK_BARS = 48;
export const DEFAULT_FALLBACK_SAME_DIR_CAP = 2;

export interface EvaluateCorrelationInput {
  candidateAsset: string;
  candidateDirection?: 'LONG' | 'SHORT';
  candidateCandles: OhlcvCandle[];
  activeSignals: PublishedResearchSignal[];
  activeAssetCandles: Map<string, OhlcvCandle[]>;
  maxCorrelationThreshold?: number;
  lookbackBars?: number;
  minOverlapBars?: number;
  /** Conservative cap on unverified same-direction active positions when correlation data is unavailable */
  maxUnverifiedSameDirectionPositions?: number;
  /** Optional max age (ms) for the latest closed candle when evaluating live freshness */
  maxStaleMs?: number;
  nowMs?: number;
}

/**
 * Computes Pearson correlation between two aligned equal-length return series.
 * Returns null if insufficient variance or sample length.
 */
export function computePearsonCorrelation(xs: number[], ys: number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 10) return null;

  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i += 1) {
    sumX += xs[i];
    sumY += ys[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;

  let num = 0;
  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }

  const denom = Math.sqrt(varX * varY);
  if (!Number.isFinite(denom) || denom <= 1e-12) return null;
  return Number((num / denom).toFixed(4));
}

function buildCloseReturnMap(
  candles: OhlcvCandle[],
  lookbackBars: number
): { returns: Map<number, number>; latestCloseTime: number | null } {
  const closed = candles
    .filter((c) => c.isClosed && Number.isFinite(c.close) && c.close > 0 && Number.isFinite(c.openTime))
    .sort((a, b) => a.openTime - b.openTime)
    .slice(-(lookbackBars + 1));

  const retMap = new Map<number, number>();
  for (let i = 1; i < closed.length; i += 1) {
    const prev = closed[i - 1].close;
    const curr = closed[i].close;
    const r = Math.log(curr / prev);
    if (Number.isFinite(r)) {
      retMap.set(closed[i].openTime, r);
    }
  }
  const latestCloseTime = closed.length > 0 ? closed[closed.length - 1].closeTime : null;
  return { returns: retMap, latestCloseTime };
}

/**
 * Evaluates rolling log-return correlation and directional concentration between a candidate
 * asset and currently active published signals. Missing, stale, or insufficient overlapping
 * observations are NEVER treated as proof of independence — a conservative fallback
 * concentration cap applies whenever same-direction correlation cannot be verified.
 */
export function evaluatePortfolioCorrelation(
  input: EvaluateCorrelationInput
): CorrelationFilterResult {
  const nowMs = input.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const maxCorr = input.maxCorrelationThreshold ?? DEFAULT_MAX_CORRELATION_THRESHOLD;
  const lookbackBars = input.lookbackBars ?? DEFAULT_CORRELATION_LOOKBACK_BARS;
  const minOverlapBars = input.minOverlapBars ?? 15;
  const fallbackCap = input.maxUnverifiedSameDirectionPositions ?? DEFAULT_FALLBACK_SAME_DIR_CAP;
  const maxStaleMs = input.maxStaleMs;

  const uniqueActive = Array.from(
    new Map(
      input.activeSignals
        .filter((s) => s.canonicalAssetId.toUpperCase() !== input.candidateAsset.toUpperCase())
        .map((s) => [s.canonicalAssetId.toUpperCase(), s])
    ).values()
  );

  if (uniqueActive.length === 0) {
    return {
      allowed: true,
      status: 'PASS',
      correlationStatus: 'VERIFIED',
      candidateAsset: input.candidateAsset,
      candidateDirection: input.candidateDirection,
      maxCorrelationThreshold: maxCorr,
      highestAbsCorrelation: null,
      correlatedWithAsset: null,
      lookbackBars,
      sameDirectionCount: 0,
      oppositeDirectionCount: 0,
      insufficientDataPairs: 0,
      staleDataPairs: 0,
      fallbackConcentrationCap: fallbackCap,
      fallbackTriggered: false,
      pairsEvaluated: [],
      reasons: ['No other active signals open; correlation filter passed'],
      evaluatedAt,
    };
  }

  const candData = buildCloseReturnMap(input.candidateCandles, lookbackBars);
  const candStale =
    maxStaleMs !== undefined &&
    (candData.latestCloseTime === null || nowMs - candData.latestCloseTime > maxStaleMs);

  const pairsEvaluated: CorrelationFilterResult['pairsEvaluated'] = [];
  let highestAbs: number | null = null;
  let correlatedWith: string | null = null;
  let insufficientDataPairs = 0;
  let staleDataPairs = 0;
  let unverifiedSameDirCount = 0;
  let sameDirectionCount = 0;
  let oppositeDirectionCount = 0;
  const reasons: string[] = [];

  for (const sig of uniqueActive) {
    const asset = sig.canonicalAssetId.toUpperCase();
    const sameDir = !input.candidateDirection || sig.direction === input.candidateDirection;
    if (sameDir) sameDirectionCount += 1;
    else oppositeDirectionCount += 1;

    const otherCandles = input.activeAssetCandles.get(asset);
    if (!otherCandles || otherCandles.length < minOverlapBars + 1) {
      insufficientDataPairs += 1;
      if (sameDir) unverifiedSameDirCount += 1;
      pairsEvaluated.push({
        activeAsset: asset,
        activeDirection: sig.direction,
        overlapBars: 0,
        correlation: null,
        exceedsThreshold: false,
        dataStatus: 'MISSING_CANDLES',
      });
      continue;
    }

    const otherData = buildCloseReturnMap(otherCandles, lookbackBars);
    const otherStale =
      maxStaleMs !== undefined &&
      (otherData.latestCloseTime === null || nowMs - otherData.latestCloseTime > maxStaleMs);

    if (candStale || otherStale) {
      staleDataPairs += 1;
      if (sameDir) unverifiedSameDirCount += 1;
      pairsEvaluated.push({
        activeAsset: asset,
        activeDirection: sig.direction,
        overlapBars: 0,
        correlation: null,
        exceedsThreshold: false,
        dataStatus: 'STALE_CANDLES',
      });
      continue;
    }

    const xs: number[] = [];
    const ys: number[] = [];
    for (const [ts, r] of candData.returns.entries()) {
      const or = otherData.returns.get(ts);
      if (or !== undefined) {
        xs.push(r);
        ys.push(or);
      }
    }

    if (xs.length < minOverlapBars) {
      insufficientDataPairs += 1;
      if (sameDir) unverifiedSameDirCount += 1;
      pairsEvaluated.push({
        activeAsset: asset,
        activeDirection: sig.direction,
        overlapBars: xs.length,
        correlation: null,
        exceedsThreshold: false,
        dataStatus: 'INSUFFICIENT_OVERLAP',
      });
      continue;
    }

    const corr = computePearsonCorrelation(xs, ys);
    if (corr === null) {
      insufficientDataPairs += 1;
      if (sameDir) unverifiedSameDirCount += 1;
      pairsEvaluated.push({
        activeAsset: asset,
        activeDirection: sig.direction,
        overlapBars: xs.length,
        correlation: null,
        exceedsThreshold: false,
        dataStatus: 'INSUFFICIENT_OVERLAP',
      });
      continue;
    }

    // Opposite-direction high positive correlation acts as a partial hedge; same-direction stacks risk
    const exceeds = sameDir && Math.abs(corr) >= maxCorr;

    pairsEvaluated.push({
      activeAsset: asset,
      activeDirection: sig.direction,
      overlapBars: xs.length,
      correlation: corr,
      exceedsThreshold: exceeds,
      dataStatus: 'VERIFIED',
    });

    if (highestAbs === null || Math.abs(corr) > highestAbs) {
      highestAbs = Math.abs(corr);
      correlatedWith = asset;
    }

    if (exceeds) {
      reasons.push(
        `${input.candidateAsset} correlation (${corr.toFixed(2)}) with active ${sig.direction} ${asset} >= threshold ${maxCorr.toFixed(2)}`
      );
    }
  }

  const verifiedCount = pairsEvaluated.filter((p) => p.dataStatus === 'VERIFIED').length;
  const correlationStatus: CorrelationFilterResult['correlationStatus'] =
    verifiedCount === pairsEvaluated.length
      ? 'VERIFIED'
      : verifiedCount === 0
        ? 'UNAVAILABLE'
        : 'PARTIAL';

  // Fail-safe: missing/stale/insufficient correlation is NEVER treated as independent
  const fallbackTriggered = unverifiedSameDirCount > 0 && sameDirectionCount >= fallbackCap;
  if (fallbackTriggered) {
    reasons.push(
      `Correlation data unavailable/stale for ${unverifiedSameDirCount} active same-direction position(s); conservative fallback cap (${fallbackCap}) reached (active same-direction=${sameDirectionCount}).`
    );
  } else if (insufficientDataPairs > 0 || staleDataPairs > 0) {
    reasons.push(
      `Correlation status ${correlationStatus}: ${insufficientDataPairs} insufficient-overlap and ${staleDataPairs} stale pair(s) (never treated as uncorrelated).`
    );
  }

  const blockedByCorr = pairsEvaluated.some((p) => p.exceedsThreshold);
  const blocked = blockedByCorr || fallbackTriggered;
  const status: CheckStatus = blocked
    ? fallbackTriggered && !blockedByCorr
      ? 'BLOCKED'
      : 'FAIL'
    : 'PASS';

  return {
    allowed: !blocked,
    status,
    correlationStatus,
    candidateAsset: input.candidateAsset,
    candidateDirection: input.candidateDirection,
    maxCorrelationThreshold: maxCorr,
    highestAbsCorrelation: highestAbs !== null ? Number(highestAbs.toFixed(4)) : null,
    correlatedWithAsset: correlatedWith,
    lookbackBars,
    sameDirectionCount,
    oppositeDirectionCount,
    insufficientDataPairs,
    staleDataPairs,
    fallbackConcentrationCap: fallbackCap,
    fallbackTriggered,
    pairsEvaluated,
    reasons:
      reasons.length > 0
        ? reasons
        : ['Rolling return correlation within portfolio diversification limit'],
    evaluatedAt,
  };
}

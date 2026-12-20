import type {
  CorrelationFilterResult,
  OhlcvCandle,
  PublishedResearchSignal,
} from '../../src/types/market.ts';

export const DEFAULT_MAX_CORRELATION_THRESHOLD = 0.8;
export const DEFAULT_CORRELATION_LOOKBACK_BARS = 48;

export interface EvaluateCorrelationInput {
  candidateAsset: string;
  candidateCandles: OhlcvCandle[];
  activeSignals: PublishedResearchSignal[];
  activeAssetCandles: Map<string, OhlcvCandle[]>;
  maxCorrelationThreshold?: number;
  lookbackBars?: number;
  minOverlapBars?: number;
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

function buildCloseReturnMap(candles: OhlcvCandle[], lookbackBars: number): Map<number, number> {
  const closed = candles
    .filter((c) => c.isClosed && Number.isFinite(c.close) && c.close > 0)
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
  return retMap;
}

/**
 * Evaluates rolling return correlation between a candidate asset and currently active published signals
 * to prevent stacked correlated exposure across crypto majors/alts.
 */
export function evaluatePortfolioCorrelation(
  input: EvaluateCorrelationInput
): CorrelationFilterResult {
  const evaluatedAt = new Date(input.nowMs ?? Date.now()).toISOString();
  const maxCorr = input.maxCorrelationThreshold ?? DEFAULT_MAX_CORRELATION_THRESHOLD;
  const lookbackBars = input.lookbackBars ?? DEFAULT_CORRELATION_LOOKBACK_BARS;
  const minOverlapBars = input.minOverlapBars ?? 15;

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
      candidateAsset: input.candidateAsset,
      maxCorrelationThreshold: maxCorr,
      highestAbsCorrelation: null,
      correlatedWithAsset: null,
      lookbackBars,
      pairsEvaluated: [],
      reasons: ['No other active signals open; correlation filter passed'],
      evaluatedAt,
    };
  }

  const candReturns = buildCloseReturnMap(input.candidateCandles, lookbackBars);
  const pairsEvaluated: CorrelationFilterResult['pairsEvaluated'] = [];
  let highestAbs: number | null = null;
  let correlatedWith: string | null = null;
  const reasons: string[] = [];

  for (const sig of uniqueActive) {
    const asset = sig.canonicalAssetId.toUpperCase();
    const otherCandles = input.activeAssetCandles.get(asset);
    if (!otherCandles || otherCandles.length < minOverlapBars + 1) {
      pairsEvaluated.push({
        activeAsset: asset,
        activeDirection: sig.direction,
        overlapBars: 0,
        correlation: null,
        exceedsThreshold: false,
      });
      continue;
    }

    const otherReturns = buildCloseReturnMap(otherCandles, lookbackBars);
    const xs: number[] = [];
    const ys: number[] = [];
    for (const [ts, r] of candReturns.entries()) {
      const or = otherReturns.get(ts);
      if (or !== undefined) {
        xs.push(r);
        ys.push(or);
      }
    }

    const corr = xs.length >= minOverlapBars ? computePearsonCorrelation(xs, ys) : null;
    const exceeds = corr !== null && Math.abs(corr) >= maxCorr;

    pairsEvaluated.push({
      activeAsset: asset,
      activeDirection: sig.direction,
      overlapBars: xs.length,
      correlation: corr,
      exceedsThreshold: exceeds,
    });

    if (corr !== null && (highestAbs === null || Math.abs(corr) > highestAbs)) {
      highestAbs = Math.abs(corr);
      correlatedWith = asset;
    }

    if (exceeds) {
      reasons.push(
        `${input.candidateAsset} correlation (${corr?.toFixed(2)}) with active ${sig.direction} ${asset} >= threshold ${maxCorr.toFixed(2)}`
      );
    }
  }

  const blocked = pairsEvaluated.some((p) => p.exceedsThreshold);
  return {
    allowed: !blocked,
    status: blocked ? 'FAIL' : 'PASS',
    candidateAsset: input.candidateAsset,
    maxCorrelationThreshold: maxCorr,
    highestAbsCorrelation: highestAbs !== null ? Number(highestAbs.toFixed(4)) : null,
    correlatedWithAsset: correlatedWith,
    lookbackBars,
    pairsEvaluated,
    reasons:
      reasons.length > 0
        ? reasons
        : ['Rolling return correlation within portfolio diversification limit'],
    evaluatedAt,
  };
}

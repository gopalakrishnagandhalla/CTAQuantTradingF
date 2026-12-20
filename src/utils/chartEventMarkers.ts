import type { OhlcvCandle } from '../types/market.ts';

export type VolatilityEventKind = 'VOL_SHOCK' | 'VOL_EXPANSION' | 'VOL_SQUEEZE';
export type VolumeSpikeKind = 'VOL_SPIKE_EXTREME' | 'VOL_SPIKE_HIGH';
export type StdDevExpansionKind = 'STDDEV_EXPANSION_3SIG' | 'STDDEV_EXPANSION_2SIG';

export interface VolatilityEventMarker {
  index: number;
  openTime: number;
  kind: VolatilityEventKind;
  trueRange: number;
  baselineAtr: number;
  trAtrRatio: number;
  atrPct: number;
  isProvisional: boolean;
}

export interface StdDevExpansionMarker {
  index: number;
  openTime: number;
  kind: StdDevExpansionKind;
  direction: 'UP' | 'DOWN';
  returnPct: number;
  baselineMeanReturnPct: number;
  baselineStdDevPct: number;
  zScore: number;
  isProvisional: boolean;
}

export interface VolumeSpikeMarker {
  index: number;
  openTime: number;
  kind: VolumeSpikeKind;
  volume: number;
  baselineAvgVolume: number;
  relativeVolume: number;
  bullish: boolean;
  isProvisional: boolean;
}

export interface ChartEventMarkerSummary {
  volatilityMarkers: VolatilityEventMarker[];
  stdDevMarkers: StdDevExpansionMarker[];
  volumeSpikes: VolumeSpikeMarker[];
  byIndexVolatility: Map<number, VolatilityEventMarker>;
  byIndexStdDev: Map<number, StdDevExpansionMarker>;
  byIndexVolume: Map<number, VolumeSpikeMarker>;
  byIndexRelVolume: Map<number, number>;
  byIndexTrAtrRatio: Map<number, number>;
  byIndexZScore: Map<number, number>;
  currentAtr: number | null;
  currentAtrPct: number | null;
  upperVolThresholdPrice: number | null;
  lowerVolThresholdPrice: number | null;
  currentReturnStdDevPct: number | null;
  upper2SigmaPrice: number | null;
  lower2SigmaPrice: number | null;
  upper3SigmaPrice: number | null;
  lower3SigmaPrice: number | null;
  currentAvgVolume: number | null;
  volumeSpikeThreshold: number | null;
  volatilityThresholdMultiplier: number;
  stdDev2SigMultiplier: number;
  stdDev3SigMultiplier: number;
  volumeHighMultiplier: number;
  volumeExtremeMultiplier: number;
  shockCount: number;
  expansionCount: number;
  squeezeCount: number;
  stdDev2SigCount: number;
  stdDev3SigCount: number;
  highSpikeCount: number;
  extremeSpikeCount: number;
}

export interface ChartEventMarkerConfig {
  atrLookback?: number;
  stdDevLookback?: number;
  volumeLookback?: number;
  squeezeLookback?: number;
  expansionMultiplier?: number;
  shockMultiplier?: number;
  stdDev2SigMultiplier?: number;
  stdDev3SigMultiplier?: number;
  squeezePercentile?: number;
  volumeHighMultiplier?: number;
  volumeExtremeMultiplier?: number;
}

const DEFAULT_CONFIG: Required<ChartEventMarkerConfig> = {
  atrLookback: 14,
  stdDevLookback: 20,
  volumeLookback: 20,
  squeezeLookback: 40,
  expansionMultiplier: 1.8,
  shockMultiplier: 2.5,
  stdDev2SigMultiplier: 2.0,
  stdDev3SigMultiplier: 3.0,
  squeezePercentile: 0.2,
  volumeHighMultiplier: 2.0,
  volumeExtremeMultiplier: 3.0,
};

function computeTrueRange(candle: OhlcvCandle, prevClose: number | null): number {
  const hl = Math.max(0, candle.high - candle.low);
  if (prevClose === null || !Number.isFinite(prevClose) || prevClose <= 0) {
    return hl;
  }
  return Math.max(hl, Math.abs(candle.high - prevClose), Math.abs(candle.low - prevClose));
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

function sampleStdDev(values: number[], avg: number): number | null {
  if (values.length < 2) return null;
  let sumSq = 0;
  for (const v of values) {
    const diff = v - avg;
    sumSq += diff * diff;
  }
  const variance = sumSq / (values.length - 1);
  return variance >= 0 ? Math.sqrt(variance) : null;
}

/**
 * Computes automated volatility threshold markers (ATR + return standard deviation σ)
 * and volume spike indicators purely from historical OHLCV candles using strictly PRIOR
 * rolling baselines (zero look-ahead bias — the current candle never inflates its own threshold).
 */
export function detectChartEventMarkers(
  candles: OhlcvCandle[],
  config?: ChartEventMarkerConfig
): ChartEventMarkerSummary {
  const cfg: Required<ChartEventMarkerConfig> = {
    ...DEFAULT_CONFIG,
    ...(config ?? {}),
  };

  const volatilityMarkers: VolatilityEventMarker[] = [];
  const stdDevMarkers: StdDevExpansionMarker[] = [];
  const volumeSpikes: VolumeSpikeMarker[] = [];
  const byIndexVolatility = new Map<number, VolatilityEventMarker>();
  const byIndexStdDev = new Map<number, StdDevExpansionMarker>();
  const byIndexVolume = new Map<number, VolumeSpikeMarker>();
  const byIndexRelVolume = new Map<number, number>();
  const byIndexTrAtrRatio = new Map<number, number>();
  const byIndexZScore = new Map<number, number>();

  const trs: number[] = [];
  const atrPcts: number[] = [];
  const returnsPct: Array<number | null> = [];
  let lastSqueezeIndex = -999;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (!c || !Number.isFinite(c.open) || !Number.isFinite(c.high) || !Number.isFinite(c.low) || !Number.isFinite(c.close)) {
      trs.push(0);
      atrPcts.push(0);
      returnsPct.push(null);
      continue;
    }

    const prevClose = i > 0 && Number.isFinite(candles[i - 1].close) ? candles[i - 1].close : null;
    const retPct =
      prevClose !== null && prevClose > 0 && Number.isFinite(c.close)
        ? ((c.close - prevClose) / prevClose) * 100
        : null;
    returnsPct.push(retPct);
    const tr = computeTrueRange(c, prevClose);
    trs.push(tr);

    // Strictly prior rolling ATR baseline (bars i-atrLookback .. i-1)
    const atrWindowStart = Math.max(0, i - cfg.atrLookback);
    const priorTrs = trs.slice(atrWindowStart, i).filter((v) => Number.isFinite(v) && v >= 0);
    const baselineAtr = priorTrs.length >= Math.min(5, cfg.atrLookback) ? mean(priorTrs) : null;
    const atrPct = baselineAtr !== null && c.close > 0 ? (baselineAtr / c.close) * 100 : 0;
    atrPcts.push(atrPct);

    if (baselineAtr !== null && baselineAtr > 0) {
      const ratio = tr / baselineAtr;
      byIndexTrAtrRatio.set(i, ratio);

      if (ratio >= cfg.shockMultiplier) {
        const marker: VolatilityEventMarker = {
          index: i,
          openTime: c.openTime,
          kind: 'VOL_SHOCK',
          trueRange: tr,
          baselineAtr,
          trAtrRatio: ratio,
          atrPct,
          isProvisional: !c.isClosed,
        };
        volatilityMarkers.push(marker);
        byIndexVolatility.set(i, marker);
      } else if (ratio >= cfg.expansionMultiplier) {
        const marker: VolatilityEventMarker = {
          index: i,
          openTime: c.openTime,
          kind: 'VOL_EXPANSION',
          trueRange: tr,
          baselineAtr,
          trAtrRatio: ratio,
          atrPct,
          isProvisional: !c.isClosed,
        };
        volatilityMarkers.push(marker);
        byIndexVolatility.set(i, marker);
      } else if (c.isClosed && i >= cfg.atrLookback + 10 && i - lastSqueezeIndex >= 4) {
        // Volatility squeeze onset: rolling ATR% drops into bottom percentile of strictly prior bars
        const sqStart = Math.max(cfg.atrLookback, i - cfg.squeezeLookback);
        const priorAtrPcts = atrPcts.slice(sqStart, i).filter((v) => Number.isFinite(v) && v > 0);
        if (priorAtrPcts.length >= 15) {
          const thresholdPct = percentile(priorAtrPcts, cfg.squeezePercentile);
          if (thresholdPct !== null && atrPct > 0 && atrPct <= thresholdPct && ratio <= 0.75) {
            const marker: VolatilityEventMarker = {
              index: i,
              openTime: c.openTime,
              kind: 'VOL_SQUEEZE',
              trueRange: tr,
              baselineAtr,
              trAtrRatio: ratio,
              atrPct,
              isProvisional: false,
            };
            volatilityMarkers.push(marker);
            byIndexVolatility.set(i, marker);
            lastSqueezeIndex = i;
          }
        }
      }
    }

    // Strictly prior rolling close-to-close return standard deviation (z-score)
    if (retPct !== null && Number.isFinite(retPct)) {
      const sdStart = Math.max(0, i - cfg.stdDevLookback);
      const priorRets = returnsPct
        .slice(sdStart, i)
        .filter((v): v is number => v !== null && Number.isFinite(v));
      if (priorRets.length >= Math.min(8, cfg.stdDevLookback)) {
        const mu = mean(priorRets);
        const sigma = mu !== null ? sampleStdDev(priorRets, mu) : null;
        if (mu !== null && sigma !== null && sigma > 1e-8) {
          const z = (retPct - mu) / sigma;
          byIndexZScore.set(i, z);
          const absZ = Math.abs(z);
          if (absZ >= cfg.stdDev3SigMultiplier) {
            const sdMarker: StdDevExpansionMarker = {
              index: i,
              openTime: c.openTime,
              kind: 'STDDEV_EXPANSION_3SIG',
              direction: z >= 0 ? 'UP' : 'DOWN',
              returnPct: retPct,
              baselineMeanReturnPct: mu,
              baselineStdDevPct: sigma,
              zScore: z,
              isProvisional: !c.isClosed,
            };
            stdDevMarkers.push(sdMarker);
            byIndexStdDev.set(i, sdMarker);
          } else if (absZ >= cfg.stdDev2SigMultiplier) {
            const sdMarker: StdDevExpansionMarker = {
              index: i,
              openTime: c.openTime,
              kind: 'STDDEV_EXPANSION_2SIG',
              direction: z >= 0 ? 'UP' : 'DOWN',
              returnPct: retPct,
              baselineMeanReturnPct: mu,
              baselineStdDevPct: sigma,
              zScore: z,
              isProvisional: !c.isClosed,
            };
            stdDevMarkers.push(sdMarker);
            byIndexStdDev.set(i, sdMarker);
          }
        }
      }
    }

    // Strictly prior rolling volume baseline (bars i-volumeLookback .. i-1)
    const volWindowStart = Math.max(0, i - cfg.volumeLookback);
    const priorVols = candles
      .slice(volWindowStart, i)
      .map((bar) => bar.volume)
      .filter((v) => Number.isFinite(v) && v >= 0);

    if (priorVols.length >= Math.min(8, cfg.volumeLookback) && Number.isFinite(c.volume) && c.volume >= 0) {
      const avgVol = mean(priorVols);
      if (avgVol !== null && avgVol > 0) {
        const relVol = c.volume / avgVol;
        byIndexRelVolume.set(i, relVol);

        if (relVol >= cfg.volumeExtremeMultiplier) {
          const spike: VolumeSpikeMarker = {
            index: i,
            openTime: c.openTime,
            kind: 'VOL_SPIKE_EXTREME',
            volume: c.volume,
            baselineAvgVolume: avgVol,
            relativeVolume: relVol,
            bullish: c.close >= c.open,
            isProvisional: !c.isClosed,
          };
          volumeSpikes.push(spike);
          byIndexVolume.set(i, spike);
        } else if (relVol >= cfg.volumeHighMultiplier) {
          const spike: VolumeSpikeMarker = {
            index: i,
            openTime: c.openTime,
            kind: 'VOL_SPIKE_HIGH',
            volume: c.volume,
            baselineAvgVolume: avgVol,
            relativeVolume: relVol,
            bullish: c.close >= c.open,
            isProvisional: !c.isClosed,
          };
          volumeSpikes.push(spike);
          byIndexVolume.set(i, spike);
        }
      }
    }
  }

  // Derive latest closed baseline ATR & Avg Volume thresholds for chart overlays
  const closedIndices: number[] = [];
  for (let i = 0; i < candles.length; i++) {
    if (candles[i]?.isClosed) closedIndices.push(i);
  }
  const latestClosedIdx = closedIndices.length > 0 ? closedIndices[closedIndices.length - 1] : -1;

  let currentAtr: number | null = null;
  let currentAtrPct: number | null = null;
  let upperVolThresholdPrice: number | null = null;
  let lowerVolThresholdPrice: number | null = null;
  let currentAvgVolume: number | null = null;
  let volumeSpikeThreshold: number | null = null;

  let currentReturnStdDevPct: number | null = null;
  let upper2SigmaPrice: number | null = null;
  let lower2SigmaPrice: number | null = null;
  let upper3SigmaPrice: number | null = null;
  let lower3SigmaPrice: number | null = null;

  if (latestClosedIdx >= 0) {
    const startAtr = Math.max(0, latestClosedIdx - cfg.atrLookback + 1);
    const recentTrs = trs.slice(startAtr, latestClosedIdx + 1).filter((v) => Number.isFinite(v) && v >= 0);
    if (recentTrs.length >= Math.min(5, cfg.atrLookback)) {
      currentAtr = mean(recentTrs);
      const refClose = candles[latestClosedIdx].close;
      if (currentAtr !== null && currentAtr > 0 && Number.isFinite(refClose) && refClose > 0) {
        currentAtrPct = (currentAtr / refClose) * 100;
        const band = currentAtr * cfg.expansionMultiplier;
        upperVolThresholdPrice = refClose + band;
        lowerVolThresholdPrice = Math.max(0, refClose - band);
      }
    }

    const startSd = Math.max(0, latestClosedIdx - cfg.stdDevLookback + 1);
    const recentRets = returnsPct
      .slice(startSd, latestClosedIdx + 1)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    if (recentRets.length >= Math.min(8, cfg.stdDevLookback)) {
      const mu = mean(recentRets);
      const sigma = mu !== null ? sampleStdDev(recentRets, mu) : null;
      const refClose = candles[latestClosedIdx].close;
      if (sigma !== null && sigma > 1e-8 && Number.isFinite(refClose) && refClose > 0) {
        currentReturnStdDevPct = sigma;
        upper2SigmaPrice = refClose * (1 + (sigma * cfg.stdDev2SigMultiplier) / 100);
        lower2SigmaPrice = Math.max(0, refClose * (1 - (sigma * cfg.stdDev2SigMultiplier) / 100));
        upper3SigmaPrice = refClose * (1 + (sigma * cfg.stdDev3SigMultiplier) / 100);
        lower3SigmaPrice = Math.max(0, refClose * (1 - (sigma * cfg.stdDev3SigMultiplier) / 100));
      }
    }

    const startVol = Math.max(0, latestClosedIdx - cfg.volumeLookback + 1);
    const recentVols = candles
      .slice(startVol, latestClosedIdx + 1)
      .map((bar) => bar.volume)
      .filter((v) => Number.isFinite(v) && v >= 0);
    if (recentVols.length >= Math.min(8, cfg.volumeLookback)) {
      currentAvgVolume = mean(recentVols);
      if (currentAvgVolume !== null && currentAvgVolume > 0) {
        volumeSpikeThreshold = currentAvgVolume * cfg.volumeHighMultiplier;
      }
    }
  }

  return {
    volatilityMarkers,
    stdDevMarkers,
    volumeSpikes,
    byIndexVolatility,
    byIndexStdDev,
    byIndexVolume,
    byIndexRelVolume,
    byIndexTrAtrRatio,
    byIndexZScore,
    currentAtr,
    currentAtrPct,
    upperVolThresholdPrice,
    lowerVolThresholdPrice,
    currentReturnStdDevPct,
    upper2SigmaPrice,
    lower2SigmaPrice,
    upper3SigmaPrice,
    lower3SigmaPrice,
    currentAvgVolume,
    volumeSpikeThreshold,
    volatilityThresholdMultiplier: cfg.expansionMultiplier,
    stdDev2SigMultiplier: cfg.stdDev2SigMultiplier,
    stdDev3SigMultiplier: cfg.stdDev3SigMultiplier,
    volumeHighMultiplier: cfg.volumeHighMultiplier,
    volumeExtremeMultiplier: cfg.volumeExtremeMultiplier,
    shockCount: volatilityMarkers.filter((m) => m.kind === 'VOL_SHOCK').length,
    expansionCount: volatilityMarkers.filter((m) => m.kind === 'VOL_EXPANSION').length,
    squeezeCount: volatilityMarkers.filter((m) => m.kind === 'VOL_SQUEEZE').length,
    stdDev2SigCount: stdDevMarkers.filter((m) => m.kind === 'STDDEV_EXPANSION_2SIG').length,
    stdDev3SigCount: stdDevMarkers.filter((m) => m.kind === 'STDDEV_EXPANSION_3SIG').length,
    highSpikeCount: volumeSpikes.filter((s) => s.kind === 'VOL_SPIKE_HIGH').length,
    extremeSpikeCount: volumeSpikes.filter((s) => s.kind === 'VOL_SPIKE_EXTREME').length,
  };
}

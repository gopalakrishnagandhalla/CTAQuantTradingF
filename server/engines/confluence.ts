import type {
  CandidateDirection,
  ConfluenceFactor,
  ConfluenceResult,
  DirectionalBias,
  MarketStructureResult,
  TechnicalAnalysisResult,
} from '../../src/types/market.ts';
import { evaluateRsiPullback } from './rsiPullback.ts';

function buildFactor(params: {
  id: ConfluenceFactor['id'];
  label: string;
  observedValue: string;
  direction: DirectionalBias | 'UNAVAILABLE';
  candidateDirection: CandidateDirection;
  available: boolean;
}): ConfluenceFactor {
  const { id, label, observedValue, direction, candidateDirection, available } = params;
  const bullishAligned = available && direction === 'BULLISH';
  const bearishAligned = available && direction === 'BEARISH';

  let conflict = false;
  if (available && candidateDirection === 'LONG' && direction === 'BEARISH') conflict = true;
  if (available && candidateDirection === 'SHORT' && direction === 'BULLISH') conflict = true;

  return {
    id,
    label,
    observedValue,
    direction,
    bullishAligned,
    bearishAligned,
    conflict,
    available,
  };
}

export interface ConfluenceRsiThresholds {
  longMaxExclusive?: number;
  shortMinExclusive?: number;
}

export function evaluateConfluence(
  technical: TechnicalAnalysisResult | null,
  structure: MarketStructureResult | null,
  candidateDirection: CandidateDirection,
  rsiThresholds?: ConfluenceRsiThresholds,
  closedCandles?: ReadonlyArray<{ open: number; high: number; low: number; close: number; isClosed?: boolean }>
): ConfluenceResult {
  const longMax =
    typeof rsiThresholds?.longMaxExclusive === 'number' && Number.isFinite(rsiThresholds.longMaxExclusive)
      ? rsiThresholds.longMaxExclusive
      : 45;
  const shortMin =
    typeof rsiThresholds?.shortMinExclusive === 'number' && Number.isFinite(rsiThresholds.shortMinExclusive)
      ? rsiThresholds.shortMinExclusive
      : 55;
  const note =
    `Explainable 6-factor checklist count only (RSI 14 counts only after a completed pullback: LONG dipped < ${longMax} then recovered, SHORT rose > ${shortMin} then rolled over). Confluence count is NOT a probability, win rate, confidence score, or trade approval.`;

  if (!technical || !structure) {
    return {
      candidateDirection,
      factors: [],
      availableFactors: 0,
      alignedFactors: 0,
      conflictingFactors: 0,
      status: 'UNAVAILABLE',
      note,
    };
  }

  // 1. Trend (EMA 20/50/200)
  const trendFactor = buildFactor({
    id: 'trend',
    label: 'Trend (EMA 20/50/200)',
    observedValue:
      technical.trend.ema20 !== null && technical.trend.ema50 !== null
        ? `EMA20=${technical.trend.ema20.toFixed(4)}, EMA50=${technical.trend.ema50.toFixed(4)}`
        : 'Unavailable',
    direction: technical.trend.directionalBias === 'BLOCKED' ? 'UNAVAILABLE' : technical.trend.directionalBias,
    candidateDirection,
    available: technical.trend.directionalBias !== 'BLOCKED',
  });

  // 2. Swing Structure
  const structFactor = buildFactor({
    id: 'swing_structure',
    label: 'Swing Structure (HH/HL vs LH/LL)',
    observedValue: structure.latestEvent
      ? `${structure.structureBias} (Last: ${structure.latestEvent.direction} ${structure.latestEvent.type})`
      : structure.structureBias,
    direction: structure.structureBias,
    candidateDirection,
    available: structure.swingPoints.length >= 2,
  });

  // 3. RSI 14 pullback & recovery. Neutral (never a conflict) when neither side has completed one;
  // the strategy engine enforces the rule itself as a mandatory condition.
  const rsi = technical.momentum.rsi14;
  const rsiLong = evaluateRsiPullback(technical, 'LONG', longMax, shortMin);
  const rsiShort = evaluateRsiPullback(technical, 'SHORT', longMax, shortMin);
  const rsiValid = rsiLong.status !== 'BLOCKED';
  let rsiDir: DirectionalBias | 'UNAVAILABLE' = 'UNAVAILABLE';
  let rsiObserved = 'Unavailable';
  if (rsiValid && rsi !== null) {
    if (rsiLong.status === 'PASS') {
      rsiDir = 'BULLISH';
      rsiObserved = `${rsi.toFixed(2)} (LONG pullback recovered)`;
    } else if (rsiShort.status === 'PASS') {
      rsiDir = 'BEARISH';
      rsiObserved = `${rsi.toFixed(2)} (SHORT pullback recovered)`;
    } else {
      rsiDir = 'NEUTRAL';
      rsiObserved = `${rsi.toFixed(2)} (Neutral; no completed pullback)`;
    }
  }
  const rsiFactor = buildFactor({
    id: 'rsi',
    label: `RSI (14) Pullback & Recovery (L<${longMax} / S>${shortMin})`,
    observedValue: rsiObserved,
    direction: rsiDir,
    candidateDirection,
    available: rsiValid,
  });

  // 4. MACD
  const macdHist = technical.momentum.macdHistogram;
  let macdDir: DirectionalBias | 'UNAVAILABLE' = 'UNAVAILABLE';
  if (macdHist !== null) {
    if (macdHist > 0) macdDir = 'BULLISH';
    else if (macdHist < 0) macdDir = 'BEARISH';
    else macdDir = 'NEUTRAL';
  }
  const macdFactor = buildFactor({
    id: 'macd',
    label: 'MACD Histogram (12/26/9)',
    observedValue: macdHist !== null ? macdHist.toFixed(6) : 'Unavailable',
    direction: macdDir,
    candidateDirection,
    available: macdHist !== null,
  });

  // 5. ADX Direction (+DI vs -DI with ADX >= 18)
  const { adx14, plusDi14, minusDi14 } = technical.momentum;
  let adxDir: DirectionalBias | 'UNAVAILABLE' = 'UNAVAILABLE';
  if (adx14 !== null && plusDi14 !== null && minusDi14 !== null) {
    if (adx14 >= 18 && plusDi14 > minusDi14) adxDir = 'BULLISH';
    else if (adx14 >= 18 && minusDi14 > plusDi14) adxDir = 'BEARISH';
    else adxDir = 'NEUTRAL';
  }
  const adxFactor = buildFactor({
    id: 'adx_direction',
    label: 'ADX Direction (+DI / -DI)',
    observedValue:
      adx14 !== null && plusDi14 !== null && minusDi14 !== null
        ? `ADX=${adx14.toFixed(1)}, +DI=${plusDi14.toFixed(1)}, -DI=${minusDi14.toFixed(1)}`
        : 'Unavailable',
    direction: adxDir,
    candidateDirection,
    available: adx14 !== null && plusDi14 !== null && minusDi14 !== null,
  });

  // 6. Relative Volume (high volume alone does NOT determine direction; infer direction strictly from closed-candle flow evidence)
  const relVol = technical.volume.relativeVolume;
  const lastClosed = closedCandles
    ? [...closedCandles].reverse().find((c) => c.isClosed !== false)
    : undefined;
  let candleFlowDir: DirectionalBias = 'NEUTRAL';
  let flowLabel = 'unverified flow';
  if (
    lastClosed &&
    Number.isFinite(lastClosed.open) &&
    Number.isFinite(lastClosed.high) &&
    Number.isFinite(lastClosed.low) &&
    Number.isFinite(lastClosed.close)
  ) {
    const range = lastClosed.high - lastClosed.low;
    const clv = range > 1e-12 ? (lastClosed.close - lastClosed.low) / range : 0.5;
    if (lastClosed.close > lastClosed.open && clv >= 0.55) {
      candleFlowDir = 'BULLISH';
      flowLabel = 'bullish close';
    } else if (lastClosed.close < lastClosed.open && clv <= 0.45) {
      candleFlowDir = 'BEARISH';
      flowLabel = 'bearish close';
    } else {
      candleFlowDir = 'NEUTRAL';
      flowLabel = 'mixed/neutral candle';
    }
  }

  let volDir: DirectionalBias | 'UNAVAILABLE' = 'UNAVAILABLE';
  let volAlignedLong = false;
  let volAlignedShort = false;
  let volConflict = false;
  if (relVol !== null && Number.isFinite(relVol)) {
    if (relVol >= 1.15) {
      volDir = candleFlowDir;
      volAlignedLong = candleFlowDir === 'BULLISH';
      volAlignedShort = candleFlowDir === 'BEARISH';
      volConflict =
        (candidateDirection === 'LONG' && candleFlowDir === 'BEARISH') ||
        (candidateDirection === 'SHORT' && candleFlowDir === 'BULLISH');
    } else if (relVol < 0.75) {
      volDir = 'NEUTRAL';
      volConflict = candidateDirection !== 'NONE';
    } else {
      volDir = 'NEUTRAL';
    }
  }
  const volumeFactor: ConfluenceFactor = {
    id: 'relative_volume',
    label: 'Relative Volume (vs 20 SMA)',
    observedValue:
      relVol !== null && Number.isFinite(relVol)
        ? `${relVol.toFixed(2)}x (${technical.volume.state}, ${flowLabel})`
        : 'Unavailable',
    direction: volDir,
    bullishAligned: volAlignedLong,
    bearishAligned: volAlignedShort,
    conflict: volConflict,
    available: relVol !== null && Number.isFinite(relVol),
  };

  const factors = [trendFactor, structFactor, rsiFactor, macdFactor, adxFactor, volumeFactor];
  const availableFactors = factors.filter((f) => f.available).length;
  const alignedFactors = factors.filter((f) => {
    if (!f.available) return false;
    if (candidateDirection === 'LONG') return f.bullishAligned;
    if (candidateDirection === 'SHORT') return f.bearishAligned;
    return false;
  }).length;
  const conflictingFactors = factors.filter((f) => f.available && f.conflict).length;

  let status: ConfluenceResult['status'] = 'UNAVAILABLE';
  if (availableFactors > 0) {
    if (candidateDirection === 'NONE') {
      status = 'MIXED';
    } else if (conflictingFactors > 0) {
      status = 'CONFLICTING';
    } else if (alignedFactors >= 4) {
      status = 'ALIGNED';
    } else {
      status = 'MIXED';
    }
  }

  return {
    candidateDirection,
    factors,
    availableFactors,
    alignedFactors,
    conflictingFactors,
    status,
    note,
  };
}

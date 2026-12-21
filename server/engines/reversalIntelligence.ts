import type {
  CandidateDirection,
  MarketStructureResult,
  OhlcvCandle,
  PrimaryTimeframe,
  ReversalEvidenceCheck,
  ReversalIntelligenceResult,
  ReversalStage,
  TechnicalAnalysisResult,
  Timeframe,
} from '../../src/types/market.ts';
import { computeRsiSeries } from './indicators.ts';

export interface ReversalIntelligenceInput {
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  timeframe: PrimaryTimeframe | Timeframe;
  /** Optional explicit direction to evaluate; when omitted/NONE, infers best directional reversal candidate */
  candidateDirection?: CandidateDirection;
  expiryBars?: number;
  nowMs?: number;
}

const DEFAULT_EXPIRY_BARS = 8;

function hasValidClosedCandles(candles: OhlcvCandle[]): OhlcvCandle[] {
  return candles
    .filter(
      (c) =>
        c.isClosed &&
        Number.isFinite(c.open) &&
        Number.isFinite(c.high) &&
        Number.isFinite(c.low) &&
        Number.isFinite(c.close) &&
        c.high >= c.low &&
        c.close > 0
    )
    .sort((a, b) => a.openTime - b.openTime);
}

/**
 * Pure closed-candle 3-stage reversal evaluation for a single direction.
 * Strictly causal — uses ONLY candles[0..candles.length-1], never future bars.
 */
function evaluateDirectionReversal(
  direction: 'LONG' | 'SHORT',
  closed: OhlcvCandle[],
  technical: TechnicalAnalysisResult,
  structure: MarketStructureResult,
  rsiSeries: Array<number | null>,
  expiryBars: number,
  nowMs: number,
  timeframe: PrimaryTimeframe | Timeframe
): ReversalIntelligenceResult {
  const evaluatedAt = new Date(nowMs).toISOString();
  const latest = closed[closed.length - 1];
  const prev = closed[closed.length - 2];
  const lookback = closed.slice(Math.max(0, closed.length - 24));

  const latestRsi = rsiSeries[rsiSeries.length - 1] ?? technical.momentum.rsi14;
  const recentRsiWindow = rsiSeries
    .slice(Math.max(0, rsiSeries.length - 14))
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));

  const recentLow = Math.min(...lookback.map((c) => c.low));
  const recentHigh = Math.max(...lookback.map((c) => c.high));

  const ema20 = technical.trend.ema20;
  const ema20Slope = technical.trend.ema20SlopePct;
  const macdHist = technical.momentum.macdHistogram;
  const latestRange = Math.max(latest.high - latest.low, 1e-12);
  const latestBody = Math.abs(latest.close - latest.open);
  const latestClosePos = (latest.close - latest.low) / latestRange;
  const relVol = technical.volume.relativeVolume;

  const isLong = direction === 'LONG';

  // --- Stage 1: REVERSAL_WARNING (Exhaustion / Divergence / Sweep / Rejection wick) ---
  const lowerWick = Math.min(latest.open, latest.close) - latest.low;
  const upperWick = latest.high - Math.max(latest.open, latest.close);
  const rejectionWick = isLong
    ? lowerWick >= latestRange * 0.45 && latest.close >= prev.low
    : upperWick >= latestRange * 0.45 && latest.close <= prev.high;

  const rsiExhaustionRecovering =
    latestRsi !== null && recentRsiWindow.length >= 4
      ? isLong
        ? Math.min(...recentRsiWindow.slice(0, -1)) <= 35 && latestRsi > Math.min(...recentRsiWindow.slice(0, -1)) + 2
        : Math.max(...recentRsiWindow.slice(0, -1)) >= 65 && latestRsi < Math.max(...recentRsiWindow.slice(0, -1)) - 2
      : false;

  // Simple closed-candle divergence: newer price extreme with weaker RSI extreme
  const half = Math.floor(closed.length >= 24 ? 12 : closed.length / 2);
  const firstHalf = closed.slice(closed.length - half * 2, closed.length - half);
  const secondHalf = closed.slice(closed.length - half);
  const rsiFirst = rsiSeries
    .slice(closed.length - half * 2, closed.length - half)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const rsiSecond = rsiSeries
    .slice(closed.length - half)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));

  let divergenceDetected = false;
  if (firstHalf.length >= 4 && secondHalf.length >= 4 && rsiFirst.length >= 3 && rsiSecond.length >= 3) {
    if (isLong) {
      const p1Low = Math.min(...firstHalf.map((c) => c.low));
      const p2Low = Math.min(...secondHalf.map((c) => c.low));
      const r1Low = Math.min(...rsiFirst);
      const r2Low = Math.min(...rsiSecond);
      divergenceDetected = p2Low < p1Low && r2Low > r1Low + 1.5;
    } else {
      const p1High = Math.max(...firstHalf.map((c) => c.high));
      const p2High = Math.max(...secondHalf.map((c) => c.high));
      const r1High = Math.max(...rsiFirst);
      const r2High = Math.max(...rsiSecond);
      divergenceDetected = p2High > p1High && r2High < r1High - 1.5;
    }
  }

  const sweepDetected = isLong
    ? Boolean(
        structure.recentSwingLow &&
          lookback.slice(-4).some((c) => c.low < structure.recentSwingLow!.price && c.close > structure.recentSwingLow!.price)
      )
    : Boolean(
        structure.recentSwingHigh &&
          lookback.slice(-4).some((c) => c.high > structure.recentSwingHigh!.price && c.close < structure.recentSwingHigh!.price)
      );

  const stage1Checks: ReversalEvidenceCheck[] = [
    {
      id: 'stage1_rejection_wick',
      label: isLong ? 'Bullish Rejection Wick' : 'Bearish Rejection Wick',
      stage: 1,
      passed: rejectionWick,
      detail: rejectionWick
        ? `Rejection wick >= 45% of bar range with reclaimed close (${latest.close})`
        : `No decisive ${isLong ? 'lower' : 'upper'} rejection wick on latest closed bar`,
    },
    {
      id: 'stage1_rsi_exhaustion',
      label: 'RSI Exhaustion Hook',
      stage: 1,
      passed: rsiExhaustionRecovering,
      detail:
        latestRsi !== null
          ? `RSI14=${latestRsi.toFixed(2)} (${rsiExhaustionRecovering ? 'turning from extreme' : 'no extreme turn'})`
          : 'RSI14 unavailable',
    },
    {
      id: 'stage1_rsi_divergence',
      label: isLong ? 'Bullish RSI Divergence' : 'Bearish RSI Divergence',
      stage: 1,
      passed: divergenceDetected,
      detail: divergenceDetected
        ? `Closed-candle ${isLong ? 'bullish' : 'bearish'} price/RSI divergence detected`
        : 'No closed-candle divergence',
    },
    {
      id: 'stage1_liquidity_sweep',
      label: isLong ? 'Swing-Low Sweep & Reclaim' : 'Swing-High Sweep & Reject',
      stage: 1,
      passed: sweepDetected,
      detail: sweepDetected
        ? `Recent closed bar swept and reclaimed swing ${isLong ? 'low' : 'high'}`
        : 'No swing sweep & reclaim in last 4 closed bars',
    },
  ];

  // --- Stage 2: REVERSAL_CONFIRMED (Structure shift / EMA reclaim / Momentum flip) ---
  const chochOrBosAligned = isLong
    ? structure.latestEvent?.direction === 'BULLISH' &&
      (structure.latestEvent.type === 'CHOCH' || structure.latestEvent.type === 'BOS')
    : structure.latestEvent?.direction === 'BEARISH' &&
      (structure.latestEvent.type === 'CHOCH' || structure.latestEvent.type === 'BOS');

  const emaReclaimed =
    ema20 !== null && Number.isFinite(ema20)
      ? isLong
        ? latest.close > ema20 && (ema20Slope === null || ema20Slope >= -0.05)
        : latest.close < ema20 && (ema20Slope === null || ema20Slope <= 0.05)
      : false;

  const momentumFlip =
    macdHist !== null && Number.isFinite(macdHist)
      ? isLong
        ? macdHist > 0
        : macdHist < 0
      : false;

  const structureBiasAligned = isLong
    ? structure.structureBias === 'BULLISH'
    : structure.structureBias === 'BEARISH';

  const stage2Checks: ReversalEvidenceCheck[] = [
    {
      id: 'stage2_structure_shift',
      label: isLong ? 'Bullish CHOCH / BOS' : 'Bearish CHOCH / BOS',
      stage: 2,
      passed: chochOrBosAligned,
      detail: structure.latestEvent
        ? `Last structure event: ${structure.latestEvent.direction} ${structure.latestEvent.type}`
        : 'No confirmed CHOCH/BOS event',
    },
    {
      id: 'stage2_ema20_reclaim',
      label: isLong ? 'EMA20 Reclaim & Slope Stabilize' : 'EMA20 Breakdown & Slope Soften',
      stage: 2,
      passed: emaReclaimed,
      detail:
        ema20 !== null
          ? `close=${latest.close}, ema20=${ema20.toFixed(4)}, slope=${ema20Slope !== null ? `${ema20Slope.toFixed(3)}%` : 'N/A'}`
          : 'EMA20 unavailable',
    },
    {
      id: 'stage2_momentum_flip',
      label: 'MACD Histogram Directional Flip',
      stage: 2,
      passed: momentumFlip,
      detail:
        macdHist !== null
          ? `MACD hist=${macdHist.toFixed(6)} (${momentumFlip ? 'aligned' : 'opposing'})`
          : 'MACD histogram unavailable',
    },
    {
      id: 'stage2_structure_bias',
      label: 'Confirmed Structure Bias',
      stage: 2,
      passed: structureBiasAligned,
      detail: `structureBias=${structure.structureBias}`,
    },
  ];

  // --- Stage 3: REVERSAL_ENTRY_QUALIFIED (Displacement/close quality + volume + room from invalidation) ---
  const displacementOk = isLong
    ? latest.close > latest.open && latestClosePos >= 0.6 && latestBody >= latestRange * 0.45
    : latest.close < latest.open && latestClosePos <= 0.4 && latestBody >= latestRange * 0.45;

  const volumeSupported = relVol !== null && Number.isFinite(relVol) && relVol >= 1.1;

  const invalidationPrice = isLong ? recentLow : recentHigh;
  const distToInvalidationPct =
    latest.close > 0 ? Math.abs(latest.close - invalidationPrice) / latest.close * 100 : null;
  const invalidationIntact = isLong
    ? latest.close > invalidationPrice && distToInvalidationPct !== null && distToInvalidationPct <= 6.0
    : latest.close < invalidationPrice && distToInvalidationPct !== null && distToInvalidationPct <= 6.0;

  const stage3Checks: ReversalEvidenceCheck[] = [
    {
      id: 'stage3_displacement_close',
      label: 'Directional Close / Displacement Quality',
      stage: 3,
      passed: displacementOk,
      detail: `closePos=${(latestClosePos * 100).toFixed(0)}%, body/range=${((latestBody / latestRange) * 100).toFixed(0)}%`,
    },
    {
      id: 'stage3_volume_confirmation',
      label: 'Relative Volume Expansion (>= 1.1x)',
      stage: 3,
      passed: volumeSupported,
      detail: relVol !== null ? `relVol20=${relVol.toFixed(2)}x` : 'Relative volume unavailable',
    },
    {
      id: 'stage3_invalidation_geometry',
      label: 'Bounded Invalidation Distance (<= 6%)',
      stage: 3,
      passed: invalidationIntact,
      detail:
        distToInvalidationPct !== null
          ? `invalidation=${invalidationPrice}, distance=${distToInvalidationPct.toFixed(2)}%`
          : 'Invalidation distance unavailable',
    },
  ];

  const warningScore = Math.round(
    (stage1Checks.filter((c) => c.passed).length / stage1Checks.length) * 100
  );
  const confirmationScore = Math.round(
    (stage2Checks.filter((c) => c.passed).length / stage2Checks.length) * 100
  );
  const entryScore = Math.round(
    (stage3Checks.filter((c) => c.passed).length / stage3Checks.length) * 100
  );

  const stage1Passed = stage1Checks.filter((c) => c.passed).length >= 2;
  const stage2Passed = chochOrBosAligned && stage2Checks.filter((c) => c.passed).length >= 3;
  const stage3Passed = stage3Checks.every((c) => c.passed);

  let stage: ReversalStage = 'NO_REVERSAL';
  const transitions: ReversalIntelligenceResult['transitions'] = [];
  const candleTime = latest.closeTime;

  if (stage1Passed) {
    transitions.push({
      from: 'NO_REVERSAL',
      to: 'REVERSAL_WARNING',
      reason: `Stage 1 exhaustion/sweep warning passed (${warningScore}%)`,
      candleTime,
    });
    stage = 'REVERSAL_WARNING';

    if (stage2Passed) {
      transitions.push({
        from: 'REVERSAL_WARNING',
        to: 'REVERSAL_CONFIRMED',
        reason: `Stage 2 structure shift & confirmation passed (${confirmationScore}%)`,
        candleTime,
      });
      stage = 'REVERSAL_CONFIRMED';

      if (stage3Passed) {
        transitions.push({
          from: 'REVERSAL_CONFIRMED',
          to: 'REVERSAL_ENTRY_QUALIFIED',
          reason: `Stage 3 displacement, volume & invalidation geometry qualified (${entryScore}%)`,
          candleTime,
        });
        stage = 'REVERSAL_ENTRY_QUALIFIED';
      }
    }
  } else if (stage1Checks.some((c) => c.passed) || stage2Passed) {
    stage = 'UNCONFIRMED';
    transitions.push({
      from: 'NO_REVERSAL',
      to: 'UNCONFIRMED',
      reason: 'Isolated reversal evidence without multi-check Stage 1/2 confirmation',
      candleTime,
    });
  }

  return {
    direction,
    stage,
    timeframe,
    warningScore,
    confirmationScore,
    entryScore,
    checks: [...stage1Checks, ...stage2Checks, ...stage3Checks],
    transitions,
    invalidationPrice: Number.isFinite(invalidationPrice) ? invalidationPrice : null,
    expiryBars,
    evidenceTimestamp: candleTime,
    reason:
      stage === 'NO_REVERSAL'
        ? `No ${direction} reversal evidence on closed ${timeframe} candles.`
        : `${direction} reversal stage=${stage} (warn=${warningScore}%, conf=${confirmationScore}%, entry=${entryScore}%).`,
    evaluatedAt,
    signal_approved: false,
    execution_enabled: false,
  };
}

const STAGE_RANK: Record<ReversalStage, number> = {
  NO_REVERSAL: 0,
  UNCONFIRMED: 1,
  REVERSAL_WARNING: 2,
  REVERSAL_CONFIRMED: 3,
  REVERSAL_ENTRY_QUALIFIED: 4,
};

/**
 * Evaluates a strictly closed-candle, zero-lookahead 3-stage reversal intelligence report.
 * Always keeps signal_approved = false and execution_enabled = false.
 */
export function evaluateReversalIntelligence(
  input: ReversalIntelligenceInput
): ReversalIntelligenceResult {
  const nowMs = input.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const expiryBars = Math.max(2, Math.floor(input.expiryBars ?? DEFAULT_EXPIRY_BARS));
  const closed = hasValidClosedCandles(input.closedCandles);

  if (closed.length < 30 || !input.technical || !input.structure) {
    return {
      direction: input.candidateDirection ?? 'NONE',
      stage: 'UNCONFIRMED',
      timeframe: input.timeframe,
      warningScore: 0,
      confirmationScore: 0,
      entryScore: 0,
      checks: [],
      transitions: [],
      invalidationPrice: null,
      expiryBars,
      evidenceTimestamp: closed.length > 0 ? closed[closed.length - 1].closeTime : null,
      reason: `Insufficient closed candle/technical/structure data for reversal evaluation (closedBars=${closed.length}).`,
      evaluatedAt,
      signal_approved: false,
      execution_enabled: false,
    };
  }

  const closes = closed.map((c) => c.close);
  const rsiSeries = computeRsiSeries(closes, 14);

  if (input.candidateDirection === 'LONG' || input.candidateDirection === 'SHORT') {
    return evaluateDirectionReversal(
      input.candidateDirection,
      closed,
      input.technical,
      input.structure,
      rsiSeries,
      expiryBars,
      nowMs,
      input.timeframe
    );
  }

  const longRes = evaluateDirectionReversal(
    'LONG',
    closed,
    input.technical,
    input.structure,
    rsiSeries,
    expiryBars,
    nowMs,
    input.timeframe
  );
  const shortRes = evaluateDirectionReversal(
    'SHORT',
    closed,
    input.technical,
    input.structure,
    rsiSeries,
    expiryBars,
    nowMs,
    input.timeframe
  );

  const longRank = STAGE_RANK[longRes.stage];
  const shortRank = STAGE_RANK[shortRes.stage];

  if (longRank > shortRank) return longRes;
  if (shortRank > longRank) return shortRes;

  const longTotal = longRes.warningScore + longRes.confirmationScore + longRes.entryScore;
  const shortTotal = shortRes.warningScore + shortRes.confirmationScore + shortRes.entryScore;
  if (longTotal > shortTotal) return longRes;
  if (shortTotal > longTotal) return shortRes;

  return {
    direction: 'NONE',
    stage: 'NO_REVERSAL',
    timeframe: input.timeframe,
    warningScore: 0,
    confirmationScore: 0,
    entryScore: 0,
    checks: [...longRes.checks.slice(0, 0)],
    transitions: [],
    invalidationPrice: null,
    expiryBars,
    evidenceTimestamp: closed[closed.length - 1].closeTime,
    reason: `No directional reversal dominance on closed ${input.timeframe} candles.`,
    evaluatedAt,
    signal_approved: false,
    execution_enabled: false,
  };
}

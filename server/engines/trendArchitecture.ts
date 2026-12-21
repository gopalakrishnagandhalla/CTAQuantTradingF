import type {
  CandidateDirection,
  CheckStatus,
  FinalTrendDecision,
  MarketRegimeAssessment,
  OhlcvCandle,
  OptionalContextStatus,
  TrendAlignmentStatus,
  TrendArchitectureAssessment,
  TrendDirectionLabel,
  TrendPolicyMode,
} from '../../src/types/market.ts';
import { TIMEFRAME_MS } from '../../src/types/market.ts';
import { validateMarketDataQuality } from './dataQuality.ts';
import { runTechnicalAnalysis } from './indicators.ts';
import { evaluateMarketRegime } from './marketRegime.ts';
import { analyzeMarketStructure } from './structure.ts';

export const DEFAULT_TREND_POLICY: TrendPolicyMode = 'PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H';

export interface EvaluateTrendArchitectureInput {
  candles15m?: OhlcvCandle[] | null;
  candles1h?: OhlcvCandle[] | null;
  candles4h?: OhlcvCandle[] | null;
  error15m?: string | null;
  error1h?: string | null;
  error4h?: string | null;
  nowMs?: number;
  enforceFreshness?: boolean;
  /** Default: PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H. LEGACY_MANDATORY_4H exists strictly for controlled historical comparison. */
  trendPolicy?: TrendPolicyMode;
  minClosedCandles?: number;
}

/**
 * Strictly sanitizes closed candles for UTC causal synchronization:
 * - Drops forming candles (`isClosed !== true`)
 * - Drops future candles (`closeTime > decisionTimestampMs`) to prevent lookahead leakage
 * - Drops invalid/NaN/non-positive OHLCV rows
 * - Deduplicates identical `openTime` timestamps (retains latest valid bar)
 * - Returns sorted ascending array by `openTime`
 */
export function synchronizeClosedCandles(
  candles: OhlcvCandle[] | null | undefined,
  decisionTimestampMs: number
): OhlcvCandle[] {
  if (!Array.isArray(candles) || candles.length === 0) return [];
  const byOpenTime = new Map<number, OhlcvCandle>();
  for (const c of candles) {
    if (!c || c.isClosed !== true) continue;
    if (
      !Number.isFinite(c.openTime) ||
      !Number.isFinite(c.closeTime) ||
      !Number.isFinite(c.open) ||
      !Number.isFinite(c.high) ||
      !Number.isFinite(c.low) ||
      !Number.isFinite(c.close) ||
      !Number.isFinite(c.volume)
    ) {
      continue;
    }
    if (c.open <= 0 || c.high <= 0 || c.low <= 0 || c.close <= 0 || c.volume < 0) continue;
    if (c.high < c.low) continue;
    // Strict closed-candle causal cutoff: never include a candle that has not closed by decisionTimestampMs
    if (c.closeTime > decisionTimestampMs) continue;
    byOpenTime.set(c.openTime, c);
  }
  return Array.from(byOpenTime.values()).sort((a, b) => a.openTime - b.openTime);
}

/**
 * Maps a validated MarketRegimeAssessment into the explicit 6-label trend direction scale:
 * STRONG_UPTREND | UPTREND | NEUTRAL | DOWNTREND | STRONG_DOWNTREND | UNAVAILABLE
 */
export function classifyTrendDirectionLabel(
  assessment: MarketRegimeAssessment | null,
  dataStatus: CheckStatus
): TrendDirectionLabel {
  if (!assessment || dataStatus !== 'PASS' || assessment.dataFreshness.status !== 'PASS') {
    return 'UNAVAILABLE';
  }
  if (assessment.regime === 'STRONG_BULLISH_TREND') return 'STRONG_UPTREND';
  if (assessment.regime === 'STRONG_BEARISH_TREND') return 'STRONG_DOWNTREND';

  if (
    assessment.regime === 'SIDEWAYS_RANGE' ||
    assessment.regime === 'HIGH_VOLATILITY' ||
    assessment.regime === 'LOW_VOLATILITY'
  ) {
    return 'NEUTRAL';
  }

  // TRANSITION_UNCERTAIN: distinguish moderate directional UPTREND/DOWNTREND when EMA, structure, and DI agree
  const ev = assessment.supportingEvidence;
  const adx = ev.adx14 ?? 0;
  const plusDi = ev.plusDi14 ?? 0;
  const minusDi = ev.minusDi14 ?? 0;

  if (
    ev.emaAlignment === 'BULLISH' &&
    ev.structureBias === 'BULLISH' &&
    adx >= 18 &&
    plusDi > minusDi &&
    (ev.ema20SlopePct === null || ev.ema20SlopePct >= 0)
  ) {
    return 'UPTREND';
  }
  if (
    ev.emaAlignment === 'BEARISH' &&
    ev.structureBias === 'BEARISH' &&
    adx >= 18 &&
    minusDi > plusDi &&
    (ev.ema20SlopePct === null || ev.ema20SlopePct <= 0)
  ) {
    return 'DOWNTREND';
  }
  return 'NEUTRAL';
}

function toCoarseTrend(label: TrendDirectionLabel): 'UP' | 'DOWN' | 'NEUTRAL' | 'UNAVAILABLE' {
  if (label === 'STRONG_UPTREND' || label === 'UPTREND') return 'UP';
  if (label === 'STRONG_DOWNTREND' || label === 'DOWNTREND') return 'DOWN';
  if (label === 'NEUTRAL') return 'NEUTRAL';
  return 'UNAVAILABLE';
}

function formatUtcIso(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function evaluateSingleTrendTimeframe(params: {
  timeframe: '15m' | '1h' | '4h';
  candles?: OhlcvCandle[] | null;
  providerError?: string | null;
  nowMs: number;
  enforceFreshness: boolean;
  minClosedCandles: number;
}): {
  assessment: MarketRegimeAssessment;
  directionLabel: TrendDirectionLabel;
  dataStatus: CheckStatus;
  latestCloseTime: number | null;
  ageMs: number | null;
  closedCount: number;
  reasons: string[];
} {
  const synchronized = synchronizeClosedCandles(params.candles, params.nowMs);
  const tfMs = TIMEFRAME_MS[params.timeframe];

  if (params.providerError) {
    const empty = evaluateMarketRegime({
      closedCandles: [],
      timeframe: params.timeframe,
      nowMs: params.nowMs,
      enforceFreshness: params.enforceFreshness,
      providerError: params.providerError,
    });
    return {
      assessment: empty,
      directionLabel: 'UNAVAILABLE',
      dataStatus: 'BLOCKED',
      latestCloseTime: synchronized.length > 0 ? synchronized[synchronized.length - 1].closeTime : null,
      ageMs: null,
      closedCount: synchronized.length,
      reasons: [`${params.timeframe.toUpperCase()} provider error: ${params.providerError}`],
    };
  }

  const { report, validClosedCandles } = validateMarketDataQuality(synchronized, {
    timeframe: params.timeframe,
    minClosedCandles: params.minClosedCandles,
    nowMs: params.nowMs,
  });

  const latestCloseTime =
    validClosedCandles.length > 0
      ? validClosedCandles[validClosedCandles.length - 1].closeTime
      : synchronized.length > 0
        ? synchronized[synchronized.length - 1].closeTime
        : null;
  const ageMs = latestCloseTime !== null ? Math.max(0, params.nowMs - latestCloseTime) : null;

  const isStale =
    params.enforceFreshness && ageMs !== null && ageMs > tfMs * 3;
  const hasEnough = validClosedCandles.length >= params.minClosedCandles;
  const dqPass = params.enforceFreshness
    ? report.passed && hasEnough && !isStale
    : hasEnough && report.checks.every((c) => c.code === 'CANDLE_FRESHNESS' || c.status === 'PASS');

  if (!dqPass) {
    const staleStatus: CheckStatus = hasEnough && isStale ? 'FAIL' : 'BLOCKED';
    const reasons =
      isStale && hasEnough
        ? [`${params.timeframe.toUpperCase()} latest closed candle is stale (age=${Math.round((ageMs ?? 0) / 60_000)}m)`]
        : report.blockingReasons.length > 0
          ? report.blockingReasons.map((r) => `${params.timeframe.toUpperCase()}: ${r}`)
          : [`${params.timeframe.toUpperCase()} insufficient closed candles (${validClosedCandles.length}/${params.minClosedCandles})`];

    const blockedAssessment = evaluateMarketRegime({
      closedCandles: validClosedCandles,
      timeframe: params.timeframe,
      nowMs: params.nowMs,
      enforceFreshness: params.enforceFreshness,
      forcedQualityStatus: staleStatus === 'FAIL' ? 'FAIL' : 'BLOCKED',
      forcedQualityReasons: reasons,
    });

    return {
      assessment: blockedAssessment,
      directionLabel: 'UNAVAILABLE',
      dataStatus: staleStatus,
      latestCloseTime,
      ageMs,
      closedCount: validClosedCandles.length,
      reasons,
    };
  }

  const technical = runTechnicalAnalysis(validClosedCandles);
  const structure = analyzeMarketStructure(validClosedCandles);
  const assessment = evaluateMarketRegime({
    closedCandles: validClosedCandles,
    technical,
    structure,
    timeframe: params.timeframe,
    nowMs: params.nowMs,
    enforceFreshness: params.enforceFreshness,
  });

  const dataStatus = assessment.dataFreshness.status;
  const directionLabel = classifyTrendDirectionLabel(assessment, dataStatus);
  return {
    assessment,
    directionLabel,
    dataStatus,
    latestCloseTime,
    ageMs,
    closedCount: validClosedCandles.length,
    reasons: dataStatus === 'PASS' ? [] : [assessment.reason],
  };
}

/**
 * Evaluates the refactored 1H Primary + 15M Confirmation + Optional 4H Context trend architecture.
 *
 * Core Decision Matrix:
 *   1H UP/STRONG UP      + 15M UP/STRONG UP      -> LONG_CANDIDATE
 *   1H DOWN/STRONG DOWN  + 15M DOWN/STRONG DOWN  -> SHORT_CANDIDATE
 *   1H UP                + 15M DOWN              -> WAIT_CONFLICT
 *   1H DOWN              + 15M UP                -> WAIT_CONFLICT
 *   1H NEUTRAL           + 15M UP/DOWN           -> WAIT_INSUFFICIENT_CONFIRMATION
 *   1H UP/DOWN           + 15M NEUTRAL           -> WAIT_WEAK_CONFIRMATION
 *   1H NEUTRAL           + 15M NEUTRAL           -> NO_TRADE
 *   Missing 1H           + Any                   -> NO_TRADE
 *   Any                  + Missing 15M           -> NO_TRADE
 *
 * 4H is strictly optional market context ONLY in default mode (PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H):
 * - Missing/stale/errored 4H never fails or blocks a valid 15M+1H candidate.
 * - Opposite 4H never blocks a valid 15M+1H candidate (reported as OPPOSING context note).
 * - 4H never overrides 1H primary trend direction.
 */
export function evaluateTrendArchitecture(
  input: EvaluateTrendArchitectureInput
): TrendArchitectureAssessment {
  const nowMs = input.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const trendPolicy: TrendPolicyMode = input.trendPolicy ?? DEFAULT_TREND_POLICY;
  const enforceFreshness = input.enforceFreshness ?? true;
  const minClosedCandles = input.minClosedCandles ?? 60;

  const tf1h = evaluateSingleTrendTimeframe({
    timeframe: '1h',
    candles: input.candles1h,
    providerError: input.error1h,
    nowMs,
    enforceFreshness,
    minClosedCandles,
  });
  const tf15m = evaluateSingleTrendTimeframe({
    timeframe: '15m',
    candles: input.candles15m,
    providerError: input.error15m,
    nowMs,
    enforceFreshness,
    minClosedCandles,
  });
  const tf4h = evaluateSingleTrendTimeframe({
    timeframe: '4h',
    candles: input.candles4h,
    providerError: input.error4h,
    nowMs,
    enforceFreshness,
    minClosedCandles,
  });

  const c1h = toCoarseTrend(tf1h.directionLabel);
  const c15m = toCoarseTrend(tf15m.directionLabel);
  const c4h = toCoarseTrend(tf4h.directionLabel);

  const isMandatoryDataComplete = tf1h.dataStatus === 'PASS' && tf15m.dataStatus === 'PASS';
  const optionalContextAvailable = tf4h.dataStatus === 'PASS';
  const blockingReasons: string[] = [];

  let finalTrendDecision: FinalTrendDecision = 'NO_TRADE';
  let trendAlignmentStatus: TrendAlignmentStatus = 'DATA_UNAVAILABLE';
  let trendConflictReason: string | null = null;
  let candidateDirection: CandidateDirection = 'NONE';
  let reason = '';

  if (!isMandatoryDataComplete) {
    blockingReasons.push(...tf1h.reasons, ...tf15m.reasons);
    finalTrendDecision = 'NO_TRADE';
    trendAlignmentStatus = 'DATA_UNAVAILABLE';
    trendConflictReason =
      tf1h.dataStatus !== 'PASS' && tf15m.dataStatus !== 'PASS'
        ? 'Both 1H primary trend and 15M confirmation data are unavailable or stale.'
        : tf1h.dataStatus !== 'PASS'
          ? '1H primary trend data is unavailable or stale.'
          : '15M confirmation data is unavailable or stale.';
    reason = `NO TRADE: ${trendConflictReason}`;
  } else if (c1h === 'UP' && c15m === 'UP') {
    finalTrendDecision = 'LONG_CANDIDATE';
    trendAlignmentStatus = 'ALIGNED_BULLISH';
    candidateDirection = 'LONG';
    reason = `LONG candidate: 1H primary trend (${tf1h.directionLabel}) confirmed by 15M (${tf15m.directionLabel}).`;
  } else if (c1h === 'DOWN' && c15m === 'DOWN') {
    finalTrendDecision = 'SHORT_CANDIDATE';
    trendAlignmentStatus = 'ALIGNED_BEARISH';
    candidateDirection = 'SHORT';
    reason = `SHORT candidate: 1H primary trend (${tf1h.directionLabel}) confirmed by 15M (${tf15m.directionLabel}).`;
  } else if ((c1h === 'UP' && c15m === 'DOWN') || (c1h === 'DOWN' && c15m === 'UP')) {
    finalTrendDecision = 'WAIT_CONFLICT';
    trendAlignmentStatus = 'CONFLICT';
    trendConflictReason = `1H primary trend (${tf1h.directionLabel}) conflicts with 15M confirmation (${tf15m.directionLabel}).`;
    reason = `WAIT / CONFLICT: ${trendConflictReason}`;
  } else if (c1h === 'NEUTRAL' && (c15m === 'UP' || c15m === 'DOWN')) {
    finalTrendDecision = 'WAIT_INSUFFICIENT_CONFIRMATION';
    trendAlignmentStatus = 'INSUFFICIENT_CONFIRMATION';
    trendConflictReason = `1H primary trend is NEUTRAL while 15M shows ${tf15m.directionLabel} — awaiting 1H directional trend.`;
    reason = `WAIT / INSUFFICIENT CONFIRMATION: ${trendConflictReason}`;
  } else if ((c1h === 'UP' || c1h === 'DOWN') && c15m === 'NEUTRAL') {
    finalTrendDecision = 'WAIT_WEAK_CONFIRMATION';
    trendAlignmentStatus = 'WEAK_CONFIRMATION';
    trendConflictReason = `1H primary trend is ${tf1h.directionLabel} but 15M confirmation is NEUTRAL — awaiting 15M alignment.`;
    reason = `WAIT / WEAK CONFIRMATION: ${trendConflictReason}`;
  } else {
    finalTrendDecision = 'NO_TRADE';
    trendAlignmentStatus = 'NEUTRAL';
    trendConflictReason = 'Both 1H primary trend and 15M confirmation are NEUTRAL.';
    reason = `NO TRADE: ${trendConflictReason}`;
  }

  // Evaluate optional 4H context (never overrides 1H, never blocks in default mode)
  let optionalContextStatus: OptionalContextStatus = 'UNAVAILABLE';
  let optionalContextNote = '4H optional context unavailable (non-blocking).';

  if (optionalContextAvailable) {
    if (c4h === 'NEUTRAL') {
      optionalContextStatus = 'NEUTRAL';
      optionalContextNote = `4H optional context is ${tf4h.directionLabel} (non-blocking).`;
    } else if (candidateDirection === 'LONG') {
      if (c4h === 'UP') {
        optionalContextStatus = 'SUPPORTIVE';
        optionalContextNote = `4H optional context (${tf4h.directionLabel}) supports LONG candidate.`;
      } else {
        optionalContextStatus = 'OPPOSING';
        optionalContextNote = `4H optional context (${tf4h.directionLabel}) opposes LONG candidate — informational only, non-blocking.`;
      }
    } else if (candidateDirection === 'SHORT') {
      if (c4h === 'DOWN') {
        optionalContextStatus = 'SUPPORTIVE';
        optionalContextNote = `4H optional context (${tf4h.directionLabel}) supports SHORT candidate.`;
      } else {
        optionalContextStatus = 'OPPOSING';
        optionalContextNote = `4H optional context (${tf4h.directionLabel}) opposes SHORT candidate — informational only, non-blocking.`;
      }
    } else if (c1h === 'UP') {
      optionalContextStatus = c4h === 'UP' ? 'SUPPORTIVE' : 'OPPOSING';
      optionalContextNote = `4H optional context is ${tf4h.directionLabel} relative to 1H (${tf1h.directionLabel}) — informational only.`;
    } else if (c1h === 'DOWN') {
      optionalContextStatus = c4h === 'DOWN' ? 'SUPPORTIVE' : 'OPPOSING';
      optionalContextNote = `4H optional context is ${tf4h.directionLabel} relative to 1H (${tf1h.directionLabel}) — informational only.`;
    } else {
      optionalContextStatus = 'NEUTRAL';
      optionalContextNote = `4H optional context is ${tf4h.directionLabel} (1H primary trend neutral).`;
    }
  } else if (tf4h.reasons.length > 0) {
    optionalContextNote = `4H optional context unavailable (${tf4h.reasons[0]}) — non-blocking.`;
  }

  // Strictly opt-in LEGACY_MANDATORY_4H mode for controlled historical backtest comparison ONLY
  if (trendPolicy === 'LEGACY_MANDATORY_4H' && candidateDirection !== 'NONE') {
    if (!optionalContextAvailable) {
      blockingReasons.push(...tf4h.reasons);
      trendConflictReason = 'LEGACY_MANDATORY_4H: missing or stale 4H candle data.';
      reason = `NO TRADE (LEGACY_MANDATORY_4H): ${trendConflictReason}`;
      finalTrendDecision = 'NO_TRADE';
      trendAlignmentStatus = 'DATA_UNAVAILABLE';
      candidateDirection = 'NONE';
    } else if (optionalContextStatus === 'OPPOSING') {
      trendConflictReason = `LEGACY_MANDATORY_4H: opposing 4H trend (${tf4h.directionLabel}) blocked ${candidateDirection}.`;
      reason = `WAIT / CONFLICT (LEGACY_MANDATORY_4H): ${trendConflictReason}`;
      finalTrendDecision = 'WAIT_CONFLICT';
      trendAlignmentStatus = 'CONFLICT';
      candidateDirection = 'NONE';
    }
  }

  return {
    trendPolicy,
    primaryTrendTimeframe: '1H',
    confirmationTimeframe: '15M',
    optionalContextTimeframe: '4H',
    primaryTrendDirection: tf1h.directionLabel,
    confirmationDirection: tf15m.directionLabel,
    optionalHigherTimeframeDirection: tf4h.directionLabel,
    optionalContextStatus,
    optionalContextNote,
    trendAlignmentStatus,
    trendConflictReason,
    candleCloseTimestamps: {
      tf15m: formatUtcIso(tf15m.latestCloseTime),
      tf1h: formatUtcIso(tf1h.latestCloseTime),
      tf4h: formatUtcIso(tf4h.latestCloseTime),
    },
    dataFreshness: {
      tf15m: tf15m.dataStatus,
      tf1h: tf1h.dataStatus,
      tf4h: tf4h.dataStatus,
      tf15mAgeMs: tf15m.ageMs,
      tf1hAgeMs: tf1h.ageMs,
      tf4hAgeMs: tf4h.ageMs,
      tf15mClosedCount: tf15m.closedCount,
      tf1hClosedCount: tf1h.closedCount,
      tf4hClosedCount: tf4h.closedCount,
    },
    finalTrendDecision,
    candidateDirection,
    isMandatoryDataComplete,
    optionalContextAvailable,
    blockingReasons: Array.from(new Set(blockingReasons)),
    reason,
    evaluatedAt,
  };
}

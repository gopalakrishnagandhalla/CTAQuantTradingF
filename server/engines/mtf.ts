import type {
  CandidateDirection,
  CheckStatus,
  MarketStructureResult,
  MtfConfirmationResult,
  OhlcvCandle,
  PrimaryTimeframe,
  TechnicalAnalysisResult,
  Timeframe,
  TimeframeBiasSummary,
} from '../../src/types/market.ts';
import { validateMarketDataQuality } from './dataQuality.ts';
import { runTechnicalAnalysis } from './indicators.ts';
import { analyzeMarketStructure } from './structure.ts';

export const HIERARCHICAL_REGIME_TIMEFRAMES = ['15m', '1h', '4h'] as const;
export type HierarchicalRegimeTimeframe = (typeof HIERARCHICAL_REGIME_TIMEFRAMES)[number];

export interface HierarchicalTimeframeContext {
  timeframe: HierarchicalRegimeTimeframe;
  dataQualityStatus: 'PASS' | 'BLOCKED' | 'FAIL';
  closedCandles: OhlcvCandle[];
  latestCloseTime: number | null;
  ageMs: number | null;
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  blockingReasons: string[];
}

export function evaluateHierarchicalTimeframeContext(params: {
  timeframe: HierarchicalRegimeTimeframe;
  candles?: OhlcvCandle[] | null;
  providerError?: string | null;
  nowMs?: number;
}): HierarchicalTimeframeContext {
  const nowMs = params.nowMs ?? Date.now();
  const safeCandles = Array.isArray(params.candles) ? params.candles : [];
  const { report, validClosedCandles } = validateMarketDataQuality(safeCandles, {
    timeframe: params.timeframe,
    minClosedCandles: 60,
    providerErrors: params.providerError ? [params.providerError] : [],
    nowMs,
  });

  const latestCloseTime =
    validClosedCandles.length > 0
      ? validClosedCandles[validClosedCandles.length - 1].closeTime
      : safeCandles.filter((c) => c.isClosed).slice(-1)[0]?.closeTime ?? null;

  if (!report.passed || validClosedCandles.length < 60) {
    const staleCheck = report.checks.find((c) => c.code === 'CANDLE_FRESHNESS' && c.status !== 'PASS');
    return {
      timeframe: params.timeframe,
      dataQualityStatus:
        report.closedCandlesCount >= 60 && staleCheck ? 'FAIL' : 'BLOCKED',
      closedCandles: validClosedCandles,
      latestCloseTime,
      ageMs: report.latestClosedCandleAgeMs,
      technical: null,
      structure: null,
      blockingReasons:
        report.blockingReasons.length > 0
          ? report.blockingReasons
          : [`${params.timeframe.toUpperCase()} failed closed-candle data quality checks`],
    };
  }

  return {
    timeframe: params.timeframe,
    dataQualityStatus: 'PASS',
    closedCandles: validClosedCandles,
    latestCloseTime,
    ageMs: report.latestClosedCandleAgeMs,
    technical: runTechnicalAnalysis(validClosedCandles),
    structure: analyzeMarketStructure(validClosedCandles),
    blockingReasons: [],
  };
}

export const MTF_STACKS: Record<
  PrimaryTimeframe,
  { lower: Timeframe; primary: Timeframe; higher: Timeframe }
> = {
  '5m': { lower: '3m', primary: '5m', higher: '15m' },
  '15m': { lower: '5m', primary: '15m', higher: '1h' },
  '1h': { lower: '15m', primary: '1h', higher: '4h' },
  '4h': { lower: '1h', primary: '4h', higher: '1d' },
  '1d': { lower: '4h', primary: '1d', higher: '1w' },
};

function resolveTierAlignmentStatus(
  dataQualityStatus: 'PASS' | 'BLOCKED',
  bias: TimeframeBiasSummary['bias'],
  candidateDirection: CandidateDirection
): CheckStatus {
  if (dataQualityStatus === 'BLOCKED' || bias === 'BLOCKED') {
    return 'BLOCKED';
  }
  if (candidateDirection === 'NONE') {
    return 'UNAVAILABLE';
  }
  const expectedBias = candidateDirection === 'LONG' ? 'BULLISH' : 'BEARISH';
  return bias === expectedBias ? 'PASS' : 'FAIL';
}

function evaluateSingleTimeframe(
  role: 'LOWER' | 'PRIMARY' | 'HIGHER',
  timeframe: Timeframe,
  candles: OhlcvCandle[] | null | undefined,
  candidateDirection: CandidateDirection,
  providerError?: string | null,
  nowMs = Date.now()
): TimeframeBiasSummary {
  const safeCandles = Array.isArray(candles) ? candles : [];
  const { report, validClosedCandles } = validateMarketDataQuality(safeCandles, {
    timeframe,
    minClosedCandles: 60,
    providerErrors: providerError ? [providerError] : [],
    nowMs,
  });

  if (!report.passed) {
    return {
      role,
      timeframe,
      bias: 'BLOCKED',
      alignmentStatus: 'BLOCKED',
      closedCandleCount: report.closedCandlesCount,
      dataQualityStatus: 'BLOCKED',
      ema20: null,
      ema50: null,
      blockingReasons:
        report.blockingReasons.length > 0
          ? report.blockingReasons
          : [`${role} (${timeframe}) failed data quality checks`],
    };
  }

  const tech = runTechnicalAnalysis(validClosedCandles);
  if (!tech) {
    return {
      role,
      timeframe,
      bias: 'BLOCKED',
      alignmentStatus: 'BLOCKED',
      closedCandleCount: validClosedCandles.length,
      dataQualityStatus: 'BLOCKED',
      ema20: null,
      ema50: null,
      blockingReasons: ['Technical analysis returned null despite passing candle count'],
    };
  }

  return {
    role,
    timeframe,
    bias: tech.trend.directionalBias,
    alignmentStatus: resolveTierAlignmentStatus('PASS', tech.trend.directionalBias, candidateDirection),
    closedCandleCount: validClosedCandles.length,
    dataQualityStatus: 'PASS',
    ema20: tech.trend.ema20,
    ema50: tech.trend.ema50,
    blockingReasons: [],
  };
}

export function evaluateMtfConfirmation(params: {
  primaryTimeframe: PrimaryTimeframe;
  candidateDirection: CandidateDirection;
  lowerCandles: OhlcvCandle[];
  primaryCandles: OhlcvCandle[];
  higherCandles: OhlcvCandle[];
  lowerError?: string | null;
  primaryError?: string | null;
  higherError?: string | null;
  /** When true, the higher timeframe tier (e.g. 4h on a 1h scan) is strictly optional context and never blocks or fails confirmation. */
  optionalHigherTimeframe?: boolean;
  nowMs?: number;
}): MtfConfirmationResult {
  const nowMs = params.nowMs ?? Date.now();
  const stack = MTF_STACKS[params.primaryTimeframe];
  const higherIsOptional = Boolean(params.optionalHigherTimeframe);

  if (!stack) {
    const fallbackTier = (role: 'LOWER' | 'PRIMARY' | 'HIGHER'): TimeframeBiasSummary => ({
      role,
      timeframe: '1h',
      bias: 'BLOCKED',
      alignmentStatus: 'BLOCKED',
      closedCandleCount: 0,
      dataQualityStatus: 'BLOCKED',
      ema20: null,
      ema50: null,
      blockingReasons: [`Unsupported primary timeframe: ${String(params.primaryTimeframe)}`],
    });
    return {
      primaryTimeframe: params.primaryTimeframe,
      candidateDirection: params.candidateDirection,
      lower: fallbackTier('LOWER'),
      primary: fallbackTier('PRIMARY'),
      higher: fallbackTier('HIGHER'),
      status: 'BLOCKED',
      checkStatus: 'BLOCKED',
      blockingReasons: [`Unsupported primary timeframe: ${String(params.primaryTimeframe)}`],
      evaluatedAt: new Date(nowMs).toISOString(),
    };
  }

  const lower = evaluateSingleTimeframe(
    'LOWER',
    stack.lower,
    params.lowerCandles,
    params.candidateDirection,
    params.lowerError,
    nowMs
  );
  const primary = evaluateSingleTimeframe(
    'PRIMARY',
    stack.primary,
    params.primaryCandles,
    params.candidateDirection,
    params.primaryError,
    nowMs
  );
  const higher = evaluateSingleTimeframe(
    'HIGHER',
    stack.higher,
    params.higherCandles,
    params.candidateDirection,
    params.higherError,
    nowMs
  );

  const blockingReasons: string[] = [];
  const requiredTiers = higherIsOptional ? [lower, primary] : [lower, primary, higher];
  for (const tf of requiredTiers) {
    if (tf.dataQualityStatus === 'BLOCKED' || tf.bias === 'BLOCKED') {
      blockingReasons.push(
        `${tf.role} (${tf.timeframe}) BLOCKED: ${tf.blockingReasons.join('; ') || 'data unavailable'}`
      );
    }
  }

  if (blockingReasons.length > 0) {
    return {
      primaryTimeframe: params.primaryTimeframe,
      candidateDirection: params.candidateDirection,
      lower,
      primary,
      higher,
      status: 'BLOCKED',
      checkStatus: 'BLOCKED',
      blockingReasons,
      evaluatedAt: new Date(nowMs).toISOString(),
    };
  }

  if (params.candidateDirection === 'NONE') {
    return {
      primaryTimeframe: params.primaryTimeframe,
      candidateDirection: 'NONE',
      lower,
      primary,
      higher,
      status: 'NOT_ALIGNED',
      checkStatus: 'UNAVAILABLE',
      blockingReasons: ['No directional candidate present to align against MTF stack'],
      evaluatedAt: new Date(nowMs).toISOString(),
    };
  }

  const expectedBias = params.candidateDirection === 'LONG' ? 'BULLISH' : 'BEARISH';
  const allAligned = higherIsOptional
    ? lower.bias === expectedBias && primary.bias === expectedBias
    : lower.bias === expectedBias && primary.bias === expectedBias && higher.bias === expectedBias;

  if (!allAligned) {
    blockingReasons.push(
      higherIsOptional
        ? `MTF mismatch for ${params.candidateDirection}: Lower(${stack.lower})=${lower.bias}, Primary(${stack.primary})=${primary.bias} (Higher ${stack.higher}=${higher.bias} optional)`
        : `MTF mismatch for ${params.candidateDirection}: Lower(${stack.lower})=${lower.bias}, Primary(${stack.primary})=${primary.bias}, Higher(${stack.higher})=${higher.bias}`
    );
  }

  return {
    primaryTimeframe: params.primaryTimeframe,
    candidateDirection: params.candidateDirection,
    lower,
    primary,
    higher,
    status: allAligned ? 'ALIGNED' : 'NOT_ALIGNED',
    checkStatus: allAligned ? 'PASS' : 'FAIL',
    blockingReasons,
    evaluatedAt: new Date(nowMs).toISOString(),
  };
}

import type { CheckStatus, TechnicalAnalysisResult } from '../../src/types/market.ts';

/** Closed bars before the current one in which the RSI pullback must have happened. */
export const RSI_PULLBACK_LOOKBACK_BARS = 16;
/** RSI midline that must be regained (LONG) or lost (SHORT) for the pullback to count as finished. */
export const RSI_RECOVERY_LEVEL = 50;

export interface RsiPullbackResult {
  status: CheckStatus;
  threshold: string;
  detail: string;
}

/**
 * "Pullback first, then recovery" RSI rule shared by the strategy engine, confluence,
 * entry precision and the pullback strategy.
 *
 * LONG:  RSI dipped below `longMax` within the last 16 closed bars, and is now >= 50 and rising.
 * SHORT: RSI rose above `shortMin` within the last 16 closed bars, and is now <= 50 and falling.
 *
 * Requiring the dip on the signal bar itself contradicts the trend rules (close above EMA20 with
 * positive MACD), so the dip is looked for on the bars before it.
 */
export function evaluateRsiPullback(
  technical: TechnicalAnalysisResult,
  direction: 'LONG' | 'SHORT',
  longMax: number,
  shortMin: number
): RsiPullbackResult {
  const isLong = direction === 'LONG';
  const threshold = isLong
    ? `RSI < ${longMax} within ${RSI_PULLBACK_LOOKBACK_BARS} bars, now >= ${RSI_RECOVERY_LEVEL} & rising`
    : `RSI > ${shortMin} within ${RSI_PULLBACK_LOOKBACK_BARS} bars, now <= ${RSI_RECOVERY_LEVEL} & falling`;

  const current = technical.momentum.rsi14;
  if (current === null || !Number.isFinite(current)) {
    return { status: 'BLOCKED', threshold, detail: 'RSI 14 unavailable or invalid' };
  }
  const history = (technical.series ?? []).slice(-(RSI_PULLBACK_LOOKBACK_BARS + 1), -1).map((p) => p.rsi14);
  if (
    history.length < RSI_PULLBACK_LOOKBACK_BARS ||
    !history.every((v): v is number => v !== null && Number.isFinite(v))
  ) {
    return { status: 'BLOCKED', threshold, detail: 'RSI 14 history unavailable for pullback check' };
  }

  const previous = history[history.length - 1];
  const extreme = isLong ? Math.min(...history) : Math.max(...history);
  const pulledBack = isLong ? extreme < longMax : extreme > shortMin;
  const recovered = isLong
    ? current >= RSI_RECOVERY_LEVEL && current > previous
    : current <= RSI_RECOVERY_LEVEL && current < previous;

  const observed = `RSI 14 ${current.toFixed(2)} (prev ${previous.toFixed(2)}, ${isLong ? 'low' : 'high'} ${extreme.toFixed(2)})`;
  if (pulledBack && recovered) {
    return { status: 'PASS', threshold, detail: `${observed} confirms ${direction} pullback and recovery` };
  }
  return {
    status: 'FAIL',
    threshold,
    detail: `${observed} failed ${direction} pullback condition: ${!pulledBack ? 'no recent pullback' : 'pullback not finished'} (required ${threshold})`,
  };
}

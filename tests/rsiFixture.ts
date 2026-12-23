import type { TechnicalAnalysisResult } from '../src/types/market.ts';

/** Overwrites the recent RSI path: 16 prior bars reaching `extreme`, then `previous`, then `current`. */
export function setRsiPath(
  technical: TechnicalAnalysisResult,
  extreme: number | null,
  previous: number | null,
  current: number | null
): TechnicalAnalysisResult {
  const n = technical.series.length;
  technical.series = technical.series.map((p, i) => {
    const back = n - 1 - i;
    if (back === 0) return { ...p, rsi14: current };
    if (back === 8) return { ...p, rsi14: extreme };
    return back <= 16 ? { ...p, rsi14: previous } : p;
  });
  technical.momentum.rsi14 = current;
  return technical;
}

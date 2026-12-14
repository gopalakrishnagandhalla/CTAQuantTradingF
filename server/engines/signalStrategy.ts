import type {
  AutoSignalConfig,
  CandidateDirection,
  CheckStatus,
  ConfluenceResult,
  DirectionalStrategyEvaluation,
  MarketStructureResult,
  MtfConfirmationResult,
  OhlcvCandle,
  StrategyConditionCheck,
  StrategyEvaluationResult,
  TechnicalAnalysisResult,
} from '../../src/types/market.ts';
import { computeAutoSignalConfigHash, DEFAULT_AUTO_SIGNAL_CONFIG } from '../storage/signalConfigStore.ts';
import { computeEmaSeries } from './indicators.ts';

export interface StrategyEvaluationInput {
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  mtf: MtfConfirmationResult | null;
  confluence: ConfluenceResult | null;
  config?: AutoSignalConfig;
  nowMs?: number;
}

interface ComputedEmaSnapshot {
  fast: number | null;
  mid: number | null;
  slow: number | null;
  fastSlopePct: number | null;
}

function resolveConfiguredEmas(
  closedCandles: OhlcvCandle[],
  technical: TechnicalAnalysisResult,
  emaFast: number,
  emaMid: number,
  emaSlow: number
): ComputedEmaSnapshot {
  // Reuse already-computed indicator values when using canonical 20/50/200 periods
  if (emaFast === 20 && emaMid === 50 && emaSlow === 200) {
    return {
      fast: technical.trend.ema20,
      mid: technical.trend.ema50,
      slow: technical.trend.ema200,
      fastSlopePct: technical.trend.ema20SlopePct,
    };
  }

  const closes = closedCandles.map((c) => c.close);
  const lastIdx = closes.length - 1;
  const fastArr = computeEmaSeries(closes, emaFast);
  const midArr = computeEmaSeries(closes, emaMid);
  const slowArr = computeEmaSeries(closes, emaSlow);

  const fast = lastIdx >= 0 ? fastArr[lastIdx] : null;
  const prevFast = lastIdx >= 3 ? fastArr[lastIdx - 3] : null;
  const fastSlopePct =
    fast !== null && prevFast !== null && prevFast !== 0 ? ((fast - prevFast) / prevFast) * 100 : null;

  return {
    fast,
    mid: lastIdx >= 0 ? midArr[lastIdx] : null,
    slow: lastIdx >= 0 ? slowArr[lastIdx] : null,
    fastSlopePct,
  };
}

/**
 * Deterministically inspects closed candles strictly AFTER a confirmed structure break
 * to observe whether a breakout retest + reclaim (LONG) or breakdown retest + rejection (SHORT)
 * occurred on completed bars without using any future or incomplete candle data.
 */
function detectBreakoutRetest(params: {
  direction: 'LONG' | 'SHORT';
  closedCandles: OhlcvCandle[];
  structure: MarketStructureResult;
  atr14: number | null;
}): { observed: boolean; detail: string } {
  const { direction, closedCandles, structure, atr14 } = params;
  const expectedDir = direction === 'LONG' ? 'BULLISH' : 'BEARISH';
  const alignedEvent = [...structure.events].reverse().find((e) => e.direction === expectedDir);

  if (!alignedEvent) {
    return {
      observed: false,
      detail: `No confirmed ${expectedDir} structure break found to evaluate retest`,
    };
  }

  const postCandles = closedCandles.slice(alignedEvent.index + 1);
  if (postCandles.length === 0) {
    return {
      observed: false,
      detail: `${alignedEvent.type} occurred on latest closed bar (${alignedEvent.level.toFixed(4)}); no subsequent retest bar yet`,
    };
  }

  const tolerance =
    atr14 !== null && Number.isFinite(atr14) && atr14 > 0
      ? Math.min(atr14 * 0.5, alignedEvent.level * 0.008)
      : alignedEvent.level * 0.005;

  for (const bar of postCandles) {
    if (direction === 'LONG') {
      // Bullish retest + reclaim: candle dips into broken swing-high zone and closes back above level
      const touchedZone = bar.low <= alignedEvent.level + tolerance && bar.low >= alignedEvent.level - tolerance * 2.5;
      const reclaimed = bar.close > alignedEvent.level;
      if (touchedZone && reclaimed) {
        return {
          observed: true,
          detail: `Breakout retest & bullish reclaim confirmed near ${alignedEvent.level.toFixed(4)} (bar low=${bar.low.toFixed(4)}, close=${bar.close.toFixed(4)})`,
        };
      }
    } else {
      // Bearish retest + rejection: candle rallies into broken swing-low zone and closes back below level
      const touchedZone = bar.high >= alignedEvent.level - tolerance && bar.high <= alignedEvent.level + tolerance * 2.5;
      const rejected = bar.close < alignedEvent.level;
      if (touchedZone && rejected) {
        return {
          observed: true,
          detail: `Breakdown retest & bearish rejection confirmed near ${alignedEvent.level.toFixed(4)} (bar high=${bar.high.toFixed(4)}, close=${bar.close.toFixed(4)})`,
        };
      }
    }
  }

  // Also check if price mitigated/retested an aligned unmitigated or partially-filled FVG after the break
  const matchingFvg = structure.fairValueGaps.find(
    (f) =>
      f.direction === expectedDir &&
      f.createdIndex >= alignedEvent.index - 2 &&
      (f.status === 'PARTIALLY_FILLED' || f.status === 'MITIGATED')
  );
  if (matchingFvg) {
    const latestClose = closedCandles[closedCandles.length - 1]?.close ?? 0;
    const held = direction === 'LONG' ? latestClose > matchingFvg.low : latestClose < matchingFvg.high;
    if (held) {
      return {
        observed: true,
        detail: `${expectedDir} FVG (${matchingFvg.low.toFixed(4)}–${matchingFvg.high.toFixed(4)}) retested (${matchingFvg.fillPct}% fill) and held`,
      };
    }
  }

  return {
    observed: false,
    detail: `Confirmed ${expectedDir} ${alignedEvent.type} at ${alignedEvent.level.toFixed(4)}, but no retest-and-${direction === 'LONG' ? 'reclaim' : 'rejection'} observed on subsequent closed bars`,
  };
}

function evaluateDirection(
  direction: 'LONG' | 'SHORT',
  input: StrategyEvaluationInput,
  config: AutoSignalConfig
): DirectionalStrategyEvaluation {
  const { closedCandles, technical, structure, mtf } = input;
  const st = config.strategy;
  const rk = config.risk;
  const isLong = direction === 'LONG';
  const expectedBias = isLong ? 'BULLISH' : 'BEARISH';

  const makeBlockedEvaluation = (reason: string): DirectionalStrategyEvaluation => {
    const conditionNames = [
      'Higher & Primary Timeframe Trend',
      `EMA ${st.emaFast} vs EMA ${st.emaMid} Alignment`,
      `EMA ${st.emaFast} Slope Direction`,
      'Confirmed Market Structure Event',
      isLong ? 'Breakout Retest & Bullish Reclaim' : 'Breakdown Retest & Bearish Rejection',
      'RSI 14 Momentum & Overextension Bounds',
      'MACD Directional Alignment',
      'ADX Trend Strength & Directional (+DI/-DI)',
      'Relative Volume Confirmation',
      'Logical Structural Invalidation Anchor',
    ];
    const conditions: StrategyConditionCheck[] = conditionNames.map((name, i) => ({
      index: i + 1,
      id: `${direction.toLowerCase()}_cond_${i + 1}`,
      name,
      status: 'BLOCKED',
      observedValue: 'Unavailable',
      threshold: 'Valid closed-candle data required',
      rationale: reason,
    }));
    return {
      direction,
      status: 'BLOCKED',
      passedCount: 0,
      totalConditions: 10,
      retestObserved: false,
      invalidationLevel: null,
      failedConditions: [],
      blockedConditions: [reason],
      conditions,
    };
  };

  if (!technical || !structure || closedCandles.length < 60) {
    return makeBlockedEvaluation('Primary closed-candle technical or market structure data unavailable (< 60 valid closed bars)');
  }

  const emas = resolveConfiguredEmas(closedCandles, technical, st.emaFast, st.emaMid, st.emaSlow);
  const latestClose = technical.latestClose;
  const conditions: StrategyConditionCheck[] = [];

  // Condition 1: Higher & Primary timeframe trend must align with direction
  let c1Status: CheckStatus = 'FAIL';
  let c1Observed = `Primary=${technical.trend.directionalBias}, Higher=UNAVAILABLE`;
  let c1Rationale = '';
  if (!mtf || mtf.higher.dataQualityStatus === 'BLOCKED' || mtf.primary.dataQualityStatus === 'BLOCKED') {
    c1Status = 'BLOCKED';
    c1Observed = mtf
      ? `Primary(${mtf.primary.timeframe})=${mtf.primary.bias}, Higher(${mtf.higher.timeframe})=${mtf.higher.bias}`
      : 'MTF report unavailable';
    c1Rationale = mtf?.blockingReasons[0] ?? 'Higher or primary timeframe data quality blocked';
  } else {
    c1Observed = `Primary(${mtf.primary.timeframe})=${mtf.primary.bias}, Higher(${mtf.higher.timeframe})=${mtf.higher.bias}`;
    const aligned = mtf.primary.bias === expectedBias && mtf.higher.bias === expectedBias;
    c1Status = aligned ? 'PASS' : 'FAIL';
    c1Rationale = aligned
      ? `Both primary (${mtf.primary.timeframe}) and higher (${mtf.higher.timeframe}) timeframes confirm ${expectedBias} trend`
      : `Trend mismatch: require both primary & higher timeframes to be ${expectedBias}`;
  }
  conditions.push({
    index: 1,
    id: 'higher_primary_trend',
    name: 'Higher & Primary Timeframe Trend',
    status: c1Status,
    observedValue: c1Observed,
    threshold: `Primary=${expectedBias} & Higher=${expectedBias}`,
    rationale: c1Rationale,
  });

  // Condition 2: EMA Fast vs EMA Mid alignment (primary + higher timeframe)
  let c2Status: CheckStatus = 'FAIL';
  let c2Observed = 'Unavailable';
  let c2Rationale = '';
  if (emas.fast === null || emas.mid === null) {
    c2Status = 'BLOCKED';
    c2Rationale = `Insufficient candles to compute EMA ${st.emaFast} / EMA ${st.emaMid}`;
  } else {
    const primaryEmaOk = isLong ? emas.fast > emas.mid : emas.fast < emas.mid;
    const higherHasEma = mtf && mtf.higher.ema20 !== null && mtf.higher.ema50 !== null;
    const higherEmaOk = higherHasEma
      ? isLong
        ? (mtf.higher.ema20 as number) > (mtf.higher.ema50 as number)
        : (mtf.higher.ema20 as number) < (mtf.higher.ema50 as number)
      : false;

    c2Observed = `Primary EMA${st.emaFast}=${emas.fast.toFixed(4)} vs EMA${st.emaMid}=${emas.mid.toFixed(4)}` +
      (higherHasEma ? ` | Higher EMA20=${mtf.higher.ema20!.toFixed(4)} vs EMA50=${mtf.higher.ema50!.toFixed(4)}` : '');

    if (!higherHasEma) {
      c2Status = 'BLOCKED';
      c2Rationale = 'Higher timeframe EMA alignment unavailable (MTF blocked)';
    } else if (primaryEmaOk && higherEmaOk) {
      c2Status = 'PASS';
      c2Rationale = `EMA ${st.emaFast} ${isLong ? '>' : '<'} EMA ${st.emaMid} confirmed on primary and higher trend timeframes`;
    } else {
      c2Status = 'FAIL';
      c2Rationale = `EMA ordering does not satisfy ${isLong ? 'EMA fast > EMA mid' : 'EMA fast < EMA mid'} across required timeframes`;
    }
  }
  conditions.push({
    index: 2,
    id: 'ema_alignment',
    name: `EMA ${st.emaFast} vs EMA ${st.emaMid} Alignment`,
    status: c2Status,
    observedValue: c2Observed,
    threshold: isLong ? `EMA ${st.emaFast} > EMA ${st.emaMid}` : `EMA ${st.emaFast} < EMA ${st.emaMid}`,
    rationale: c2Rationale,
  });

  // Condition 3: EMA Slope direction
  let c3Status: CheckStatus = 'PASS';
  let c3Observed = emas.fastSlopePct !== null ? `${emas.fastSlopePct.toFixed(4)}%` : 'Unavailable';
  let c3Rationale = '';
  if (!st.requireEmaSlope) {
    c3Status = 'PASS';
    c3Rationale = 'EMA slope requirement disabled in strategy configuration';
  } else if (emas.fastSlopePct === null) {
    c3Status = 'BLOCKED';
    c3Rationale = 'EMA slope unavailable due to insufficient bars';
  } else {
    const slopeOk = isLong ? emas.fastSlopePct > 0 : emas.fastSlopePct < 0;
    c3Status = slopeOk ? 'PASS' : 'FAIL';
    c3Rationale = slopeOk
      ? `EMA ${st.emaFast} slope (${emas.fastSlopePct.toFixed(4)}%) supports ${expectedBias} direction`
      : `EMA ${st.emaFast} slope (${emas.fastSlopePct.toFixed(4)}%) does not support ${expectedBias} direction`;
  }
  conditions.push({
    index: 3,
    id: 'ema_slope',
    name: `EMA ${st.emaFast} Slope Direction`,
    status: c3Status,
    observedValue: c3Observed,
    threshold: st.requireEmaSlope ? (isLong ? 'Slope > 0%' : 'Slope < 0%') : 'Optional (disabled)',
    rationale: c3Rationale,
  });

  // Condition 4: Confirmed market-structure event on closed candles
  const latestEvent = structure.latestEvent;
  const alignedEvents = structure.events.filter((e) => e.direction === expectedBias);
  const latestAligned = alignedEvents.length > 0 ? alignedEvents[alignedEvents.length - 1] : null;
  let c4Status: CheckStatus = 'FAIL';
  let c4Observed = latestEvent ? `${latestEvent.direction} ${latestEvent.type} @ ${latestEvent.level.toFixed(4)}` : 'None';
  let c4Rationale = '';

  const structureBiasAligned = structure.structureBias === expectedBias;
  if (!latestAligned || !structureBiasAligned) {
    c4Status = 'FAIL';
    c4Rationale = `No confirmed ${expectedBias} market structure (bias=${structure.structureBias}, latestEvent=${c4Observed})`;
  } else if (st.structureConfirmationMode === 'BOS_ONLY' && latestAligned.type !== 'BOS') {
    c4Status = 'FAIL';
    c4Rationale = `Strategy requires BOS_ONLY confirmation, but latest aligned event is ${latestAligned.type}`;
  } else if (latestEvent && latestEvent.direction !== expectedBias) {
    c4Status = 'FAIL';
    c4Rationale = `Most recent structure event (${latestEvent.direction} ${latestEvent.type}) opposes ${expectedBias} direction`;
  } else {
    c4Status = 'PASS';
    c4Rationale = `Confirmed ${expectedBias} ${latestAligned.type} on closed candles aligned with ${structure.structureBias} swing structure`;
  }
  conditions.push({
    index: 4,
    id: 'market_structure_event',
    name: 'Confirmed Market Structure Event',
    status: c4Status,
    observedValue: c4Observed,
    threshold: `${expectedBias} (${st.structureConfirmationMode})`,
    rationale: c4Rationale,
  });

  // Condition 5: Breakout/Breakdown Retest + Reclaim/Rejection preference
  const retest = detectBreakoutRetest({
    direction,
    closedCandles,
    structure,
    atr14: technical.volatility.atr14,
  });
  let c5Status: CheckStatus = 'PASS';
  let c5Rationale = retest.detail;
  if (st.structureConfirmationMode === 'RETEST_REQUIRED') {
    c5Status = retest.observed ? 'PASS' : 'FAIL';
    if (!retest.observed) {
      c5Rationale = `RETEST_REQUIRED mode active: ${retest.detail}`;
    }
  } else {
    // Preferred mode: passes when structure event is confirmed; retest status is surfaced explicitly
    c5Status = c4Status === 'PASS' ? 'PASS' : 'FAIL';
    if (c4Status === 'PASS' && !retest.observed) {
      c5Rationale = `Confirmed structure break active (retest preferred but not yet formed): ${retest.detail}`;
    }
  }
  conditions.push({
    index: 5,
    id: 'breakout_retest',
    name: isLong ? 'Breakout Retest & Bullish Reclaim' : 'Breakdown Retest & Bearish Rejection',
    status: c5Status,
    observedValue: retest.observed ? 'RETEST CONFIRMED' : 'NO RETEST YET',
    threshold: st.structureConfirmationMode === 'RETEST_REQUIRED' ? 'Retest Required' : 'Retest Preferred (closed bars)',
    rationale: c5Rationale,
  });

  // Condition 6: RSI 14 momentum within configurable bounds (no overextension violation)
  const rsi = technical.momentum.rsi14;
  const rsiMin = isLong ? st.rsiMinLong : st.rsiMinShort;
  const rsiMax = isLong ? st.rsiMaxLong : st.rsiMaxShort;
  let c6Status: CheckStatus = 'FAIL';
  let c6Rationale = '';
  if (rsi === null) {
    c6Status = 'BLOCKED';
    c6Rationale = 'RSI 14 unavailable';
  } else if (rsi >= rsiMin && rsi <= rsiMax) {
    c6Status = 'PASS';
    c6Rationale = `RSI 14 (${rsi.toFixed(2)}) supports ${expectedBias} momentum within [${rsiMin}, ${rsiMax}]`;
  } else if ((isLong && rsi > rsiMax) || (!isLong && rsi < rsiMin)) {
    c6Status = 'FAIL';
    c6Rationale = `RSI 14 (${rsi.toFixed(2)}) violates overextension limit (allowed range [${rsiMin}, ${rsiMax}])`;
  } else {
    c6Status = 'FAIL';
    c6Rationale = `RSI 14 (${rsi.toFixed(2)}) lacks ${expectedBias} momentum (required [${rsiMin}, ${rsiMax}])`;
  }
  conditions.push({
    index: 6,
    id: 'rsi_momentum',
    name: 'RSI 14 Momentum & Overextension Bounds',
    status: c6Status,
    observedValue: rsi !== null ? rsi.toFixed(2) : 'Unavailable',
    threshold: `${rsiMin} <= RSI <= ${rsiMax}`,
    rationale: c6Rationale,
  });

  // Condition 7: MACD directional support
  const { macd, macdSignal, macdHistogram } = technical.momentum;
  let c7Status: CheckStatus = 'PASS';
  let c7Observed =
    macd !== null && macdSignal !== null && macdHistogram !== null
      ? `MACD=${macd.toFixed(5)}, Sig=${macdSignal.toFixed(5)}, Hist=${macdHistogram.toFixed(5)}`
      : 'Unavailable';
  let c7Rationale = '';
  if (!st.requireMacdAlignment) {
    c7Status = 'PASS';
    c7Rationale = 'MACD alignment requirement disabled in strategy configuration';
  } else if (macd === null || macdSignal === null || macdHistogram === null) {
    c7Status = 'BLOCKED';
    c7Rationale = 'MACD (12/26/9) unavailable';
  } else {
    const macdOk = isLong ? macdHistogram > 0 && macd > macdSignal : macdHistogram < 0 && macd < macdSignal;
    c7Status = macdOk ? 'PASS' : 'FAIL';
    c7Rationale = macdOk
      ? `MACD line & histogram confirm ${expectedBias} momentum`
      : `MACD line/histogram do not support ${expectedBias} direction`;
  }
  conditions.push({
    index: 7,
    id: 'macd_direction',
    name: 'MACD Directional Alignment',
    status: c7Status,
    observedValue: c7Observed,
    threshold: st.requireMacdAlignment ? (isLong ? 'Hist > 0 & MACD > Signal' : 'Hist < 0 & MACD < Signal') : 'Optional',
    rationale: c7Rationale,
  });

  // Condition 8: ADX trend strength & directional indicators (+DI / -DI)
  const { adx14, plusDi14, minusDi14 } = technical.momentum;
  let c8Status: CheckStatus = 'FAIL';
  let c8Observed =
    adx14 !== null && plusDi14 !== null && minusDi14 !== null
      ? `ADX=${adx14.toFixed(1)}, +DI=${plusDi14.toFixed(1)}, -DI=${minusDi14.toFixed(1)}`
      : 'Unavailable';
  let c8Rationale = '';
  if (adx14 === null || plusDi14 === null || minusDi14 === null) {
    c8Status = 'BLOCKED';
    c8Rationale = 'ADX / +DI / -DI unavailable';
  } else {
    const diOk = isLong ? plusDi14 > minusDi14 : minusDi14 > plusDi14;
    const adxOk = adx14 >= st.minAdx;
    c8Status = adxOk && diOk ? 'PASS' : 'FAIL';
    if (!adxOk) {
      c8Rationale = `ADX (${adx14.toFixed(1)}) is below configured trend-strength minimum (${st.minAdx})`;
    } else if (!diOk) {
      c8Rationale = `Directional indicators oppose ${direction}: +DI=${plusDi14.toFixed(1)}, -DI=${minusDi14.toFixed(1)}`;
    } else {
      c8Rationale = `ADX (${adx14.toFixed(1)} >= ${st.minAdx}) and ${isLong ? '+DI > -DI' : '-DI > +DI'} confirm trend strength`;
    }
  }
  conditions.push({
    index: 8,
    id: 'adx_trend_strength',
    name: 'ADX Trend Strength & Directional (+DI/-DI)',
    status: c8Status,
    observedValue: c8Observed,
    threshold: `ADX >= ${st.minAdx} & ${isLong ? '+DI > -DI' : '-DI > +DI'}`,
    rationale: c8Rationale,
  });

  // Condition 9: Relative volume threshold
  const rvol = technical.volume.relativeVolume;
  let c9Status: CheckStatus = 'FAIL';
  let c9Rationale = '';
  if (rvol === null) {
    c9Status = 'BLOCKED';
    c9Rationale = 'Relative volume unavailable (20-bar volume SMA missing)';
  } else if (rvol >= st.minRelativeVolume) {
    c9Status = 'PASS';
    c9Rationale = `Relative volume (${rvol.toFixed(2)}x) meets minimum ${st.minRelativeVolume.toFixed(2)}x`;
  } else {
    c9Status = 'FAIL';
    c9Rationale = `Relative volume (${rvol.toFixed(2)}x) is below configured minimum ${st.minRelativeVolume.toFixed(2)}x`;
  }
  conditions.push({
    index: 9,
    id: 'relative_volume',
    name: 'Relative Volume Confirmation',
    status: c9Status,
    observedValue: rvol !== null ? `${rvol.toFixed(2)}x (${technical.volume.state})` : 'Unavailable',
    threshold: `>= ${st.minRelativeVolume.toFixed(2)}x`,
    rationale: c9Rationale,
  });

  // Condition 10: Logical structural invalidation level exists & within max stop distance
  const anchor = isLong ? structure.recentSwingLow : structure.recentSwingHigh;
  let c10Status: CheckStatus = 'FAIL';
  let invalidationLevel: number | null = null;
  let c10Observed = anchor ? `${anchor.label} @ ${anchor.price.toFixed(4)}` : 'None';
  let c10Rationale = '';

  if (!anchor) {
    c10Status = 'FAIL';
    c10Rationale = `No confirmed ${isLong ? 'swing low' : 'swing high'} structural invalidation anchor exists; refusing to invent entry`;
  } else {
    const validSide = isLong ? anchor.price < latestClose : anchor.price > latestClose;
    const distancePct = latestClose > 0 ? (Math.abs(latestClose - anchor.price) / latestClose) * 100 : Infinity;
    if (!validSide) {
      c10Status = 'FAIL';
      c10Rationale = `Confirmed ${anchor.type.toLowerCase()} (${anchor.price.toFixed(4)}) is on wrong side of latest close (${latestClose.toFixed(4)})`;
    } else if (distancePct > rk.maxStopDistancePct) {
      c10Status = 'FAIL';
      c10Rationale = `Structural invalidation distance (${distancePct.toFixed(2)}%) exceeds configured max stop distance (${rk.maxStopDistancePct}%)`;
    } else {
      c10Status = 'PASS';
      invalidationLevel = anchor.price;
      c10Observed = `${anchor.label} @ ${anchor.price.toFixed(4)} (${distancePct.toFixed(2)}% away)`;
      c10Rationale = `Valid structural invalidation anchored at confirmed ${anchor.label} (${anchor.price.toFixed(4)}), within ${rk.maxStopDistancePct}% max stop distance`;
    }
  }
  conditions.push({
    index: 10,
    id: 'structural_invalidation',
    name: 'Logical Structural Invalidation Anchor',
    status: c10Status,
    observedValue: c10Observed,
    threshold: `Confirmed swing ${isLong ? 'low < close' : 'high > close'} (<= ${rk.maxStopDistancePct}%)`,
    rationale: c10Rationale,
  });

  const passedCount = conditions.filter((c) => c.status === 'PASS').length;
  const blockedConditions = conditions.filter((c) => c.status === 'BLOCKED').map((c) => `${c.name}: ${c.rationale}`);
  const failedConditions = conditions.filter((c) => c.status === 'FAIL').map((c) => `${c.name}: ${c.rationale}`);

  let status: CheckStatus = 'FAIL';
  if (blockedConditions.length > 0) {
    status = 'BLOCKED';
  } else if (passedCount === 10) {
    status = 'PASS';
  }

  return {
    direction,
    status,
    passedCount,
    totalConditions: 10,
    retestObserved: retest.observed,
    invalidationLevel,
    failedConditions,
    blockedConditions,
    conditions,
  };
}

export function evaluateSignalStrategy(input: StrategyEvaluationInput): StrategyEvaluationResult {
  const config = input.config ?? DEFAULT_AUTO_SIGNAL_CONFIG;
  const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
  const configHash = computeAutoSignalConfigHash(config);

  const longEvaluation = evaluateDirection('LONG', input, config);
  const shortEvaluation = evaluateDirection('SHORT', input, config);

  let candidateDirection: CandidateDirection = 'NONE';
  let status: CheckStatus = 'FAIL';
  let selectedDirectionReason = 'Neither LONG nor SHORT satisfied all 10 mandatory explainable strategy rules.';
  let retestObserved = false;
  let invalidationReference: number | null = null;
  const blockingReasons: string[] = [];
  const rejectionReasons: string[] = [];

  if (longEvaluation.status === 'PASS' && shortEvaluation.status === 'PASS') {
    // Impossible under mutually exclusive EMA/MACD/structure rules, but fail-closed defensively
    status = 'BLOCKED';
    selectedDirectionReason = 'Contradictory LONG and SHORT evaluations simultaneously passed — blocked fail-closed.';
    blockingReasons.push(selectedDirectionReason);
  } else if (longEvaluation.status === 'PASS') {
    candidateDirection = 'LONG';
    status = 'PASS';
    retestObserved = longEvaluation.retestObserved;
    invalidationReference = longEvaluation.invalidationLevel;
    selectedDirectionReason = `All 10 LONG strategy conditions passed${retestObserved ? ' with confirmed breakout retest & bullish reclaim' : ''}.`;
  } else if (shortEvaluation.status === 'PASS') {
    candidateDirection = 'SHORT';
    status = 'PASS';
    retestObserved = shortEvaluation.retestObserved;
    invalidationReference = shortEvaluation.invalidationLevel;
    selectedDirectionReason = `All 10 SHORT strategy conditions passed${retestObserved ? ' with confirmed breakdown retest & bearish rejection' : ''}.`;
  } else if (longEvaluation.status === 'BLOCKED' && shortEvaluation.status === 'BLOCKED') {
    status = 'BLOCKED';
    selectedDirectionReason = 'Strategy evaluation blocked due to unavailable or incomplete required market data.';
    blockingReasons.push(...Array.from(new Set([...longEvaluation.blockedConditions, ...shortEvaluation.blockedConditions])));
  } else {
    status = 'FAIL';
    // Surface failure reasons from the closer directional side for clear operator diagnostics
    const closer = longEvaluation.passedCount >= shortEvaluation.passedCount ? longEvaluation : shortEvaluation;
    selectedDirectionReason = `No qualifying strategy setup (closest side ${closer.direction}: ${closer.passedCount}/10 conditions passed).`;
    rejectionReasons.push(...closer.failedConditions);
    blockingReasons.push(...closer.blockedConditions);
  }

  // Enforce configured minimum confluence factors (Section 19)
  const minConf = config.strategy.minConfluenceFactors;
  let confluenceStatus: CheckStatus = 'UNAVAILABLE';
  const confluenceAligned = input.confluence?.alignedFactors ?? 0;

  if (candidateDirection !== 'NONE') {
    if (!input.confluence || input.confluence.status === 'UNAVAILABLE') {
      confluenceStatus = 'BLOCKED';
      status = 'BLOCKED';
      blockingReasons.push('Six-factor confluence matrix unavailable');
      candidateDirection = 'NONE';
    } else if (input.confluence.conflictingFactors > 0) {
      confluenceStatus = 'FAIL';
      status = 'FAIL';
      rejectionReasons.push(
        `Confluence matrix detected ${input.confluence.conflictingFactors} conflicting factor(s) against ${candidateDirection}`
      );
      candidateDirection = 'NONE';
    } else if (input.confluence.alignedFactors < minConf) {
      confluenceStatus = 'FAIL';
      status = 'FAIL';
      rejectionReasons.push(
        `Confluence aligned factors (${input.confluence.alignedFactors}/6) below configured minimum (${minConf}/6)`
      );
      candidateDirection = 'NONE';
    } else {
      confluenceStatus = 'PASS';
    }
  } else if (input.confluence && input.confluence.status !== 'UNAVAILABLE') {
    confluenceStatus = input.confluence.alignedFactors >= minConf && input.confluence.conflictingFactors === 0 ? 'PASS' : 'FAIL';
  }

  return {
    candidateDirection,
    status,
    longEvaluation,
    shortEvaluation,
    selectedDirectionReason,
    retestObserved,
    invalidationReference: candidateDirection === 'NONE' ? null : invalidationReference,
    confluenceStatus,
    confluenceAligned,
    minConfluenceRequired: minConf,
    blockingReasons,
    rejectionReasons,
    configHash,
    configSnapshot: { ...config.strategy },
    evaluatedAt: nowIso,
    signal_approved: false,
    execution_enabled: false,
  };
}

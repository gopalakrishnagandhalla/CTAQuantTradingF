import type {
  AutoSignalConfig,
  CandidateDirection,
  CheckStatus,
  ConfluenceResult,
  DirectionalStrategyEvaluation,
  EarlySetupDetectionResult,
  EarlySetupState,
  EntryPrecisionResult,
  HierarchicalMarketRegimeResult,
  LiquidityIntelligenceResult,
  MarketRegimeAssessment,
  MarketStructureResult,
  MtfConfirmationResult,
  MtfLiquidityAlignmentResult,
  MultiTargetRiskPlan,
  OhlcvCandle,
  SetupQualityAssessment,
  SetupQualityBreakdownItem,
  StrategyConditionCheck,
  StrategyEvaluationResult,
  TechnicalAnalysisResult,
} from '../../src/types/market.ts';
import { computeAutoSignalConfigHash, DEFAULT_AUTO_SIGNAL_CONFIG } from '../storage/signalConfigStore.ts';
import {
  detectLateEntry,
  inspectDirectionalStructureAndSmc,
  resolveSmcConfig,
} from './entryPrecision.ts';
import { computeEmaSeries } from './indicators.ts';
import { isDirectionAllowedInHierarchicalRegime } from './marketRegime.ts';

export interface StrategyEvaluationInput {
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  mtf: MtfConfirmationResult | null;
  confluence: ConfluenceResult | null;
  marketRegime?: MarketRegimeAssessment | null;
  hierarchicalRegime?: HierarchicalMarketRegimeResult | null;
  liquidityIntelligence?: LiquidityIntelligenceResult | null;
  mtfLiquidity?: MtfLiquidityAlignmentResult | null;
  entryPrecision?: EntryPrecisionResult | null;
  riskPlan?: MultiTargetRiskPlan | null;
  currentMarketPrice?: number | null;
  minRiskReward?: number;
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
      'RSI 14 Pullback Trigger',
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

  // Condition 6: RSI 14 one-sided pullback trigger (LONG: RSI < 45, SHORT: RSI > 55)
  const rsi = technical.momentum.rsi14;
  const rsiLongMax = st.rsiLongMaxExclusive;
  const rsiShortMin = st.rsiShortMinExclusive;
  const rsiValid = rsi !== null && Number.isFinite(rsi);
  const longRsiPassed = rsiValid && rsi < rsiLongMax;
  const shortRsiPassed = rsiValid && rsi > rsiShortMin;
  const rsiPassed = isLong ? longRsiPassed : shortRsiPassed;
  let c6Status: CheckStatus = 'FAIL';
  let c6Rationale = '';
  if (!rsiValid) {
    c6Status = 'BLOCKED';
    c6Rationale = 'RSI 14 unavailable or invalid';
  } else if (rsiPassed) {
    c6Status = 'PASS';
    c6Rationale = isLong
      ? `RSI 14 (${rsi.toFixed(2)}) confirms LONG pullback strictly below ${rsiLongMax}`
      : `RSI 14 (${rsi.toFixed(2)}) confirms SHORT pullback strictly above ${rsiShortMin}`;
  } else {
    c6Status = 'FAIL';
    c6Rationale = isLong
      ? `RSI 14 (${rsi.toFixed(2)}) failed LONG pullback condition (required RSI < ${rsiLongMax})`
      : `RSI 14 (${rsi.toFixed(2)}) failed SHORT pullback condition (required RSI > ${rsiShortMin})`;
  }
  conditions.push({
    index: 6,
    id: 'rsi_momentum',
    name: 'RSI 14 Pullback Trigger',
    status: c6Status,
    observedValue: rsiValid ? rsi.toFixed(2) : 'Unavailable',
    threshold: isLong ? `RSI < ${rsiLongMax}` : `RSI > ${rsiShortMin}`,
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

function buildSetupQualityAssessment(params: {
  state: EarlySetupState;
  direction: CandidateDirection;
  hierarchicalDecision: HierarchicalMarketRegimeResult['decision'] | 'UNAVAILABLE';
  hierarchicalAllowed: boolean;
  htfBiasAligned: boolean;
  structureConfirmed: boolean;
  bosConfirmed: boolean;
  chochConfirmed: boolean;
  failedBreakoutDetected: boolean;
  displacementObserved: boolean;
  hasObOrFvg: boolean;
  alignedSweepPresent: boolean;
  invalidSweepPresent: boolean;
  retestConfirmed: boolean;
  failedRetestDetected: boolean;
  pdAligned: boolean;
  mtfLiqAligned: boolean;
  isLateEntry: boolean;
  blockingReasons: string[];
}): SetupQualityAssessment {
  const breakdown: SetupQualityBreakdownItem[] = [];

  const f1 = params.hierarchicalAllowed && params.htfBiasAligned;
  const f1Pts = params.hierarchicalAllowed ? (params.htfBiasAligned ? 20 : 12) : 0;
  breakdown.push({
    factor: '1H/15M Trend Regime Alignment (4H Optional)',
    passed: f1,
    points: f1Pts,
    maxPoints: 20,
    detail: params.hierarchicalAllowed
      ? `Hierarchical regime allows ${params.direction} (${params.hierarchicalDecision}).`
      : `Hierarchical regime blocked or unavailable (${params.hierarchicalDecision}).`,
  });

  const f2 = params.structureConfirmed && !params.failedBreakoutDetected;
  const f2Pts = params.failedBreakoutDetected
    ? 0
    : params.bosConfirmed
      ? 20
      : params.chochConfirmed
        ? 14
        : 0;
  breakdown.push({
    factor: 'Market Structure & No False Breakout',
    passed: f2,
    points: f2Pts,
    maxPoints: 20,
    detail: params.failedBreakoutDetected
      ? 'False breakout detected on completed bars.'
      : params.bosConfirmed
        ? 'Confirmed BOS with intact swing structure.'
        : params.chochConfirmed
          ? 'CHOCH shift observed (awaiting BOS / full follow-through).'
          : 'No confirmed BOS/CHOCH break yet.',
  });

  const f3 = params.displacementObserved && params.hasObOrFvg;
  const f3Pts = (params.displacementObserved ? 9 : 0) + (params.hasObOrFvg ? 6 : 0);
  breakdown.push({
    factor: 'Displacement, Order Block & FVG Confluence',
    passed: f3,
    points: f3Pts,
    maxPoints: 15,
    detail: `${params.displacementObserved ? 'Strong displacement candle confirmed' : 'No displacement candle'}${params.hasObOrFvg ? ' with active OB/FVG zone' : ', missing OB/FVG confluence'}.`,
  });

  const f4 = params.alignedSweepPresent && !params.invalidSweepPresent;
  const f4Pts = params.invalidSweepPresent ? 0 : params.alignedSweepPresent ? 15 : 5;
  breakdown.push({
    factor: 'Liquidity Sweep & Reclaim Evidence',
    passed: f4,
    points: f4Pts,
    maxPoints: 15,
    detail: params.invalidSweepPresent
      ? 'Sweep failed to reclaim (failed expansion).'
      : params.alignedSweepPresent
        ? 'Aligned liquidity sweep reclaimed cleanly.'
        : 'No liquidity sweep recorded (structural setup only).',
  });

  const f5 = params.retestConfirmed && !params.failedRetestDetected;
  const f5Pts = params.failedRetestDetected ? 0 : params.retestConfirmed ? 15 : 4;
  breakdown.push({
    factor: 'Retest & Structural Hold',
    passed: f5,
    points: f5Pts,
    maxPoints: 15,
    detail: params.failedRetestDetected
      ? 'Retest failed on closed candles.'
      : params.retestConfirmed
        ? 'Breakout/FVG/OB retest confirmed and held.'
        : 'Retest has not yet formed on closed candles.',
  });

  const f6 = params.pdAligned && params.mtfLiqAligned && !params.isLateEntry;
  const f6Pts = params.isLateEntry
    ? 0
    : (params.pdAligned ? 5 : 0) + (params.mtfLiqAligned ? 5 : 0) + 5;
  breakdown.push({
    factor: 'Premium/Discount, MTF Liquidity & Anti-Chasing',
    passed: f6,
    points: f6Pts,
    maxPoints: 15,
    detail: params.isLateEntry
      ? 'Late entry / price chasing guard triggered.'
      : `Price inside valid entry window (P/D ${params.pdAligned ? 'aligned' : 'extended'}, MTF liquidity ${params.mtfLiqAligned ? 'clear' : 'conflicted'}).`,
  });

  let score = breakdown.reduce((acc, item) => acc + item.points, 0);
  if (
    params.state === 'INVALIDATED' ||
    params.state === 'EXPIRED' ||
    params.state === 'NO_SETUP' ||
    params.blockingReasons.length > 0
  ) {
    score = Math.min(score, params.state === 'NO_SETUP' ? 20 : 34);
  }
  score = Math.max(0, Math.min(100, Math.round(score)));

  let grade: SetupQualityAssessment['grade'];
  let tier: SetupQualityAssessment['tier'];

  if (
    params.state === 'INVALIDATED' ||
    params.state === 'EXPIRED' ||
    params.blockingReasons.length > 0 ||
    params.failedBreakoutDetected ||
    params.failedRetestDetected ||
    params.isLateEntry
  ) {
    grade = 'BLOCKED';
    tier = 'INVALID_OR_BLOCKED';
  } else if (params.state === 'ENTRY_READY' && score >= 80) {
    grade = 'A';
    tier = 'HIGH_QUALITY_CONFIRMED';
  } else if (score >= 65) {
    grade = 'B';
    tier = params.state === 'ENTRY_READY' ? 'HIGH_QUALITY_CONFIRMED' : 'DEVELOPING_EARLY_SETUP';
  } else if (score >= 45) {
    grade = 'C';
    tier = 'DEVELOPING_EARLY_SETUP';
  } else {
    grade = params.state === 'NO_SETUP' ? 'BLOCKED' : 'C';
    tier = params.state === 'NO_SETUP' ? 'INVALID_OR_BLOCKED' : 'WEAK_INCOMPLETE';
  }

  const passedFactors = breakdown.filter((b) => b.passed).map((b) => b.factor);
  const weakFactors = breakdown.filter((b) => !b.passed).map((b) => b.detail);
  const explanation =
    `State=${params.state} (${params.direction}) | Score ${score}/100 (Grade ${grade}). ` +
    (passedFactors.length > 0 ? `Confirmed: ${passedFactors.join(', ')}. ` : '') +
    (weakFactors.length > 0 ? `Pending/Blocked: ${weakFactors.slice(0, 3).join(' ')}` : '');

  return {
    score,
    grade,
    tier,
    explanation: explanation.trim(),
    breakdown,
  };
}

export interface EarlySetupLayerInput {
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  mtf: MtfConfirmationResult | null;
  marketRegime?: MarketRegimeAssessment | null;
  hierarchicalRegime?: HierarchicalMarketRegimeResult | null;
  liquidityIntelligence?: LiquidityIntelligenceResult | null;
  mtfLiquidity?: MtfLiquidityAlignmentResult | null;
  entryPrecision?: EntryPrecisionResult | null;
  riskPlan?: MultiTargetRiskPlan | null;
  candidateDirection?: CandidateDirection;
  strategyPassed?: boolean;
  longPassedCount?: number;
  shortPassedCount?: number;
  currentMarketPrice?: number | null;
  minRiskReward?: number;
  config?: AutoSignalConfig;
  nowMs?: number;
}

/**
 * Deterministic Early Setup Detection & SMC Intelligence Layer.
 * Enforces strictly:
 *  - Only completed closed candles (`isClosed: true`) are evaluated
 *  - Liquidity sweep alone NEVER promotes to confirmed signal
 *  - CHOCH alone NEVER guarantees reversal or promotes without follow-through
 *  - Late-entry / price-chasing conditions reject confirmation
 *  - Opposing 1H/15M trend regime blocks confirmation (4H is optional context only)
 *  - Early setup alerts remain strictly separated from confirmed signals
 */
export function detectEarlySetupLayer(input: EarlySetupLayerInput): EarlySetupDetectionResult {
  const nowMs = input.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const cfg = input.config ?? DEFAULT_AUTO_SIGNAL_CONFIG;
  const smc = resolveSmcConfig(cfg);
  const closedCandles = input.closedCandles.filter((c) => c.isClosed);
  const hierarchicalDecision = input.hierarchicalRegime?.decision ?? 'UNAVAILABLE';

  const makeNoSetup = (blockingReasons: string[], explanation: string): EarlySetupDetectionResult => {
    const emptyLate = detectLateEntry({
      direction: 'NONE',
      currentMarketPrice: null,
      referenceEntry: null,
      entryZoneLow: null,
      entryZoneHigh: null,
      stopLossReference: null,
      targetReference: null,
      atr14: null,
      maxEntryDeviationPct: cfg.risk.maxEntryDeviationPct,
      maxLateEntryChaseAtr: smc.maxLateEntryChaseAtr,
      minRiskReward: input.minRiskReward ?? cfg.risk.minRiskReward,
      structuralInvalidated: false,
    });
    const setupQuality = buildSetupQualityAssessment({
      state: 'NO_SETUP',
      direction: 'NONE',
      hierarchicalDecision,
      hierarchicalAllowed: false,
      htfBiasAligned: false,
      structureConfirmed: false,
      bosConfirmed: false,
      chochConfirmed: false,
      failedBreakoutDetected: false,
      displacementObserved: false,
      hasObOrFvg: false,
      alignedSweepPresent: false,
      invalidSweepPresent: false,
      retestConfirmed: false,
      failedRetestDetected: false,
      pdAligned: false,
      mtfLiqAligned: false,
      isLateEntry: false,
      blockingReasons,
    });
    return {
      state: 'NO_SETUP',
      candidateDirection: 'NONE',
      isEarlySetupOnly: true,
      isConfirmedSignalCandidate: false,
      earlySetupAlertEligible: false,
      triggerReasons: [],
      missingConfirmations: blockingReasons.length > 0 ? [...blockingReasons] : ['No directional structure or liquidity trigger present'],
      blockingReasons,
      displacementObserved: false,
      failedBreakoutDetected: false,
      failedRetestDetected: false,
      orderBlockCandidate: null,
      activeFvg: null,
      premiumDiscount: input.structure?.premiumDiscount ?? null,
      lateEntry: emptyLate,
      setupQuality,
      hierarchicalRegimeDecision: hierarchicalDecision,
      explanation,
      evaluatedAt,
      signal_approved: false,
      execution_enabled: false,
    };
  };

  if (!input.technical || !input.structure || closedCandles.length < 60) {
    return makeNoSetup(
      ['Missing or insufficient closed-candle history (< 60 valid closed bars)'],
      'No early setup can be evaluated without >= 60 completed candles and valid structure.'
    );
  }

  const { technical, structure, liquidityIntelligence, entryPrecision, riskPlan, mtf } = input;
  const atr14 = technical.volatility.atr14;
  const latestClose = technical.latestClose;
  const livePrice =
    input.currentMarketPrice !== undefined &&
    input.currentMarketPrice !== null &&
    Number.isFinite(input.currentMarketPrice) &&
    input.currentMarketPrice > 0
      ? input.currentMarketPrice
      : entryPrecision?.currentMarketPrice ?? riskPlan?.currentMarketPrice ?? latestClose;

  // Determine directional lens: explicit candidateDirection -> hierarchical allowed -> latest sweep/event -> score leader
  let evalDir: CandidateDirection = input.candidateDirection ?? 'NONE';
  if (evalDir === 'NONE') {
    const bullSweep = liquidityIntelligence?.sweeps.some((s) => s.side === 'SELL_SIDE' && s.reclaimed);
    const bearSweep = liquidityIntelligence?.sweeps.some((s) => s.side === 'BUY_SIDE' && s.reclaimed);
    const latestEv = structure.latestEvent;

    if (input.hierarchicalRegime?.decision === 'ALLOW_LONG') {
      evalDir = 'LONG';
    } else if (input.hierarchicalRegime?.decision === 'ALLOW_SHORT') {
      evalDir = 'SHORT';
    } else if (latestEv?.direction === 'BULLISH' || (bullSweep && !bearSweep)) {
      evalDir = 'LONG';
    } else if (latestEv?.direction === 'BEARISH' || (bearSweep && !bullSweep)) {
      evalDir = 'SHORT';
    } else if ((input.longPassedCount ?? 0) > (input.shortPassedCount ?? 0)) {
      evalDir = 'LONG';
    } else if ((input.shortPassedCount ?? 0) > (input.longPassedCount ?? 0)) {
      evalDir = 'SHORT';
    } else if (structure.structureBias === 'BULLISH') {
      evalDir = 'LONG';
    } else if (structure.structureBias === 'BEARISH') {
      evalDir = 'SHORT';
    }
  }

  if (evalDir === 'NONE') {
    return makeNoSetup([], 'Market is neutral with no liquidity sweep or directional BOS/CHOCH setup.');
  }

  const isLong = evalDir === 'LONG';
  const expectedBias = isLong ? 'BULLISH' : 'BEARISH';

  const smcEval = inspectDirectionalStructureAndSmc({
    direction: evalDir,
    closedCandles,
    structure,
    liquidityIntelligence,
    atr14,
    smc,
  });

  const invalidSweepPresent = Boolean(
    liquidityIntelligence?.sweeps.some(
      (s) =>
        (isLong ? s.side === 'SELL_SIDE' : s.side === 'BUY_SIDE') &&
        !s.reclaimed &&
        s.sweepOutcome === 'FAILED_EXPANSION'
    )
  );

  // Check if NO trigger at all exists on this side
  const hasAnyTrigger =
    smcEval.alignedSweepPresent ||
    smcEval.chochConfirmed ||
    smcEval.bosConfirmed ||
    smcEval.breakoutConfirmed ||
    smcEval.retestConfirmed ||
    smcEval.failedBreakoutDetected ||
    smcEval.failedRetestDetected ||
    smcEval.opposingChoch;

  if (!hasAnyTrigger) {
    return makeNoSetup(
      [],
      `No ${evalDir} liquidity sweep, CHOCH, BOS, or breakout trigger observed on closed candles.`
    );
  }

  // Hierarchical 15M/1H/4H Regime gate check
  const hierGate = input.hierarchicalRegime
    ? isDirectionAllowedInHierarchicalRegime(input.hierarchicalRegime, evalDir, { entryPrecision })
    : null;
  const hierarchicalBlocked = hierGate ? !hierGate.allowed : false;
  const blockingReasons: string[] = [];
  if (hierGate && !hierGate.allowed) {
    blockingReasons.push(hierGate.reason);
  }
  if (input.mtfLiquidity && !input.mtfLiquidity.alignedForDirection) {
    blockingReasons.push(...input.mtfLiquidity.reasons);
  }

  // Late-entry / anti-chasing detection
  const refEntry =
    entryPrecision?.referenceEntry ?? riskPlan?.referenceEntry ?? latestClose;
  const zLow =
    entryPrecision?.entryZoneLow ??
    riskPlan?.entryZoneLow ??
    (atr14 ? latestClose - atr14 * 0.25 : latestClose * 0.997);
  const zHigh =
    entryPrecision?.entryZoneHigh ??
    riskPlan?.entryZoneHigh ??
    (atr14 ? latestClose + atr14 * 0.25 : latestClose * 1.003);
  const stopRef =
    riskPlan?.stopLossReference ?? smcEval.anchorSwingPrice;
  const targetRef =
    riskPlan?.primaryTargetPrice ??
    (isLong
      ? structure.recentSwingHigh && structure.recentSwingHigh.price > latestClose
        ? structure.recentSwingHigh.price
        : null
      : structure.recentSwingLow && structure.recentSwingLow.price < latestClose
        ? structure.recentSwingLow.price
        : null);

  const lateEntry =
    entryPrecision?.lateEntry ??
    detectLateEntry({
      direction: evalDir,
      currentMarketPrice: livePrice,
      referenceEntry: refEntry,
      entryZoneLow: zLow,
      entryZoneHigh: zHigh,
      stopLossReference: stopRef,
      targetReference: targetRef,
      atr14,
      maxEntryDeviationPct: cfg.risk.maxEntryDeviationPct,
      maxLateEntryChaseAtr: smc.maxLateEntryChaseAtr,
      minRiskReward: input.minRiskReward ?? cfg.risk.minRiskReward,
      structuralInvalidated: smcEval.structuralBreached || smcEval.opposingChoch,
    });

  const staleBars =
    smcEval.barsSinceEvent !== null && smcEval.barsSinceEvent > smc.earlySetupExpiryBars;

  const htfBiasAligned =
    Boolean(mtf) &&
    mtf?.higher.dataQualityStatus === 'PASS' &&
    mtf?.primary.dataQualityStatus === 'PASS' &&
    mtf?.higher.bias === expectedBias &&
    mtf?.primary.bias === expectedBias;

  const chochOnlyWithoutDisplacement =
    smcEval.chochConfirmed &&
    !smcEval.bosConfirmed &&
    smc.requireDisplacementForChoch &&
    !smcEval.displacementObserved;

  const sweepOnly =
    smcEval.alignedSweepPresent &&
    !smcEval.chochConfirmed &&
    !smcEval.bosConfirmed &&
    !smcEval.breakoutConfirmed;

  const pd = structure.premiumDiscount ?? null;
  const pdAligned = !pd ? true : isLong ? pd.alignedForLong : pd.alignedForShort;
  const pdGateOk = smc.requirePremiumDiscountAlignment ? pdAligned : true;
  const mtfLiqAligned = input.mtfLiquidity ? input.mtfLiquidity.alignedForDirection : true;
  const retestRequired = cfg.strategy.structureConfirmationMode === 'RETEST_REQUIRED';

  const triggerReasons: string[] = [];
  const missingConfirmations: string[] = [];

  if (smcEval.alignedSweepPresent) {
    triggerReasons.push(`Aligned ${isLong ? 'SELL_SIDE' : 'BUY_SIDE'} liquidity sweep reclaimed`);
  }
  if (smcEval.chochConfirmed) {
    triggerReasons.push(`${expectedBias} CHOCH observed on closed candles`);
  }
  if (smcEval.bosConfirmed) {
    triggerReasons.push(`${expectedBias} BOS confirmed on closed candles`);
  }
  if (smcEval.displacementObserved) {
    triggerReasons.push(`Strong displacement impulse candle confirmed`);
  }
  if (smcEval.orderBlockCandidate) {
    triggerReasons.push(
      `Order Block candidate [${smcEval.orderBlockCandidate.zoneLow}–${smcEval.orderBlockCandidate.zoneHigh}] (${smcEval.orderBlockCandidate.status})`
    );
  }
  if (smcEval.activeFvg) {
    triggerReasons.push(`Active ${smcEval.activeFvg.direction} FVG [${smcEval.activeFvg.low}–${smcEval.activeFvg.high}]`);
  }
  if (smcEval.retestConfirmed) {
    triggerReasons.push(smcEval.retestDetail);
  }

  if (sweepOnly) missingConfirmations.push('Liquidity sweep alone — awaiting CHOCH/BOS structural confirmation');
  if (chochOnlyWithoutDisplacement) missingConfirmations.push('CHOCH observed without required displacement impulse');
  if (!smcEval.bosConfirmed) missingConfirmations.push('BOS continuation not yet confirmed');
  if (!smcEval.retestConfirmed) missingConfirmations.push('Post-breakout retest & hold not yet formed');
  if (!htfBiasAligned) missingConfirmations.push('Higher-timeframe bias not yet aligned');
  if (hierarchicalBlocked && hierGate) missingConfirmations.push(hierGate.reason);
  if (!pdGateOk) missingConfirmations.push(`Price outside favorable ${isLong ? 'Discount' : 'Premium'} dealing zone`);
  if (lateEntry.isLateEntry) missingConfirmations.push(...lateEntry.reasons);

  // Determine exact 11-state EarlySetupState
  let state: EarlySetupState;
  const strategyExplicitlyPassed = input.strategyPassed ?? false;
  const entryPrecisionReady = entryPrecision ? entryPrecision.entryReady : true;
  const rvol = technical.volume.relativeVolume;
  const volumeOk = rvol !== null && rvol >= cfg.strategy.minRelativeVolume;

  if (
    smcEval.structuralBreached ||
    smcEval.opposingChoch ||
    smcEval.failedBreakoutDetected ||
    smcEval.failedRetestDetected ||
    lateEntry.structureInvalidated
  ) {
    state = 'INVALIDATED';
    if (smcEval.failedBreakoutReason) blockingReasons.push(smcEval.failedBreakoutReason);
    if (smcEval.failedRetestDetected) blockingReasons.push(smcEval.retestDetail);
    if (smcEval.opposingChoch) blockingReasons.push(`Opposing ${isLong ? 'BEARISH' : 'BULLISH'} CHOCH invalidated structure`);
  } else if (
    staleBars ||
    lateEntry.priceMovedTooFarFromZone ||
    lateEntry.entryDeviationExceeded ||
    lateEntry.rewardRiskInvalid
  ) {
    state = 'EXPIRED';
    if (staleBars) {
      blockingReasons.push(`Setup aged ${smcEval.barsSinceEvent} bars (> ${smc.earlySetupExpiryBars} window)`);
    }
    blockingReasons.push(...lateEntry.reasons);
  } else if (sweepOnly) {
    // Requirement: "A liquidity sweep alone must never generate a confirmed signal."
    state = 'LIQUIDITY_EVENT_DETECTED';
  } else if (smcEval.chochConfirmed && !smcEval.bosConfirmed && (chochOnlyWithoutDisplacement || !strategyExplicitlyPassed || !entryPrecisionReady)) {
    // Requirement: "A CHOCH alone must not guarantee reversal."
    state = 'CHOCH_OBSERVED';
  } else if (
    !hierarchicalBlocked &&
    htfBiasAligned &&
    smcEval.structureConfirmed &&
    !chochOnlyWithoutDisplacement &&
    smcEval.breakoutConfirmed &&
    (!retestRequired || smcEval.retestConfirmed) &&
    pdGateOk &&
    mtfLiqAligned &&
    !lateEntry.isLateEntry &&
    (entryPrecision ? entryPrecision.entryReady : strategyExplicitlyPassed && volumeOk)
  ) {
    state = 'ENTRY_READY';
  } else if (smcEval.bosConfirmed && !smcEval.breakoutConfirmed) {
    state = 'BOS_CONFIRMED';
  } else if (smcEval.breakoutConfirmed && !smcEval.retestConfirmed) {
    state =
      retestRequired || (smcEval.barsSinceEvent !== null && smcEval.barsSinceEvent >= 1)
        ? 'WAITING_FOR_RETEST'
        : 'BREAKOUT_CONFIRMED';
  } else if (smcEval.retestConfirmed) {
    state =
      htfBiasAligned && !hierarchicalBlocked
        ? 'WAITING_FOR_ENTRY_TRIGGER'
        : 'RETEST_CONFIRMED';
  } else {
    state = 'WAITING_FOR_ENTRY_TRIGGER';
  }

  const isConfirmedSignalCandidate =
    state === 'ENTRY_READY' &&
    !hierarchicalBlocked &&
    !lateEntry.isLateEntry &&
    !sweepOnly &&
    !chochOnlyWithoutDisplacement &&
    !smcEval.failedBreakoutDetected &&
    !smcEval.failedRetestDetected;

  const isEarlySetupOnly = !isConfirmedSignalCandidate;

  const setupQuality = buildSetupQualityAssessment({
    state,
    direction: evalDir,
    hierarchicalDecision,
    hierarchicalAllowed: !hierarchicalBlocked,
    htfBiasAligned,
    structureConfirmed: smcEval.structureConfirmed && !chochOnlyWithoutDisplacement,
    bosConfirmed: smcEval.bosConfirmed,
    chochConfirmed: smcEval.chochConfirmed,
    failedBreakoutDetected: smcEval.failedBreakoutDetected,
    displacementObserved: smcEval.displacementObserved,
    hasObOrFvg: Boolean(smcEval.orderBlockCandidate || smcEval.activeFvg),
    alignedSweepPresent: smcEval.alignedSweepPresent,
    invalidSweepPresent,
    retestConfirmed: smcEval.retestConfirmed,
    failedRetestDetected: smcEval.failedRetestDetected,
    pdAligned,
    mtfLiqAligned,
    isLateEntry: lateEntry.isLateEntry,
    blockingReasons,
  });

  const WATCHLIST_ALERT_STATES = new Set<EarlySetupState>([
    'LIQUIDITY_EVENT_DETECTED',
    'CHOCH_OBSERVED',
    'BOS_CONFIRMED',
    'BREAKOUT_CONFIRMED',
    'WAITING_FOR_RETEST',
    'RETEST_CONFIRMED',
    'WAITING_FOR_ENTRY_TRIGGER',
  ]);

  const earlySetupAlertEligible =
    isEarlySetupOnly &&
    WATCHLIST_ALERT_STATES.has(state) &&
    !hierarchicalBlocked &&
    !smcEval.failedBreakoutDetected &&
    !smcEval.failedRetestDetected &&
    !lateEntry.isLateEntry &&
    setupQuality.score >= 35;

  const uniqueBlocking = Array.from(new Set(blockingReasons));

  return {
    state,
    candidateDirection: evalDir,
    isEarlySetupOnly,
    isConfirmedSignalCandidate,
    earlySetupAlertEligible,
    triggerReasons,
    missingConfirmations,
    blockingReasons: uniqueBlocking,
    displacementObserved: smcEval.displacementObserved,
    failedBreakoutDetected: smcEval.failedBreakoutDetected,
    failedRetestDetected: smcEval.failedRetestDetected,
    orderBlockCandidate: smcEval.orderBlockCandidate,
    activeFvg: smcEval.activeFvg,
    premiumDiscount: pd,
    lateEntry,
    setupQuality,
    hierarchicalRegimeDecision: hierarchicalDecision,
    explanation: setupQuality.explanation,
    evaluatedAt,
    signal_approved: false,
    execution_enabled: false,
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

  // Early Setup & SMC Intelligence layer evaluation
  const earlySetup = detectEarlySetupLayer({
    closedCandles: input.closedCandles,
    technical: input.technical,
    structure: input.structure,
    mtf: input.mtf,
    marketRegime: input.marketRegime,
    hierarchicalRegime: input.hierarchicalRegime,
    liquidityIntelligence: input.liquidityIntelligence,
    mtfLiquidity: input.mtfLiquidity,
    entryPrecision: input.entryPrecision,
    riskPlan: input.riskPlan,
    candidateDirection,
    strategyPassed: status === 'PASS' && candidateDirection !== 'NONE',
    longPassedCount: longEvaluation.passedCount,
    shortPassedCount: shortEvaluation.passedCount,
    currentMarketPrice: input.currentMarketPrice,
    minRiskReward: input.minRiskReward,
    config,
    nowMs: input.nowMs,
  });

  // Fail-closed guards: never confirm strategy if false breakout, failed retest, late entry, or opposing 1H/15M trend regime (4H is optional context only)
  if (candidateDirection !== 'NONE') {
    if (earlySetup.failedBreakoutDetected) {
      status = 'FAIL';
      rejectionReasons.push(
        `False breakout detected: ${earlySetup.blockingReasons[0] ?? earlySetup.explanation}`
      );
      candidateDirection = 'NONE';
    } else if (earlySetup.failedRetestDetected) {
      status = 'FAIL';
      rejectionReasons.push('Failed retest detected on closed candles');
      candidateDirection = 'NONE';
    } else if (earlySetup.lateEntry.isLateEntry) {
      status = 'FAIL';
      rejectionReasons.push(
        `Late entry / anti-chasing filter: ${earlySetup.lateEntry.reasons[0] ?? 'Entry window missed'}`
      );
      candidateDirection = 'NONE';
    } else if (input.hierarchicalRegime && earlySetup.blockingReasons.length > 0 && !earlySetup.isConfirmedSignalCandidate) {
      status = 'FAIL';
      rejectionReasons.push(earlySetup.blockingReasons[0]);
      candidateDirection = 'NONE';
    }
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
    earlySetup,
    setupQuality: earlySetup.setupQuality,
    configHash,
    configSnapshot: { ...config.strategy },
    evaluatedAt: nowIso,
    signal_approved: false,
    execution_enabled: false,
  };
}


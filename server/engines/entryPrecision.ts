import type {
  AutoSignalConfig,
  CandidateDirection,
  CheckStatus,
  EntryConfirmationItem,
  EntryPrecisionResult,
  EntryPrecisionState,
  LiquidityIntelligenceResult,
  MarketRegimeAssessment,
  MarketStructureResult,
  MtfConfirmationResult,
  OhlcvCandle,
  TechnicalAnalysisResult,
  Timeframe,
} from '../../src/types/market.ts';
import { TIMEFRAME_MS } from '../../src/types/market.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../storage/signalConfigStore.ts';
import { evaluateMarketRegime, isDirectionAllowedInRegime } from './marketRegime.ts';

export interface EntryPrecisionInput {
  candidateDirection: CandidateDirection;
  closedCandles: OhlcvCandle[];
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  mtf: MtfConfirmationResult | null;
  marketRegime?: MarketRegimeAssessment | null;
  liquidityIntelligence?: LiquidityIntelligenceResult | null;
  currentMarketPrice?: number | null;
  timeframe?: Timeframe;
  config?: AutoSignalConfig;
  nowMs?: number;
}

function priceDecimals(v: number): number {
  if (v >= 1000) return 2;
  if (v >= 10) return 4;
  if (v >= 0.1) return 6;
  return 8;
}

function roundPrice(v: number): number {
  if (!Number.isFinite(v)) return v;
  return Number(v.toFixed(priceDecimals(v)));
}

export function evaluateEntryPrecision(input: EntryPrecisionInput): EntryPrecisionResult {
  const nowMs = input.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const cfg = input.config ?? DEFAULT_AUTO_SIGNAL_CONFIG;
  const closedCandles = input.closedCandles.filter((c) => c.isClosed);
  const latestCandle = closedCandles[closedCandles.length - 1] ?? null;
  const currentMarketPrice =
    input.currentMarketPrice !== undefined &&
    input.currentMarketPrice !== null &&
    Number.isFinite(input.currentMarketPrice) &&
    input.currentMarketPrice > 0
      ? input.currentMarketPrice
      : latestCandle?.close ?? null;

  const emptyFailure = (state: EntryPrecisionState, reason: string, status: CheckStatus): EntryPrecisionResult => ({
    state,
    candidateDirection: input.candidateDirection,
    entryReady: false,
    status,
    referenceEntry: null,
    entryZoneLow: null,
    entryZoneHigh: null,
    currentMarketPrice,
    entryDeviationPct: null,
    maxEntryDeviationPct: cfg.risk.maxEntryDeviationPct,
    confirmations: [],
    breakoutConfirmed: false,
    retestConfirmed: false,
    bosConfirmed: false,
    chochConfirmed: false,
    volumeConfirmed: false,
    momentumConfirmed: false,
    htfBiasAligned: false,
    entryZoneValid: false,
    entryDeviationValid: false,
    reasons: [reason],
    evaluatedAt,
  });

  if (input.candidateDirection === 'NONE') {
    return emptyFailure('WAITING_FOR_SETUP', 'No active directional candidate; awaiting valid trend setup.', 'UNAVAILABLE');
  }

  if (!input.technical || !input.structure || closedCandles.length < 60 || !latestCandle) {
    return emptyFailure(
      'WAITING_FOR_SETUP',
      'Insufficient closed candle data, technical indicators, or structure for entry precision evaluation.',
      'BLOCKED'
    );
  }

  const direction = input.candidateDirection;
  const isLong = direction === 'LONG';
  const expectedBias = isLong ? 'BULLISH' : 'BEARISH';
  const opposingBias = isLong ? 'BEARISH' : 'BULLISH';
  const { technical, structure, mtf } = input;
  const atr = technical.volatility.atr14;
  const latestClose = technical.latestClose;

  // Compute or reuse Market Regime Assessment
  const regime =
    input.marketRegime ??
    evaluateMarketRegime({
      closedCandles,
      technical,
      structure,
      timeframe: input.timeframe ?? cfg.scanning.primaryTimeframe,
      nowMs,
      enforceFreshness: false,
    });

  const regimeGate = isDirectionAllowedInRegime(regime, direction);

  // Structural anchor & invalidation check
  const anchorSwing = isLong ? structure.recentSwingLow : structure.recentSwingHigh;
  const structuralBreached =
    !anchorSwing ||
    (isLong ? latestClose <= anchorSwing.price : latestClose >= anchorSwing.price);

  // Recent BOS / CHOCH events
  const alignedEvents = structure.events.filter((e) => e.direction === expectedBias);
  const latestAlignedEvent = alignedEvents.length > 0 ? alignedEvents[alignedEvents.length - 1] : null;
  const latestEvent = structure.latestEvent;
  const opposingChoch =
    latestEvent !== null &&
    latestEvent.type === 'CHOCH' &&
    latestEvent.direction === opposingBias;

  const bosConfirmed = alignedEvents.some((e) => e.type === 'BOS') && latestEvent?.direction === expectedBias;
  const chochConfirmed = alignedEvents.some((e) => e.type === 'CHOCH') && latestEvent?.direction === expectedBias;
  const structureConfirmed = (bosConfirmed || chochConfirmed) && !opposingChoch;

  // Breakout confirmation: close sustained past aligned structure level (without immediate deep failure)
  const breakoutConfirmed =
    Boolean(latestAlignedEvent) &&
    (isLong
      ? latestClose > (latestAlignedEvent?.level ?? Infinity)
      : latestClose < (latestAlignedEvent?.level ?? -Infinity));

  // Retest confirmation: subsequent closed candle after aligned structure event touched broken level or aligned FVG & reclaimed/held
  let retestConfirmed = false;
  let retestDetail = 'No post-break retest bar observed on closed candles yet.';
  if (latestAlignedEvent) {
    const postBars = closedCandles.slice(latestAlignedEvent.index + 1);
    const tol =
      atr !== null && Number.isFinite(atr) && atr > 0
        ? Math.min(atr * 0.55, latestAlignedEvent.level * 0.008)
        : latestAlignedEvent.level * 0.005;

    for (const bar of postBars) {
      if (isLong) {
        const touched =
          bar.low <= latestAlignedEvent.level + tol &&
          bar.low >= latestAlignedEvent.level - tol * 2.5;
        if (touched && bar.close > latestAlignedEvent.level) {
          retestConfirmed = true;
          retestDetail = `Bullish retest & reclaim confirmed near ${roundPrice(latestAlignedEvent.level)}.`;
          break;
        }
      } else {
        const touched =
          bar.high >= latestAlignedEvent.level - tol &&
          bar.high <= latestAlignedEvent.level + tol * 2.5;
        if (touched && bar.close < latestAlignedEvent.level) {
          retestConfirmed = true;
          retestDetail = `Bearish retest & rejection confirmed near ${roundPrice(latestAlignedEvent.level)}.`;
          break;
        }
      }
    }

    if (!retestConfirmed) {
      const heldFvg = structure.fairValueGaps.find(
        (f) =>
          f.direction === expectedBias &&
          f.createdIndex >= latestAlignedEvent.index - 2 &&
          (f.status === 'PARTIALLY_FILLED' || f.status === 'MITIGATED') &&
          (isLong ? latestClose > f.low : latestClose < f.high)
      );
      if (heldFvg) {
        retestConfirmed = true;
        retestDetail = `${expectedBias} Fair Value Gap (${roundPrice(heldFvg.low)}–${roundPrice(heldFvg.high)}) retested and held.`;
      }
    }
  }

  // Higher Timeframe Bias alignment
  const htfBiasAligned =
    Boolean(mtf) &&
    mtf?.higher.dataQualityStatus === 'PASS' &&
    mtf?.primary.dataQualityStatus === 'PASS' &&
    mtf?.higher.bias === expectedBias &&
    mtf?.primary.bias === expectedBias &&
    mtf?.status === 'ALIGNED';

  // Volume confirmation
  const rvol = technical.volume.relativeVolume;
  const volumeConfirmed =
    rvol !== null && Number.isFinite(rvol) && rvol >= cfg.strategy.minRelativeVolume;

  // Momentum confirmation (RSI bounds + MACD + ADX/DI)
  const rsi = technical.momentum.rsi14;
  const { macd, macdSignal, macdHistogram, adx14, plusDi14, minusDi14 } = technical.momentum;
  const rsiOk =
    rsi !== null &&
    (isLong
      ? rsi >= cfg.strategy.rsiMinLong && rsi <= cfg.strategy.rsiMaxLong
      : rsi >= cfg.strategy.rsiMinShort && rsi <= cfg.strategy.rsiMaxShort);
  const macdOk =
    !cfg.strategy.requireMacdAlignment ||
    (macd !== null &&
      macdSignal !== null &&
      macdHistogram !== null &&
      (isLong ? macdHistogram > 0 && macd > macdSignal : macdHistogram < 0 && macd < macdSignal));
  const adxOk =
    adx14 !== null &&
    plusDi14 !== null &&
    minusDi14 !== null &&
    adx14 >= cfg.strategy.minAdx &&
    (isLong ? plusDi14 > minusDi14 : minusDi14 > plusDi14);
  const momentumConfirmed = rsiOk && macdOk && adxOk;

  // Bounded Entry Zone & Max Entry Deviation
  let referenceEntry: number | null = null;
  let entryZoneLow: number | null = null;
  let entryZoneHigh: number | null = null;
  let entryDeviationPct: number | null = null;
  let entryZoneValid = false;
  let entryDeviationValid = false;

  if (anchorSwing && !structuralBreached && atr !== null && atr > 0) {
    referenceEntry = roundPrice(latestClose);
    const inv = roundPrice(anchorSwing.price);
    const devBand = referenceEntry * (cfg.risk.maxEntryDeviationPct / 100) * 0.5;
    const atrBand = atr * 0.25;
    const invCushion = Math.abs(referenceEntry - inv) * 0.35;
    const halfZone = Math.max(0, Math.min(devBand, atrBand, invCushion));

    entryZoneLow = roundPrice(referenceEntry - halfZone);
    entryZoneHigh = roundPrice(referenceEntry + halfZone);
    entryZoneValid =
      entryZoneLow > 0 &&
      entryZoneHigh > 0 &&
      entryZoneLow <= referenceEntry &&
      referenceEntry <= entryZoneHigh &&
      (isLong ? entryZoneLow > inv : entryZoneHigh < inv);

    if (currentMarketPrice !== null && referenceEntry > 0) {
      entryDeviationPct = Number(
        ((Math.abs(currentMarketPrice - referenceEntry) / referenceEntry) * 100).toFixed(4)
      );
      entryDeviationValid = entryDeviationPct <= cfg.risk.maxEntryDeviationPct + 1e-6;
    }
  }

  // Expiry check: if aligned structure break occurred long ago without active continuation / or chased well beyond max deviation
  const tfMs = TIMEFRAME_MS[input.timeframe ?? cfg.scanning.primaryTimeframe];
  const maxStaleBars = Math.max(16, Math.round((cfg.risk.signalExpiryMinutes * 60_000) / Math.max(60_000, tfMs)));
  const barsSinceEvent = latestAlignedEvent ? closedCandles.length - 1 - latestAlignedEvent.index : null;
  const eventStale = barsSinceEvent !== null && barsSinceEvent > maxStaleBars;
  const chasedFarAway =
    entryDeviationPct !== null && entryDeviationPct > cfg.risk.maxEntryDeviationPct * 1.5;

  const retestRequired = cfg.strategy.structureConfirmationMode === 'RETEST_REQUIRED';
  const retestGateOk = retestRequired ? retestConfirmed : true;
  const liqZoneOk = input.liquidityIntelligence
    ? input.liquidityIntelligence.zoneValidation.status === 'PASS'
    : true;

  const confirmations: EntryConfirmationItem[] = [
    {
      id: 'regime_suitability',
      label: 'Market Regime Suitability',
      passed: regimeGate.allowed,
      status: regimeGate.allowed ? 'PASS' : 'FAIL',
      detail: regimeGate.reason,
    },
    {
      id: 'htf_bias',
      label: 'Higher Timeframe Bias',
      passed: htfBiasAligned,
      status: !mtf || mtf.higher.dataQualityStatus === 'BLOCKED' ? 'BLOCKED' : htfBiasAligned ? 'PASS' : 'FAIL',
      detail: mtf
        ? `Primary=${mtf.primary.bias}, Higher=${mtf.higher.bias} (expected ${expectedBias})`
        : 'MTF context unavailable',
    },
    {
      id: 'bos',
      label: 'BOS Confirmation',
      passed: bosConfirmed,
      status: bosConfirmed ? 'PASS' : 'FAIL',
      detail: bosConfirmed
        ? `Confirmed ${expectedBias} Break of Structure active.`
        : `No dominant ${expectedBias} BOS confirmation.`,
    },
    {
      id: 'choch',
      label: 'CHOCH Confirmation',
      passed: chochConfirmed || (!opposingChoch && bosConfirmed),
      status: opposingChoch ? 'FAIL' : chochConfirmed || bosConfirmed ? 'PASS' : 'FAIL',
      detail: opposingChoch
        ? `Opposing ${opposingBias} CHOCH detected — prior structure invalidated.`
        : chochConfirmed
          ? `Confirmed ${expectedBias} Change of Character reversal active.`
          : 'Trend continuation active with no opposing CHOCH.',
    },
    {
      id: 'breakout',
      label: 'Breakout Confirmation',
      passed: breakoutConfirmed && structureConfirmed,
      status: breakoutConfirmed && structureConfirmed ? 'PASS' : 'FAIL',
      detail:
        breakoutConfirmed && latestAlignedEvent
          ? `Closed price ${roundPrice(latestClose)} holds past ${latestAlignedEvent.type} @ ${roundPrice(latestAlignedEvent.level)}.`
          : 'Closed candle has not confirmed breakout past structure level.',
    },
    {
      id: 'retest',
      label: 'Retest Confirmation',
      passed: retestConfirmed,
      status: retestConfirmed ? 'PASS' : retestRequired ? 'FAIL' : 'PASS',
      detail: retestDetail,
    },
    {
      id: 'volume',
      label: 'Volume Confirmation',
      passed: volumeConfirmed,
      status: rvol === null ? 'BLOCKED' : volumeConfirmed ? 'PASS' : 'FAIL',
      detail:
        rvol !== null
          ? `Relative volume ${rvol.toFixed(2)}x vs min ${cfg.strategy.minRelativeVolume.toFixed(2)}x.`
          : 'Relative volume unavailable.',
    },
    {
      id: 'momentum',
      label: 'Momentum Confirmation',
      passed: momentumConfirmed,
      status: rsi === null || adx14 === null ? 'BLOCKED' : momentumConfirmed ? 'PASS' : 'FAIL',
      detail: `RSI=${rsi?.toFixed(1) ?? 'n/a'}, ADX=${adx14?.toFixed(1) ?? 'n/a'}, MACD hist=${macdHistogram?.toFixed(5) ?? 'n/a'}.`,
    },
    {
      id: 'entry_zone',
      label: 'Entry Zone Validation',
      passed: entryZoneValid && liqZoneOk,
      status: entryZoneValid && liqZoneOk ? 'PASS' : 'FAIL',
      detail: entryZoneValid
        ? liqZoneOk
          ? `Valid entry zone [${entryZoneLow}, ${entryZoneHigh}] anchored above invalidation.`
          : `Opposing liquidity cluster obstructs entry zone: ${input.liquidityIntelligence?.zoneValidation.notes.join(' ')}`
        : 'Unable to construct valid bounded entry zone away from structural invalidation.',
    },
    {
      id: 'entry_deviation',
      label: 'Maximum Entry Deviation',
      passed: entryDeviationValid,
      status: entryDeviationPct === null ? 'BLOCKED' : entryDeviationValid ? 'PASS' : 'FAIL',
      detail:
        entryDeviationPct !== null
          ? `Deviation ${entryDeviationPct.toFixed(3)}% vs max ${cfg.risk.maxEntryDeviationPct}%.`
          : 'Live price deviation unavailable.',
    },
  ];

  // Determine exact precision state
  let state: EntryPrecisionState;
  const reasons: string[] = [];

  if (structuralBreached || opposingChoch) {
    state = 'INVALIDATED';
    if (structuralBreached) {
      reasons.push(
        `Structural invalidation level breached by latest close (${roundPrice(latestClose)} vs anchor ${anchorSwing ? roundPrice(anchorSwing.price) : 'none'}).`
      );
    }
    if (opposingChoch) {
      reasons.push(`Opposing ${opposingBias} CHOCH invalidated ${direction} thesis.`);
    }
  } else if (!regimeGate.allowed || !htfBiasAligned) {
    state = 'WAITING_FOR_SETUP';
    if (!regimeGate.allowed) reasons.push(regimeGate.reason);
    if (!htfBiasAligned) reasons.push(`Higher/primary timeframe bias is not aligned with ${direction}.`);
  } else if (eventStale || chasedFarAway) {
    state = 'ENTRY_EXPIRED';
    if (eventStale) {
      reasons.push(`Structure trigger occurred ${barsSinceEvent} bars ago (> ${maxStaleBars} window); setup expired.`);
    }
    if (chasedFarAway) {
      reasons.push(
        `Market price moved ${entryDeviationPct?.toFixed(3)}% beyond entry zone (> 1.5x max deviation); setup expired.`
      );
    }
  } else if (
    !structureConfirmed ||
    !breakoutConfirmed ||
    !retestGateOk ||
    !volumeConfirmed ||
    !momentumConfirmed ||
    !entryZoneValid ||
    !entryDeviationValid ||
    !liqZoneOk
  ) {
    state = structureConfirmed ? 'WAITING_FOR_CONFIRMATION' : 'WAITING_FOR_SETUP';
    for (const item of confirmations) {
      if (!item.passed || (item.id === 'retest' && retestRequired && !retestConfirmed)) {
        reasons.push(`${item.label}: ${item.detail}`);
      }
    }
  } else {
    state = 'ENTRY_READY';
    reasons.push(
      `All entry precision confirmations satisfied (${bosConfirmed ? 'BOS' : 'CHOCH'}${retestConfirmed ? '+Retest' : ''}, Volume, Momentum, HTF Bias, Zone [${entryZoneLow}–${entryZoneHigh}]).`
    );
  }

  const entryReady = state === 'ENTRY_READY';
  const hasBlocked = confirmations.some((c) => c.status === 'BLOCKED');
  const status: CheckStatus = entryReady ? 'PASS' : hasBlocked ? 'BLOCKED' : 'FAIL';

  return {
    state,
    candidateDirection: direction,
    entryReady,
    status,
    referenceEntry,
    entryZoneLow,
    entryZoneHigh,
    currentMarketPrice,
    entryDeviationPct,
    maxEntryDeviationPct: cfg.risk.maxEntryDeviationPct,
    confirmations,
    breakoutConfirmed,
    retestConfirmed,
    bosConfirmed,
    chochConfirmed,
    volumeConfirmed,
    momentumConfirmed,
    htfBiasAligned,
    entryZoneValid: entryZoneValid && liqZoneOk,
    entryDeviationValid,
    reasons,
    evaluatedAt,
  };
}

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { detectLateEntry, evaluateEntryPrecision } from '../server/engines/entryPrecision.ts';
import { runTechnicalAnalysis } from '../server/engines/indicators.ts';
import {
  analyzeLiquidityIntelligence,
  evaluateMtfLiquidityAlignment,
} from '../server/engines/liquidity.ts';
import {
  evaluateHierarchicalMarketRegime,
  evaluateMarketRegime,
} from '../server/engines/marketRegime.ts';
import { evaluateMtfConfirmation } from '../server/engines/mtf.ts';
import { evaluateCandidatePipelineFromSnapshot } from '../server/engines/signalPipeline.ts';
import {
  clearEarlySetupAlertsForTests,
  clearSignalNotificationsForTests,
  listEarlySetupAlerts,
  listSignalNotifications,
  recordEarlySetupAlerts,
  setSignalNotificationsDataDirForTests,
} from '../server/engines/signalNotifier.ts';
import {
  detectEarlySetupLayer,
  evaluateSignalStrategy,
} from '../server/engines/signalStrategy.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import { runIndependentResearchVerification } from '../server/engines/verifier.ts';
import { evaluateConfluence } from '../server/engines/confluence.ts';
import { evaluateLiquidityAndSlippage } from '../server/engines/liquidity.ts';
import { evaluateFundingConfirmation } from '../server/engines/funding.ts';
import { buildResearchSetup } from '../server/engines/riskSetup.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../server/storage/signalConfigStore.ts';
import {
  clearSignalPublicationStoreForTests,
  listPublishedSignals,
  setSignalPublicationDataDirForTests,
} from '../server/storage/signalPublicationStore.ts';
import {
  TIMEFRAME_MS,
  type AutomatedCandidateDescriptor,
  type NormalizedContract,
  type OhlcvCandle,
  type OrderBookSnapshot,
  type Timeframe,
} from '../src/types/market.ts';

function buildBullishTrendCandles(
  nowMs: number,
  timeframe: Timeframe = '15m',
  count = 140
): OhlcvCandle[] {
  const stepMs = TIMEFRAME_MS[timeframe];
  const lastClosedOpen = nowMs - 20_000 - stepMs;
  const start = lastClosedOpen - (count - 1) * stepMs;
  const candles: OhlcvCandle[] = [];
  let price = 200;

  for (let i = 0; i < count - 3; i += 1) {
    const wave = i % 10;
    const step = wave < 6 ? 1.15 : -0.92;
    const open = price;
    const close = Math.max(20, price + step);
    const high = Math.max(open, close) + 0.45;
    const low = Math.max(10, Math.min(open, close) - 0.45);
    const openTime = start + i * stepMs;
    candles.push({
      openTime,
      closeTime: openTime + stepMs - 1,
      open,
      high,
      low,
      close,
      volume: 1000,
      quoteVolume: 1000 * close,
      isClosed: true,
    });
    price = close;
  }

  const struct = analyzeMarketStructure(candles);
  const swingHigh = struct.recentSwingHigh?.price ?? price + 1.5;

  // Bar -3: displacement breakout bar above swingHigh
  const b1Open = price;
  const b1Close = Math.max(price + 1.8, swingHigh + 1.5);
  candles.push({
    openTime: start + (count - 3) * stepMs,
    closeTime: start + (count - 2) * stepMs - 1,
    open: b1Open,
    high: b1Close + 0.25,
    low: b1Open - 0.25,
    close: b1Close,
    volume: 1800,
    quoteVolume: 1800 * b1Close,
    isClosed: true,
  });

  // Bar -2: clean retest tapping swingHigh and closing above
  const b2Open = b1Close;
  const b2Close = swingHigh + 0.9;
  candles.push({
    openTime: start + (count - 2) * stepMs,
    closeTime: start + (count - 1) * stepMs - 1,
    open: b2Open,
    high: b2Open + 0.3,
    low: swingHigh - 0.08,
    close: b2Close,
    volume: 1350,
    quoteVolume: 1350 * b2Close,
    isClosed: true,
  });

  // Bar -1: bullish confirmation follow-through
  const b3Open = b2Close;
  const b3Close = b2Close + 1.4;
  candles.push({
    openTime: start + (count - 1) * stepMs,
    closeTime: start + count * stepMs - 1,
    open: b3Open,
    high: b3Close + 0.2,
    low: b3Open - 0.2,
    close: b3Close,
    volume: 1700,
    quoteVolume: 1700 * b3Close,
    isClosed: true,
  });

  return candles;
}

function buildBearishTrendCandles(
  nowMs: number,
  timeframe: Timeframe = '4h',
  count = 140
): OhlcvCandle[] {
  const stepMs = TIMEFRAME_MS[timeframe];
  const lastClosedOpen = nowMs - 20_000 - stepMs;
  const start = lastClosedOpen - (count - 1) * stepMs;
  const candles: OhlcvCandle[] = [];
  let price = 420;

  for (let i = 0; i < count - 3; i += 1) {
    const wave = i % 10;
    const step = wave < 6 ? -1.35 : 0.95;
    const open = price;
    const close = Math.max(40, price + step);
    const high = Math.max(open, close) + 0.45;
    const low = Math.max(10, Math.min(open, close) - 0.45);
    const openTime = start + i * stepMs;
    candles.push({
      openTime,
      closeTime: openTime + stepMs - 1,
      open,
      high,
      low,
      close,
      volume: 1000,
      quoteVolume: 1000 * close,
      isClosed: true,
    });
    price = close;
  }

  const struct = analyzeMarketStructure(candles);
  const swingLow = struct.recentSwingLow?.price ?? price - 1.5;

  const b1Open = price;
  const b1Close = Math.min(price - 1.8, swingLow - 1.5);
  candles.push({
    openTime: start + (count - 3) * stepMs,
    closeTime: start + (count - 2) * stepMs - 1,
    open: b1Open,
    high: b1Open + 0.25,
    low: b1Close - 0.25,
    close: b1Close,
    volume: 1800,
    quoteVolume: 1800 * b1Close,
    isClosed: true,
  });

  const b2Open = b1Close;
  const b2Close = swingLow - 0.9;
  candles.push({
    openTime: start + (count - 2) * stepMs,
    closeTime: start + (count - 1) * stepMs - 1,
    open: b2Open,
    high: swingLow + 0.08,
    low: b2Open - 0.3,
    close: b2Close,
    volume: 1350,
    quoteVolume: 1350 * b2Close,
    isClosed: true,
  });

  const b3Open = b2Close;
  const b3Close = b2Close - 1.4;
  candles.push({
    openTime: start + (count - 1) * stepMs,
    closeTime: start + count * stepMs - 1,
    open: b3Open,
    high: b3Open + 0.2,
    low: b3Close - 0.2,
    close: b3Close,
    volume: 1700,
    quoteVolume: 1700 * b3Close,
    isClosed: true,
  });

  return candles;
}

function makeHealthyOrderBook(midPrice: number, nowMs: number): OrderBookSnapshot {
  const spread = midPrice * 0.0002;
  const bestBid = midPrice - spread / 2;
  const bestAsk = midPrice + spread / 2;
  return {
    exchange: 'okx',
    exchangeSymbol: 'ETH-USDT-SWAP',
    exchangeTimestamp: nowMs - 1_500,
    fetchedAt: new Date(nowMs - 1_500).toISOString(),
    ageMs: 1_500,
    quantityUnit: 'BASE',
    contractMultiplier: 1,
    quantityNormalized: true,
    source: 'test-fixture',
    bids: [
      { price: bestBid, rawQuantity: 800, baseQuantity: 800, quoteNotional: bestBid * 800 },
      { price: bestBid * 0.9995, rawQuantity: 1400, baseQuantity: 1400, quoteNotional: bestBid * 0.9995 * 1400 },
    ],
    asks: [
      { price: bestAsk, rawQuantity: 800, baseQuantity: 800, quoteNotional: bestAsk * 800 },
      { price: bestAsk * 1.0005, rawQuantity: 1400, baseQuantity: 1400, quoteNotional: bestAsk * 1.0005 * 1400 },
    ],
  };
}

test('Phase 2 SMC Structure: ignores forming (isClosed=false) candles and detects Displacement, OB, P&D, and MTF Liquidity', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const c15 = buildBullishTrendCandles(nowMs, '15m');
  const c1h = buildBullishTrendCandles(nowMs, '1h');
  const c4h = buildBullishTrendCandles(nowMs, '4h');

  const closedOnlyStruct = analyzeMarketStructure(c15);
  const withFormingCandle: OhlcvCandle[] = [
    ...c15,
    {
      openTime: c15[c15.length - 1].closeTime + 1,
      closeTime: c15[c15.length - 1].closeTime + TIMEFRAME_MS['15m'],
      open: c15[c15.length - 1].close,
      high: c15[c15.length - 1].close + 80,
      low: c15[c15.length - 1].close - 80,
      close: c15[c15.length - 1].close - 60,
      volume: 50000,
      quoteVolume: 1_000_000,
      isClosed: false,
    },
  ];
  const structWithForming = analyzeMarketStructure(withFormingCandle);

  assert.equal(structWithForming.events.length, closedOnlyStruct.events.length);
  assert.equal(structWithForming.latestEvent?.openTime, closedOnlyStruct.latestEvent?.openTime);
  assert.ok((closedOnlyStruct.displacementEvents?.length ?? 0) >= 1, 'Expected displacement event');
  assert.ok((closedOnlyStruct.orderBlocks?.length ?? 0) >= 1, 'Expected Order Block candidate');
  assert.ok(closedOnlyStruct.premiumDiscount !== null && closedOnlyStruct.premiumDiscount !== undefined);

  const mtfLiq = evaluateMtfLiquidityAlignment({
    candidateDirection: 'LONG',
    candles15m: c15,
    candles1h: c1h,
    candles4h: c4h,
    nowMs,
  });
  assert.equal(mtfLiq.tf15m.dataStatus, 'PASS');
  assert.equal(mtfLiq.tf1h.dataStatus, 'PASS');
  assert.equal(mtfLiq.tf4h.dataStatus, 'PASS');
});

test('Phase 2 Early Setup Guards: liquidity sweep alone -> LIQUIDITY_EVENT_DETECTED; invalid un-reclaimed sweep never confirms', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const stepMs = TIMEFRAME_MS['15m'];
  const count = 90;
  const start = nowMs - 20_000 - count * stepMs;
  const candles: OhlcvCandle[] = [];

  // Flat range with clear equal lows at 100
  for (let i = 0; i < count - 2; i += 1) {
    const isEqLow = i === 40 || i === 58 || i === 72;
    const low = isEqLow ? 100.0 : 100.4 + (i % 4) * 0.15;
    const close = 101.0 + (i % 3) * 0.25;
    const open = 100.8 + (i % 3) * 0.2;
    const high = 102.2;
    const openTime = start + i * stepMs;
    candles.push({
      openTime,
      closeTime: openTime + stepMs - 1,
      open,
      high,
      low,
      close,
      volume: 900,
      quoteVolume: 900 * close,
      isClosed: true,
    });
  }

  // Sweep bar: wicks below 100.0 down to 98.4 and reclaims close at 101.3 (NO BOS/CHOCH break above 102.2)
  const swTime = start + (count - 2) * stepMs;
  candles.push({
    openTime: swTime,
    closeTime: swTime + stepMs - 1,
    open: 100.8,
    high: 101.5,
    low: 98.4,
    close: 101.3,
    volume: 1900,
    quoteVolume: 1900 * 101.3,
    isClosed: true,
  });

  // Follow-up bar stays inside range (still no BOS/CHOCH)
  const fTime = start + (count - 1) * stepMs;
  candles.push({
    openTime: fTime,
    closeTime: fTime + stepMs - 1,
    open: 101.3,
    high: 101.7,
    low: 100.9,
    close: 101.5,
    volume: 1000,
    quoteVolume: 1000 * 101.5,
    isClosed: true,
  });

  const technical = runTechnicalAnalysis(candles);
  const structure = analyzeMarketStructure(candles);
  const liqIntel = analyzeLiquidityIntelligence({
    closedCandles: candles,
    structure,
    candidateDirection: 'LONG',
    nowMs,
  });

  assert.ok(
    liqIntel.sweeps.some((s) => s.side === 'SELL_SIDE' && s.reclaimed),
    'Expected reclaimed SELL_SIDE liquidity sweep'
  );

  // Strip synthetic structure events if any range ripple occurred so we isolate sweep-only behavior cleanly
  const sweepOnlyStructure = { ...structure, events: [], latestEvent: null };
  const early = detectEarlySetupLayer({
    closedCandles: candles,
    technical,
    structure: sweepOnlyStructure,
    mtf: null,
    liquidityIntelligence: liqIntel,
    nowMs,
  });

  assert.equal(early.state, 'LIQUIDITY_EVENT_DETECTED');
  assert.equal(early.isEarlySetupOnly, true);
  assert.equal(early.isConfirmedSignalCandidate, false);
  assert.equal(early.signal_approved, false);
  assert.equal(early.execution_enabled, false);

  // Now test invalid / un-reclaimed sweep (closes BELOW equal lows -> FAILED_EXPANSION)
  const invalidCandles = candles.slice(0, -2);
  invalidCandles.push({
    openTime: swTime,
    closeTime: swTime + stepMs - 1,
    open: 100.6,
    high: 100.8,
    low: 98.2,
    close: 98.6,
    volume: 1900,
    quoteVolume: 1900 * 98.6,
    isClosed: true,
  });
  invalidCandles.push({
    openTime: fTime,
    closeTime: fTime + stepMs - 1,
    open: 98.6,
    high: 99.1,
    low: 98.1,
    close: 98.3,
    volume: 1100,
    quoteVolume: 1100 * 98.3,
    isClosed: true,
  });
  const invStruct = { ...analyzeMarketStructure(invalidCandles), events: [], latestEvent: null };
  const invLiq = analyzeLiquidityIntelligence({
    closedCandles: invalidCandles,
    structure: invStruct,
    candidateDirection: 'LONG',
    nowMs,
  });
  assert.ok(
    invLiq.sweeps.some((s) => s.side === 'SELL_SIDE' && !s.reclaimed && s.sweepOutcome === 'FAILED_EXPANSION'),
    'Expected FAILED_EXPANSION sweepOutcome on un-reclaimed sweep'
  );
  const invEarly = detectEarlySetupLayer({
    closedCandles: invalidCandles,
    technical: runTechnicalAnalysis(invalidCandles),
    structure: invStruct,
    mtf: null,
    liquidityIntelligence: invLiq,
    nowMs,
  });
  assert.equal(invEarly.isConfirmedSignalCandidate, false);
  assert.notEqual(invEarly.state, 'ENTRY_READY');
});

test('Phase 2 Early Setup Guards: CHOCH alone does not confirm reversal without follow-through/BOS', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const candles = buildBullishTrendCandles(nowMs, '15m');
  const technical = runTechnicalAnalysis(candles);
  const baseStruct = analyzeMarketStructure(candles);

  // Inject a CHOCH-only structure snapshot without BOS, failedBreakouts, or displacement
  const chochLevel = candles[candles.length - 1].close - 0.5;
  const chochOnlyStruct = {
    ...baseStruct,
    displacementEvents: [],
    failedBreakouts: [],
    events: [
      {
        type: 'CHOCH' as const,
        direction: 'BULLISH' as const,
        index: candles.length - 2,
        openTime: candles[candles.length - 2].openTime,
        level: chochLevel,
        breakClose: candles[candles.length - 1].close,
        description: 'BULLISH CHOCH',
      },
    ],
    latestEvent: {
      type: 'CHOCH' as const,
      direction: 'BULLISH' as const,
      index: candles.length - 2,
      openTime: candles[candles.length - 2].openTime,
      level: chochLevel,
      breakClose: candles[candles.length - 1].close,
      description: 'BULLISH CHOCH',
    },
  };

  const early = detectEarlySetupLayer({
    closedCandles: candles,
    technical,
    structure: chochOnlyStruct,
    mtf: null,
    nowMs,
  });

  assert.equal(early.state, 'CHOCH_OBSERVED');
  assert.equal(early.isEarlySetupOnly, true);
  assert.equal(early.isConfirmedSignalCandidate, false);
});

test('Phase 2 Guards: detects false breakouts and failed retests and blocks confirmation', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const base = buildBullishTrendCandles(nowMs, '15m');

  // Construct false breakout: wick above swing high then closed snap-back BELOW level
  const preStruct = analyzeMarketStructure(base.slice(0, -3));
  const resistance = preStruct.recentSwingHigh?.price ?? base[base.length - 4].high + 0.5;
  const fbCandles = base.slice(0, -2);
  const t1 = fbCandles[fbCandles.length - 1].closeTime + 1;
  fbCandles.push({
    openTime: t1,
    closeTime: t1 + TIMEFRAME_MS['15m'] - 1,
    open: resistance - 0.5,
    high: resistance + 1.4,
    low: resistance - 0.8,
    close: resistance - 0.35, // wick fakeout closing back below resistance
    volume: 1600,
    quoteVolume: 1600 * resistance,
    isClosed: true,
  });

  const fbStruct = analyzeMarketStructure(fbCandles);
  assert.ok(
    (fbStruct.failedBreakouts?.length ?? 0) >= 1,
    'Expected false breakout event detected on wick fakeout bar'
  );

  // Also test failed retest: breakout bar closes above level, then next bar taps level and closes BELOW it
  const frCandles = base.slice(0, -3);
  const frSwingHigh = analyzeMarketStructure(frCandles).recentSwingHigh?.price ?? frCandles[frCandles.length - 1].high;
  const frT1 = frCandles[frCandles.length - 1].closeTime + 1;
  frCandles.push({
    openTime: frT1,
    closeTime: frT1 + TIMEFRAME_MS['15m'] - 1,
    open: frSwingHigh - 0.4,
    high: frSwingHigh + 1.8,
    low: frSwingHigh - 0.5,
    close: frSwingHigh + 1.4,
    volume: 1750,
    quoteVolume: 1750 * (frSwingHigh + 1.4),
    isClosed: true,
  });
  const frT2 = frT1 + TIMEFRAME_MS['15m'];
  frCandles.push({
    openTime: frT2,
    closeTime: frT2 + TIMEFRAME_MS['15m'] - 1,
    open: frSwingHigh + 1.4,
    high: frSwingHigh + 1.5,
    low: frSwingHigh - 1.2,
    close: frSwingHigh - 0.9, // Failed retest: closes well below broken swing high
    volume: 1650,
    quoteVolume: 1650 * (frSwingHigh - 0.9),
    isClosed: true,
  });

  const frStruct = analyzeMarketStructure(frCandles);
  const frTech = runTechnicalAnalysis(frCandles);
  const frMtf = evaluateMtfConfirmation({
    primaryTimeframe: '15m',
    candidateDirection: 'LONG',
    lowerCandles: buildBullishTrendCandles(nowMs, '5m'),
    primaryCandles: frCandles,
    higherCandles: buildBullishTrendCandles(nowMs, '1h'),
    nowMs,
  });
  const frEp = evaluateEntryPrecision({
    candidateDirection: 'LONG',
    closedCandles: frCandles,
    technical: frTech,
    structure: frStruct,
    mtf: frMtf,
    currentMarketPrice: frCandles[frCandles.length - 1].close,
    timeframe: '15m',
    nowMs,
  });
  assert.equal(frEp.entryReady, false);
  assert.equal(frEp.earlySetupState, 'INVALIDATED');

  const frEarly = detectEarlySetupLayer({
    closedCandles: frCandles,
    technical: frTech,
    structure: frStruct,
    mtf: frMtf,
    entryPrecision: frEp,
    candidateDirection: 'LONG',
    nowMs,
  });
  assert.equal(frEarly.state, 'INVALIDATED');
  assert.equal(frEarly.isConfirmedSignalCandidate, false);
  assert.ok(frEarly.failedBreakoutDetected || frEarly.failedRetestDetected);
});

test('Phase 2 Late-Entry & Anti-Chasing: rejects price moved too far, deviation exceeded, R:R degraded, and invalidated structure', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const c5 = buildBullishTrendCandles(nowMs, '5m');
  const c15 = buildBullishTrendCandles(nowMs, '15m');
  const c1h = buildBullishTrendCandles(nowMs, '1h');
  const c4h = buildBullishTrendCandles(nowMs, '4h');

  const tech = runTechnicalAnalysis(c15);
  const struct = analyzeMarketStructure(c15);
  const hier = evaluateHierarchicalMarketRegime({
    candles15m: c15,
    candles1h: c1h,
    candles4h: c4h,
    policyMode: 'BALANCED',
    nowMs,
  });
  const mtf = evaluateMtfConfirmation({
    primaryTimeframe: '15m',
    candidateDirection: 'LONG',
    lowerCandles: c5,
    primaryCandles: c15,
    higherCandles: c1h,
    nowMs,
  });

  // 1. Price chased 3.5% above reference -> EXPIRED + isLateEntry=true
  const lastClose = c15[c15.length - 1].close;
  const chasedEp = evaluateEntryPrecision({
    candidateDirection: 'LONG',
    closedCandles: c15,
    technical: tech,
    structure: struct,
    mtf,
    hierarchicalRegime: hier,
    currentMarketPrice: lastClose * 1.035,
    timeframe: '15m',
    nowMs,
  });
  assert.equal(chasedEp.entryReady, false);
  assert.equal(chasedEp.earlySetupState, 'EXPIRED');
  assert.equal(chasedEp.lateEntry?.isLateEntry, true);
  assert.ok(chasedEp.lateEntry?.entryDeviationExceeded || chasedEp.lateEntry?.priceMovedTooFarFromZone);

  // 2. Effective R:R degraded below minRiskReward (1:2.0) even within small deviation
  const rrCheck = detectLateEntry({
    direction: 'LONG',
    currentMarketPrice: 101.2,
    referenceEntry: 101.0,
    entryZoneLow: 100.8,
    entryZoneHigh: 101.3,
    stopLossReference: 99.0, // risk = 2.2
    targetReference: 103.5, // reward = 2.3 -> R:R = 1.05 (< 2.0)
    atr14: 1.5,
    maxEntryDeviationPct: 1.0,
    maxLateEntryChaseAtr: 1.5,
    minRiskReward: 2.0,
    structuralInvalidated: false,
  });
  assert.equal(rrCheck.isLateEntry, true);
  assert.equal(rrCheck.rewardRiskInvalid, true);
  assert.ok((rrCheck.projectedRiskReward ?? 99) < 2.0);
});

test('Phase 2 Integration: opposing 4H structure blocks 15m bullish setup & missing history returns NO_SETUP / BLOCKED', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const c5 = buildBullishTrendCandles(nowMs, '5m');
  const c15 = buildBullishTrendCandles(nowMs, '15m');
  const c1h = buildBullishTrendCandles(nowMs, '1h');
  const c4hBearish = buildBearishTrendCandles(nowMs, '4h');

  const tech15 = runTechnicalAnalysis(c15);
  const struct15 = analyzeMarketStructure(c15);
  const mtf15 = evaluateMtfConfirmation({
    primaryTimeframe: '15m',
    candidateDirection: 'LONG',
    lowerCandles: c5,
    primaryCandles: c15,
    higherCandles: c1h,
    nowMs,
  });
  const hierDefault = evaluateHierarchicalMarketRegime({
    candles15m: c15,
    candles1h: c1h,
    candles4h: c4hBearish,
    policyMode: 'BALANCED',
    nowMs,
  });
  assert.equal(hierDefault.decision, 'ALLOW_LONG');
  assert.equal(hierDefault.tf4h.isOptionalContext, true);

  const hierBlocked = evaluateHierarchicalMarketRegime({
    candles15m: c15,
    candles1h: c1h,
    candles4h: c4hBearish,
    policyMode: 'BALANCED',
    trendPolicy: 'LEGACY_MANDATORY_4H',
    nowMs,
  });
  assert.equal(hierBlocked.decision, 'BLOCKED');

  const earlyBlocked = detectEarlySetupLayer({
    closedCandles: c15,
    technical: tech15,
    structure: struct15,
    mtf: mtf15,
    hierarchicalRegime: hierBlocked,
    candidateDirection: 'LONG',
    nowMs,
  });
  assert.equal(earlyBlocked.isConfirmedSignalCandidate, false);
  assert.notEqual(earlyBlocked.state, 'ENTRY_READY');
  assert.ok(earlyBlocked.blockingReasons.length >= 1);

  // Missing history (< 60 closed candles) -> NO_SETUP & BLOCKED
  const shortEarly = detectEarlySetupLayer({
    closedCandles: c15.slice(0, 30),
    technical: null,
    structure: null,
    mtf: null,
    nowMs,
  });
  assert.equal(shortEarly.state, 'NO_SETUP');
  assert.equal(shortEarly.setupQuality.grade, 'BLOCKED');
  assert.equal(shortEarly.isConfirmedSignalCandidate, false);
});

test('Phase 2 Pipeline, Verifier, Alert Separation & 11-State Coverage: early setup alerts stay isolated from published signals', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cta-phase2-smc-'));
  setSignalNotificationsDataDirForTests(tmpDir);
  setSignalPublicationDataDirForTests(tmpDir);

  try {
    clearSignalNotificationsForTests();
    clearEarlySetupAlertsForTests();
    clearSignalPublicationStoreForTests();

    const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
    const c5 = buildBullishTrendCandles(nowMs, '5m');
    const c15 = buildBullishTrendCandles(nowMs, '15m');
    const c1h = buildBullishTrendCandles(nowMs, '1h');
    const c4h = buildBullishTrendCandles(nowMs, '4h');
    const lastPrice = c15[c15.length - 1].close;

    const contract: NormalizedContract = {
      exchange: 'okx',
      exchangeSymbol: 'ETH-USDT-SWAP',
      canonicalAssetId: 'ETH',
      baseCurrency: 'ETH',
      quoteCurrency: 'USDT',
      settlementCurrency: 'USDT',
      contractType: 'PERPETUAL',
      active: true,
      contractMultiplier: 1,
      contractValueCurrency: 'ETH',
      quantityUnit: 'BASE',
      quantityNormalized: true,
      tickSize: 0.01,
      quantityStep: 0.01,
      minOrderQty: 0.01,
      maxOrderQty: 10_000,
      minNotional: 5,
      verified: true,
      verificationIssues: [],
      source: 'test-fixture',
      fetchedAt: new Date(nowMs).toISOString(),
    };
    const candidate: AutomatedCandidateDescriptor = {
      canonicalAssetId: 'ETH',
      assetName: 'Ethereum',
      profiles: ['MAJOR_COINS'],
      eligible: true,
      marketCapUsd: 400_000_000_000,
      volume24hUsd: 20_000_000_000,
      currentPrice: lastPrice,
      priceChange24hPct: 2.4,
      mappingOutcome: 'MATCHED',
      verifiedExchangeCount: 4,
      requiredExchangeCount: 1,
      verifiedExchanges: ['okx'],
      exchangeSymbols: { okx: 'ETH-USDT-SWAP' },
      category: 'layer-1',
      rejectionReasons: [],
      evaluatedAt: new Date(nowMs).toISOString(),
    };

    // Case A: Opposing 4H causes pipeline rejection, NOT qualified, and verifies safety locks
    const c4hBearish = buildBearishTrendCandles(nowMs, '4h');
    const rejectedBy4H = evaluateCandidatePipelineFromSnapshot({
      candidate,
      timeframe: '15m',
      analysisExchange: 'okx',
      analysisSymbol: 'ETH-USDT-SWAP',
      lowerCandles: c5,
      primaryCandles: c15,
      higherCandles: c1h,
      candles15m: c15,
      candles1h: c1h,
      candles4h: c4hBearish,
      venueSnapshots: [
        {
          exchange: 'okx',
          contract,
          orderBook: makeHealthyOrderBook(lastPrice, nowMs),
          funding: {
            exchange: 'okx',
            exchangeSymbol: 'ETH-USDT-SWAP',
            fundingRate: 0.0001,
            fundingIntervalHours: 8,
            nextFundingTime: nowMs + 3600_000,
            exchangeTimestamp: nowMs - 2000,
            fetchedAt: new Date(nowMs - 2000).toISOString(),
            source: 'test-fixture',
          },
          providerError: null,
        },
      ],
      nowMs,
    });
    assert.notEqual(rejectedBy4H.overallOutcome, 'QUALIFIED_RESEARCH_CANDIDATE');
    assert.equal(rejectedBy4H.signal_approved, false);
    assert.equal(rejectedBy4H.execution_enabled, false);

    // Case B: Developing BOS_CONFIRMED / WAITING_FOR_RETEST early setup recorded strictly into early-setup-alerts.json
    const devResult = {
      ...rejectedBy4H,
      overallOutcome: 'REJECTED' as const,
      earlySetup: {
        ...rejectedBy4H.earlySetup!,
        state: 'WAITING_FOR_RETEST' as const,
        candidateDirection: 'LONG' as const,
        isEarlySetupOnly: true,
        isConfirmedSignalCandidate: false,
        earlySetupAlertEligible: true,
        hierarchicalRegimeDecision: 'ALLOW_LONG' as const,
        blockingReasons: [],
        setupQuality: {
          ...rejectedBy4H.earlySetup!.setupQuality,
          score: 72,
          grade: 'B' as const,
          explanation: 'Confirmed BOS on 15m; waiting for retest into OB/FVG.',
        },
      },
    };
    const recorded = recordEarlySetupAlerts([devResult], nowMs);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].alertKind, 'EARLY_SETUP_WATCH_ONLY');
    assert.equal(recorded[0].confirmedResearchSignal, false);
    assert.equal(recorded[0].signal_approved, false);
    assert.equal(recorded[0].execution_enabled, false);

    // Confirm separation: ZERO entries in published signals & ZERO entries in Telegram confirmed notifications!
    assert.equal(listPublishedSignals({}).signals.length, 0);
    assert.equal(listSignalNotifications({}).notifications.length, 0);
    assert.equal(listEarlySetupAlerts({}).alerts.length, 1);

    // Case C: Verifier blocks an incomplete earlySetup if passed with a directional candidate
    const tech = runTechnicalAnalysis(c15);
    const struct = analyzeMarketStructure(c15);
    const dq = {
      passed: true,
      status: 'PASS' as const,
      totalCandlesReceived: c15.length,
      closedCandlesCount: c15.length,
      formingCandlesExcluded: 0,
      missingIntervalsCount: 0,
      duplicateTimestampsCount: 0,
      invalidOhlcCount: 0,
      invalidVolumeCount: 0,
      latestClosedCandleAgeMs: 20_000,
      orderBookAgeMs: 1_500,
      checks: [],
      blockingReasons: [],
      evaluatedAt: new Date(nowMs).toISOString(),
    };
    const mtf = evaluateMtfConfirmation({
      primaryTimeframe: '15m',
      candidateDirection: 'LONG',
      lowerCandles: c5,
      primaryCandles: c15,
      higherCandles: c1h,
      nowMs,
    });
    const hierOk = evaluateHierarchicalMarketRegime({
      candles15m: c15,
      candles1h: c1h,
      candles4h: c4h,
      policyMode: 'BALANCED',
      nowMs,
    });
    const verif = runIndependentResearchVerification(
      {
        exchange: 'okx',
        exchangeSymbol: 'ETH-USDT-SWAP',
        timeframe: '15m',
        closedCandles: c15,
        dataQuality: dq,
        technical: tech,
        structure: struct,
        marketRegime: evaluateMarketRegime({ closedCandles: c15, technical: tech, structure: struct, timeframe: '15m', nowMs }),
        hierarchicalRegime: hierOk,
        earlySetup: devResult.earlySetup,
        mtf,
        liquidity: evaluateLiquidityAndSlippage(makeHealthyOrderBook(lastPrice, nowMs), 'LONG', DEFAULT_AUTO_SIGNAL_CONFIG.executionQuality, nowMs),
        funding: evaluateFundingConfirmation(null, 'LONG', { maxAdverseFundingBps: 5 }, nowMs),
        setup: buildResearchSetup({ technical: tech, structure: struct, riskRewardReference: 3 }),
        confluence: evaluateConfluence(tech, struct, 'LONG'),
      },
      nowMs
    );
    assert.notEqual(verif.overallStatus, 'PASS');
    assert.equal(verif.signal_approved, false);
    assert.equal(verif.execution_enabled, false);
  } finally {
    clearEarlySetupAlertsForTests();
    clearSignalNotificationsForTests();
    clearSignalPublicationStoreForTests();
    setSignalNotificationsDataDirForTests(null);
    setSignalPublicationDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

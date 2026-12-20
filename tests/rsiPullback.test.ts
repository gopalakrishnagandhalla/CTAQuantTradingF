import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateConfluence } from '../server/engines/confluence.ts';
import { validateMarketDataQuality } from '../server/engines/dataQuality.ts';
import { evaluateEntryPrecision } from '../server/engines/entryPrecision.ts';
import { DEFAULT_FUNDING_CONFIG, evaluateFundingConfirmation } from '../server/engines/funding.ts';
import { runTechnicalAnalysis } from '../server/engines/indicators.ts';
import { DEFAULT_LIQUIDITY_CONFIG, evaluateLiquidityAndSlippage } from '../server/engines/liquidity.ts';
import { evaluateMtfConfirmation } from '../server/engines/mtf.ts';
import { buildResearchSetup } from '../server/engines/riskSetup.ts';
import { evaluateCandidatePipelineFromSnapshot } from '../server/engines/signalPipeline.ts';
import { evaluateSignalStrategy } from '../server/engines/signalStrategy.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import type { VenueSnapshotInput } from '../server/engines/venueSelector.ts';
import { runIndependentResearchVerification } from '../server/engines/verifier.ts';
import {
  computeAutoSignalConfigHash,
  DEFAULT_AUTO_SIGNAL_CONFIG,
  loadAutoSignalConfig,
  saveAutoSignalConfig,
  setSignalConfigDataDirForTests,
  validateAutoSignalConfig,
} from '../server/storage/signalConfigStore.ts';
import {
  SUPPORTED_EXCHANGES,
  TIMEFRAME_MS,
  type AutomatedCandidateDescriptor,
  type AutoSignalConfig,
  type ExchangeId,
  type FundingSnapshot,
  type NormalizedContract,
  type OhlcvCandle,
  type OrderBookSnapshot,
  type Timeframe,
} from '../src/types/market.ts';

/**
 * SYNTHETIC TEST FIXTURE BUILDER (NOT LIVE MARKET DATA).
 * Produces deterministic closed candles with clear trend, EMA alignment, MACD,
 * ADX/+DI/-DI, BOS swing structure, and optional breakout/breakdown retest.
 */
function buildSyntheticTrendCandles(params: {
  count: number;
  timeframe: Timeframe;
  direction: 'UP' | 'DOWN';
  nowMs: number;
  finalRelativeVolumeMultiplier?: number;
}): OhlcvCandle[] {
  const {
    count,
    timeframe,
    direction,
    nowMs,
    finalRelativeVolumeMultiplier = 1.8,
  } = params;
  const tfMs = TIMEFRAME_MS[timeframe];
  const lastClosedOpen = nowMs - 15_000 - tfMs;
  const start = lastClosedOpen - (count - 1) * tfMs;
  const candles: OhlcvCandle[] = [];
  const sign = direction === 'UP' ? 1 : -1;
  let price = direction === 'UP' ? 100 : 300;
  const mainCount = count - 3;

  for (let i = 0; i < mainCount; i += 1) {
    const openTime = start + i * tfMs;
    const closeTime = openTime + tfMs;
    const phase = i % 10;
    const step = phase < 6 ? 1.15 * sign : -0.95 * sign;
    const open = price;
    const close = Math.max(10, price + step);
    const high = Math.max(open, close) + 0.45;
    const low = Math.max(5, Math.min(open, close) - 0.45);
    const volume = 1000;
    candles.push({
      openTime,
      closeTime,
      open,
      high,
      low,
      close,
      volume,
      quoteVolume: volume * close,
      isClosed: true,
    });
    price = close;
  }

  const interimStruct = analyzeMarketStructure(candles);
  const refLevel =
    direction === 'UP'
      ? (interimStruct.recentSwingHigh?.price ?? price + 1.5)
      : (interimStruct.recentSwingLow?.price ?? price - 1.5);

  const b1Open = price;
  const b1Close =
    direction === 'UP'
      ? Math.max(price + 1.2, refLevel + 1.1)
      : Math.min(price - 1.2, refLevel - 1.1);
  candles.push({
    openTime: start + mainCount * tfMs,
    closeTime: start + (mainCount + 1) * tfMs,
    open: b1Open,
    high: Math.max(b1Open, b1Close) + 0.35,
    low: Math.min(b1Open, b1Close) - 0.35,
    close: b1Close,
    volume: 1350,
    quoteVolume: 1350 * b1Close,
    isClosed: true,
  });

  const b2Open = b1Close;
  const b2Close = direction === 'UP' ? refLevel + 0.9 : refLevel - 0.9;
  const b2Low = direction === 'UP' ? refLevel - 0.15 : Math.min(b2Open, b2Close) - 0.35;
  const b2High = direction === 'UP' ? Math.max(b2Open, b2Close) + 0.35 : refLevel + 0.15;
  candles.push({
    openTime: start + (mainCount + 1) * tfMs,
    closeTime: start + (mainCount + 2) * tfMs,
    open: b2Open,
    high: b2High,
    low: b2Low,
    close: b2Close,
    volume: 1250,
    quoteVolume: 1250 * b2Close,
    isClosed: true,
  });

  const b3Open = b2Close;
  const b3Close = direction === 'UP' ? b2Close + 0.85 : b2Close - 0.85;
  const b3Vol = 1000 * finalRelativeVolumeMultiplier;
  candles.push({
    openTime: start + (mainCount + 2) * tfMs,
    closeTime: start + (mainCount + 3) * tfMs,
    open: b3Open,
    high: Math.max(b3Open, b3Close) + 0.35,
    low: Math.min(b3Open, b3Close) - 0.35,
    close: b3Close,
    volume: b3Vol,
    quoteVolume: b3Vol * b3Close,
    isClosed: true,
  });

  return candles;
}

function buildContext(direction: 'UP' | 'DOWN') {
  const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  const candidateDirection = direction === 'UP' ? 'LONG' : 'SHORT';
  const lowerCandles = buildSyntheticTrendCandles({ count: 90, timeframe: '5m', direction, nowMs });
  const primaryCandles = buildSyntheticTrendCandles({ count: 110, timeframe: '15m', direction, nowMs });
  const higherCandles = buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction, nowMs });
  const candles4h = buildSyntheticTrendCandles({ count: 110, timeframe: '4h', direction, nowMs });
  const technical = runTechnicalAnalysis(primaryCandles);
  assert.ok(technical);
  const structure = analyzeMarketStructure(primaryCandles);
  const mtf = evaluateMtfConfirmation({
    primaryTimeframe: '15m',
    candidateDirection,
    lowerCandles,
    primaryCandles,
    higherCandles,
    nowMs,
  });
  const config = JSON.parse(JSON.stringify(DEFAULT_AUTO_SIGNAL_CONFIG)) as AutoSignalConfig;
  return { nowMs, lowerCandles, primaryCandles, higherCandles, candles4h, technical, structure, mtf, config };
}

function makeVenueSnapshot(params: {
  exchange: ExchangeId;
  base: string;
  mid: number;
  fundingRate: number;
  nowMs: number;
}): VenueSnapshotInput {
  const { exchange, base, mid, fundingRate, nowMs } = params;
  const symbol = exchange === 'okx' ? `${base}-USDT-SWAP` : `${base}USDT`;
  const halfSpread = mid * 0.00005;
  const bid = Number((mid - halfSpread).toFixed(4));
  const ask = Number((mid + halfSpread).toFixed(4));
  const qty = Number((50_000 / mid).toFixed(4));

  const contract: NormalizedContract = {
    exchange,
    exchangeSymbol: symbol,
    canonicalAssetId: base,
    baseCurrency: base,
    quoteCurrency: 'USDT',
    settlementCurrency: 'USDT',
    contractType: 'PERPETUAL',
    active: true,
    contractMultiplier: 1,
    contractValueCurrency: base,
    quantityUnit: 'BASE',
    quantityNormalized: true,
    tickSize: 0.0001,
    quantityStep: 0.0001,
    minOrderQty: 0.001,
    maxOrderQty: 1_000_000,
    minNotional: 5,
    verified: true,
    verificationIssues: [],
    source: 'SYNTHETIC_TEST_FIXTURE',
    fetchedAt: new Date(nowMs).toISOString(),
  };

  const orderBook: OrderBookSnapshot = {
    exchange,
    exchangeSymbol: symbol,
    bids: [
      { price: bid, rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((bid * qty).toFixed(2)) },
      { price: Number((bid * 0.9995).toFixed(4)), rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((bid * 0.9995 * qty).toFixed(2)) },
    ],
    asks: [
      { price: ask, rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((ask * qty).toFixed(2)) },
      { price: Number((ask * 1.0005).toFixed(4)), rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((ask * 1.0005 * qty).toFixed(2)) },
    ],
    exchangeTimestamp: nowMs - 400,
    fetchedAt: new Date(nowMs).toISOString(),
    ageMs: 400,
    quantityUnit: 'BASE',
    contractMultiplier: 1,
    quantityNormalized: true,
    source: 'SYNTHETIC_TEST_FIXTURE',
  };

  const funding: FundingSnapshot = {
    exchange,
    exchangeSymbol: symbol,
    fundingRate,
    nextFundingTime: nowMs + 4 * 3600_000,
    fundingIntervalHours: 8,
    exchangeTimestamp: nowMs - 400,
    fetchedAt: new Date(nowMs).toISOString(),
    source: 'SYNTHETIC_TEST_FIXTURE',
  };

  return { exchange, contract, orderBook, funding };
}

function makeCandidateDescriptor(base: string, mid: number, nowMs: number): AutomatedCandidateDescriptor {
  return {
    canonicalAssetId: base,
    assetName: base,
    profiles: ['MAJOR_COINS'],
    eligible: true,
    marketCapUsd: 100_000_000_000,
    volume24hUsd: 5_000_000_000,
    currentPrice: mid,
    priceChange24hPct: 1.8,
    mappingOutcome: 'MATCHED',
    verifiedExchangeCount: 4,
    requiredExchangeCount: 4,
    verifiedExchanges: [...SUPPORTED_EXCHANGES],
    exchangeSymbols: {
      binance: `${base}USDT`,
      bybit: `${base}USDT`,
      bitget: `${base}USDT`,
      okx: `${base}-USDT-SWAP`,
    },
    category: 'Layer 1',
    rejectionReasons: [],
    evaluatedAt: new Date(nowMs).toISOString(),
  };
}

test('Defaults keep RSI < 45 (LONG), RSI > 55 (SHORT), RETEST_PREFERRED, and safety locks', () => {
  assert.equal(DEFAULT_AUTO_SIGNAL_CONFIG.strategy.rsiLongMaxExclusive, 45);
  assert.equal(DEFAULT_AUTO_SIGNAL_CONFIG.strategy.rsiShortMinExclusive, 55);
  assert.equal(DEFAULT_AUTO_SIGNAL_CONFIG.strategy.structureConfirmationMode, 'RETEST_PREFERRED');
  assert.equal(DEFAULT_AUTO_SIGNAL_CONFIG.strategy.minConfluenceFactors, 4);
});

test('RSI pullback LONG boundary table (20, 30, 40, 44.99 PASS; 45, 50, 60 FAIL; null/NaN/non-finite BLOCKED)', () => {
  const ctx = buildContext('UP');
  const cases: Array<{ rsi: number | null; expected: 'PASS' | 'FAIL' | 'BLOCKED' }> = [
    { rsi: 20, expected: 'PASS' },
    { rsi: 30, expected: 'PASS' },
    { rsi: 40, expected: 'PASS' },
    { rsi: 44.99, expected: 'PASS' },
    { rsi: 45, expected: 'FAIL' },
    { rsi: 50, expected: 'FAIL' },
    { rsi: 60, expected: 'FAIL' },
    { rsi: null, expected: 'BLOCKED' },
    { rsi: Number.NaN, expected: 'BLOCKED' },
    { rsi: Number.POSITIVE_INFINITY, expected: 'BLOCKED' },
  ];

  for (const tc of cases) {
    const tech = structuredClone(ctx.technical);
    tech.momentum.rsi14 = tc.rsi;
    const confluence = evaluateConfluence(tech, ctx.structure, 'LONG');
    const result = evaluateSignalStrategy({
      closedCandles: ctx.primaryCandles,
      technical: tech,
      structure: ctx.structure,
      mtf: ctx.mtf,
      confluence,
      config: ctx.config,
      nowMs: ctx.nowMs,
    });
    const rsiCheck = result.longEvaluation.conditions[5];
    assert.equal(rsiCheck.id, 'rsi_momentum');
    assert.equal(rsiCheck.name, 'RSI 14 Pullback Trigger');
    assert.equal(rsiCheck.threshold, 'RSI < 45');
    assert.equal(rsiCheck.status, tc.expected, `LONG rsi=${String(tc.rsi)} expected ${tc.expected}, got ${rsiCheck.status}`);

    if (tc.expected === 'PASS') {
      assert.equal(result.candidateDirection, 'LONG', `Expected LONG pass for rsi=${String(tc.rsi)}`);
      assert.equal(result.longEvaluation.passedCount, 10);
      assert.equal(result.status, 'PASS');
    } else {
      assert.equal(result.candidateDirection, 'NONE', `Expected rejection for LONG rsi=${String(tc.rsi)}`);
    }
    assert.equal(result.signal_approved, false);
    assert.equal(result.execution_enabled, false);
  }
});

test('RSI pullback SHORT boundary table (40, 50, 55 FAIL; 55.01, 60, 70, 80 PASS; null/NaN/non-finite BLOCKED)', () => {
  const ctx = buildContext('DOWN');
  const cases: Array<{ rsi: number | null; expected: 'PASS' | 'FAIL' | 'BLOCKED' }> = [
    { rsi: 40, expected: 'FAIL' },
    { rsi: 50, expected: 'FAIL' },
    { rsi: 55, expected: 'FAIL' },
    { rsi: 55.01, expected: 'PASS' },
    { rsi: 60, expected: 'PASS' },
    { rsi: 70, expected: 'PASS' },
    { rsi: 80, expected: 'PASS' },
    { rsi: null, expected: 'BLOCKED' },
    { rsi: Number.NaN, expected: 'BLOCKED' },
    { rsi: Number.NEGATIVE_INFINITY, expected: 'BLOCKED' },
  ];

  for (const tc of cases) {
    const tech = structuredClone(ctx.technical);
    tech.momentum.rsi14 = tc.rsi;
    const confluence = evaluateConfluence(tech, ctx.structure, 'SHORT');
    const result = evaluateSignalStrategy({
      closedCandles: ctx.primaryCandles,
      technical: tech,
      structure: ctx.structure,
      mtf: ctx.mtf,
      confluence,
      config: ctx.config,
      nowMs: ctx.nowMs,
    });
    const rsiCheck = result.shortEvaluation.conditions[5];
    assert.equal(rsiCheck.id, 'rsi_momentum');
    assert.equal(rsiCheck.name, 'RSI 14 Pullback Trigger');
    assert.equal(rsiCheck.threshold, 'RSI > 55');
    assert.equal(rsiCheck.status, tc.expected, `SHORT rsi=${String(tc.rsi)} expected ${tc.expected}, got ${rsiCheck.status}`);

    if (tc.expected === 'PASS') {
      assert.equal(result.candidateDirection, 'SHORT', `Expected SHORT pass for rsi=${String(tc.rsi)}`);
      assert.equal(result.shortEvaluation.passedCount, 10);
      assert.equal(result.status, 'PASS');
    } else {
      assert.equal(result.candidateDirection, 'NONE', `Expected rejection for SHORT rsi=${String(tc.rsi)}`);
    }
    assert.equal(result.signal_approved, false);
    assert.equal(result.execution_enabled, false);
  }
});

test('Confluence treats RSI < 45 (LONG) / RSI > 55 (SHORT) as valid directional pullback confirmations', () => {
  const up = buildContext('UP');
  const down = buildContext('DOWN');

  // LONG with RSI 44.99 -> bullish pullback confirmation, zero conflicts
  const longOkTech = structuredClone(up.technical);
  longOkTech.momentum.rsi14 = 44.99;
  const longOkConf = evaluateConfluence(longOkTech, up.structure, 'LONG');
  const longRsiFactor = longOkConf.factors.find((f) => f.id === 'rsi')!;
  assert.equal(longRsiFactor.direction, 'BULLISH');
  assert.equal(longRsiFactor.bullishAligned, true);
  assert.equal(longRsiFactor.conflict, false);
  assert.equal(longOkConf.conflictingFactors, 0);
  assert.equal(longOkConf.status, 'ALIGNED');
  assert.ok(longOkConf.note.includes('LONG < 45, SHORT > 55'));

  // SHORT with RSI 55.01 -> bearish pullback confirmation, zero conflicts
  const shortOkTech = structuredClone(down.technical);
  shortOkTech.momentum.rsi14 = 55.01;
  const shortOkConf = evaluateConfluence(shortOkTech, down.structure, 'SHORT');
  const shortRsiFactor = shortOkConf.factors.find((f) => f.id === 'rsi')!;
  assert.equal(shortRsiFactor.direction, 'BEARISH');
  assert.equal(shortRsiFactor.bearishAligned, true);
  assert.equal(shortRsiFactor.conflict, false);
  assert.equal(shortOkConf.conflictingFactors, 0);
  assert.equal(shortOkConf.status, 'ALIGNED');

  // Cross-side RSI conflicts: LONG with RSI 60 conflicts; SHORT with RSI 40 conflicts
  const longConflictTech = structuredClone(up.technical);
  longConflictTech.momentum.rsi14 = 60;
  const longConflictConf = evaluateConfluence(longConflictTech, up.structure, 'LONG');
  assert.equal(longConflictConf.factors.find((f) => f.id === 'rsi')!.conflict, true);
  assert.equal(longConflictConf.status, 'CONFLICTING');

  const shortConflictTech = structuredClone(down.technical);
  shortConflictTech.momentum.rsi14 = 40;
  const shortConflictConf = evaluateConfluence(shortConflictTech, down.structure, 'SHORT');
  assert.equal(shortConflictConf.factors.find((f) => f.id === 'rsi')!.conflict, true);
  assert.equal(shortConflictConf.status, 'CONFLICTING');

  // Neutral band (45, 50, 55): NEUTRAL, neither aligned nor conflicting
  for (const neutralRsi of [45, 50, 55]) {
    const t = structuredClone(up.technical);
    t.momentum.rsi14 = neutralRsi;
    const c = evaluateConfluence(t, up.structure, 'LONG');
    const f = c.factors.find((item) => item.id === 'rsi')!;
    assert.equal(f.direction, 'NEUTRAL');
    assert.equal(f.bullishAligned, false);
    assert.equal(f.bearishAligned, false);
    assert.equal(f.conflict, false);
  }

  // Real non-RSI conflict (opposing MACD histogram) still forces CONFLICTING even when RSI pullback passes
  const macdConflictTech = structuredClone(up.technical);
  macdConflictTech.momentum.rsi14 = 42;
  macdConflictTech.momentum.macdHistogram = -0.5;
  const macdConflictConf = evaluateConfluence(macdConflictTech, up.structure, 'LONG');
  assert.equal(macdConflictConf.factors.find((f) => f.id === 'rsi')!.conflict, false);
  assert.equal(macdConflictConf.factors.find((f) => f.id === 'macd')!.conflict, true);
  assert.equal(macdConflictConf.status, 'CONFLICTING');

  // Missing / NaN RSI is UNAVAILABLE and never counted as aligned
  for (const invalidRsi of [null, Number.NaN]) {
    const t = structuredClone(up.technical);
    t.momentum.rsi14 = invalidRsi;
    const c = evaluateConfluence(t, up.structure, 'LONG');
    const f = c.factors.find((item) => item.id === 'rsi')!;
    assert.equal(f.available, false);
    assert.equal(f.bullishAligned, false);
    assert.equal(f.bearishAligned, false);
    assert.equal(c.availableFactors, 5);
  }
});

test('Entry Precision agrees with Strategy Engine on RSI < 45 / > 55 PASS, FAIL, and BLOCKED', () => {
  const up = buildContext('UP');
  const down = buildContext('DOWN');

  const scenarios: Array<{
    ctx: ReturnType<typeof buildContext>;
    direction: 'LONG' | 'SHORT';
    rsi: number | null;
    expected: 'PASS' | 'FAIL' | 'BLOCKED';
  }> = [
    { ctx: up, direction: 'LONG', rsi: 44.99, expected: 'PASS' },
    { ctx: up, direction: 'LONG', rsi: 45, expected: 'FAIL' },
    { ctx: up, direction: 'LONG', rsi: 60, expected: 'FAIL' },
    { ctx: up, direction: 'LONG', rsi: null, expected: 'BLOCKED' },
    { ctx: down, direction: 'SHORT', rsi: 55.01, expected: 'PASS' },
    { ctx: down, direction: 'SHORT', rsi: 55, expected: 'FAIL' },
    { ctx: down, direction: 'SHORT', rsi: 40, expected: 'FAIL' },
    { ctx: down, direction: 'SHORT', rsi: Number.NaN, expected: 'BLOCKED' },
  ];

  for (const s of scenarios) {
    const tech = structuredClone(s.ctx.technical);
    tech.momentum.rsi14 = s.rsi;
    const confluence = evaluateConfluence(tech, s.ctx.structure, s.direction);
    const strat = evaluateSignalStrategy({
      closedCandles: s.ctx.primaryCandles,
      technical: tech,
      structure: s.ctx.structure,
      mtf: s.ctx.mtf,
      confluence,
      config: s.ctx.config,
      nowMs: s.ctx.nowMs,
    });
    const ep = evaluateEntryPrecision({
      candidateDirection: s.direction,
      closedCandles: s.ctx.primaryCandles,
      technical: tech,
      structure: s.ctx.structure,
      mtf: s.ctx.mtf,
      timeframe: '15m',
      config: s.ctx.config,
      nowMs: s.ctx.nowMs,
    });

    const stratCheck =
      s.direction === 'LONG' ? strat.longEvaluation.conditions[5] : strat.shortEvaluation.conditions[5];
    const epCheck = ep.confirmations.find((c) => c.id === 'momentum');
    assert.ok(epCheck);
    assert.equal(stratCheck.status, s.expected);
    assert.equal(epCheck.status, s.expected, `Entry Precision mismatch for ${s.direction} rsi=${String(s.rsi)}: ${epCheck.detail}`);
    assert.equal(strat.signal_approved, false);
    assert.equal(strat.execution_enabled, false);
  }
});

test('Integration: Strategy, Confluence, Pipeline, and Verifier enforce RSI < 45 / > 55 for BOTH LONG and SHORT', () => {
  // 1. Default config (45/55) rejects synthetic trend candles whose real RSI violates the pullback threshold
  const up = buildContext('UP');
  const down = buildContext('DOWN');
  assert.ok(up.technical.momentum.rsi14 !== null && up.technical.momentum.rsi14 >= 45);
  assert.ok(down.technical.momentum.rsi14 !== null && down.technical.momentum.rsi14 <= 55);

  const upMid = up.primaryCandles[up.primaryCandles.length - 1].close;
  const downMid = down.primaryCandles[down.primaryCandles.length - 1].close;

  const rejectedLongPipe = evaluateCandidatePipelineFromSnapshot({
    candidate: makeCandidateDescriptor('SOL', upMid, up.nowMs),
    timeframe: '15m',
    analysisExchange: 'okx',
    analysisSymbol: 'SOL-USDT-SWAP',
    lowerCandles: up.lowerCandles,
    primaryCandles: up.primaryCandles,
    higherCandles: up.higherCandles,
    candles4h: up.candles4h,
    venueSnapshots: [makeVenueSnapshot({ exchange: 'okx', base: 'SOL', mid: upMid, fundingRate: -0.0001, nowMs: up.nowMs })],
    config: up.config,
    nowMs: up.nowMs,
  });
  assert.equal(rejectedLongPipe.overallOutcome, 'REJECTED');
  assert.ok(rejectedLongPipe.rejectionReasons.some((r) => r.includes('required RSI < 45')));
  assert.notEqual(rejectedLongPipe.verifierStatus, 'PASS');
  assert.equal(rejectedLongPipe.signal_approved, false);
  assert.equal(rejectedLongPipe.execution_enabled, false);

  const rejectedShortPipe = evaluateCandidatePipelineFromSnapshot({
    candidate: makeCandidateDescriptor('ETH', downMid, down.nowMs),
    timeframe: '15m',
    analysisExchange: 'bybit',
    analysisSymbol: 'ETHUSDT',
    lowerCandles: down.lowerCandles,
    primaryCandles: down.primaryCandles,
    higherCandles: down.higherCandles,
    candles4h: down.candles4h,
    venueSnapshots: [makeVenueSnapshot({ exchange: 'bybit', base: 'ETH', mid: downMid, fundingRate: 0.0002, nowMs: down.nowMs })],
    config: down.config,
    nowMs: down.nowMs,
  });
  assert.equal(rejectedShortPipe.overallOutcome, 'REJECTED');
  assert.ok(rejectedShortPipe.rejectionReasons.some((r) => r.includes('required RSI > 55')));
  assert.notEqual(rejectedShortPipe.verifierStatus, 'PASS');
  assert.equal(rejectedShortPipe.signal_approved, false);
  assert.equal(rejectedShortPipe.execution_enabled, false);

  // 2. Direct Strategy + Confluence + Verifier PASS & tamper-detection for BOTH LONG (44.99) and SHORT (55.01)
  for (const side of ['LONG', 'SHORT'] as const) {
    const ctx = side === 'LONG' ? up : down;
    const tech = structuredClone(ctx.technical);
    tech.momentum.rsi14 = side === 'LONG' ? 44.99 : 55.01;
    const confluence = evaluateConfluence(tech, ctx.structure, side);
    const strat = evaluateSignalStrategy({
      closedCandles: ctx.primaryCandles,
      technical: tech,
      structure: ctx.structure,
      mtf: ctx.mtf,
      confluence,
      config: ctx.config,
      nowMs: ctx.nowMs,
    });
    assert.equal(strat.candidateDirection, side);
    assert.equal(strat.status, 'PASS');

    const { report: dataQuality, validClosedCandles } = validateMarketDataQuality(ctx.primaryCandles, {
      timeframe: '15m',
      nowMs: ctx.nowMs,
    });
    const setup = buildResearchSetup({
      technical: tech,
      structure: ctx.structure,
      riskRewardReference: 2,
    });
    const liquidity = evaluateLiquidityAndSlippage(null, side, DEFAULT_LIQUIDITY_CONFIG, ctx.nowMs);
    const funding = evaluateFundingConfirmation(null, side, DEFAULT_FUNDING_CONFIG, ctx.nowMs);

    const verified = runIndependentResearchVerification(
      {
        exchange: 'binance',
        exchangeSymbol: 'BTCUSDT',
        timeframe: '15m',
        closedCandles: validClosedCandles,
        dataQuality,
        technical: tech,
        structure: ctx.structure,
        mtf: ctx.mtf,
        liquidity,
        funding,
        setup,
        confluence,
        minRiskReward: 2,
        minConfluenceAligned: 4,
      },
      ctx.nowMs
    );
    assert.equal(verified.checks.find((c) => c.id === 'confluence_conditions')?.status, 'PASS');
    assert.equal(verified.signal_approved, false);
    assert.equal(verified.execution_enabled, false);

    // Tampered confluence summary fails closed
    const tampered = structuredClone(confluence);
    tampered.alignedFactors = Math.max(0, tampered.alignedFactors - 1);
    const failedVerify = runIndependentResearchVerification(
      {
        exchange: 'binance',
        exchangeSymbol: 'BTCUSDT',
        timeframe: '15m',
        closedCandles: validClosedCandles,
        dataQuality,
        technical: tech,
        structure: ctx.structure,
        mtf: ctx.mtf,
        liquidity,
        funding,
        setup,
        confluence: tampered,
        minRiskReward: 2,
        minConfluenceAligned: 4,
      },
      ctx.nowMs
    );
    assert.equal(failedVerify.checks.find((c) => c.id === 'confluence_conditions')?.status, 'FAIL');
    assert.equal(failedVerify.signal_approved, false);
    assert.equal(failedVerify.execution_enabled, false);
  }
});

test('Failed mandatory condition alongside valid RSI pullback still rejects candidate fail-closed', () => {
  const ctx = buildContext('UP');
  const tech = structuredClone(ctx.technical);
  tech.momentum.rsi14 = 42; // valid LONG pullback (< 45)
  tech.momentum.adx14 = 14.5; // fails mandatory ADX >= 20
  const confluence = evaluateConfluence(tech, ctx.structure, 'LONG');
  const result = evaluateSignalStrategy({
    closedCandles: ctx.primaryCandles,
    technical: tech,
    structure: ctx.structure,
    mtf: ctx.mtf,
    confluence,
    config: ctx.config,
    nowMs: ctx.nowMs,
  });
  assert.equal(result.longEvaluation.conditions[5].status, 'PASS');
  assert.equal(result.longEvaluation.conditions[7].status, 'FAIL');
  assert.equal(result.candidateDirection, 'NONE');
  assert.equal(result.status, 'FAIL');
  assert.equal(result.signal_approved, false);
  assert.equal(result.execution_enabled, false);
});

test('Legacy saved config migrates cleanly to one-sided rsiLongMaxExclusive=45 / rsiShortMinExclusive=55', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-rsi-mig-'));
  setSignalConfigDataDirForTests(tmpDir);
  try {
    const legacyFile = {
      config: {
        ...JSON.parse(JSON.stringify(DEFAULT_AUTO_SIGNAL_CONFIG)),
        strategy: {
          emaFast: 20,
          emaMid: 50,
          emaSlow: 200,
          requireEmaSlope: true,
          rsiMinLong: 45,
          rsiMaxLong: 70,
          rsiMinShort: 30,
          rsiMaxShort: 55,
          requireMacdAlignment: true,
          minAdx: 20,
          minRelativeVolume: 1,
          structureConfirmationMode: 'RETEST_PREFERRED',
          minConfluenceFactors: 4,
        },
      },
      configVersion: 4,
      configHash: 'legacyhash12',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    fs.writeFileSync(path.join(tmpDir, 'auto-signal-config.json'), JSON.stringify(legacyFile, null, 2));

    const loaded = loadAutoSignalConfig();
    const strategyRecord = loaded.config.strategy as unknown as Record<string, unknown>;
    assert.equal(loaded.config.strategy.rsiLongMaxExclusive, 45);
    assert.equal(loaded.config.strategy.rsiShortMinExclusive, 55);
    assert.equal('rsiMinLong' in strategyRecord, false);
    assert.equal('rsiMaxLong' in strategyRecord, false);
    assert.equal('rsiMinShort' in strategyRecord, false);
    assert.equal('rsiMaxShort' in strategyRecord, false);

    // Saving strips legacy keys and updates version/hash
    const saved = saveAutoSignalConfig({
      strategy: {
        rsiLongMaxExclusive: 44.5,
        rsiShortMinExclusive: 55.5,
      },
    });
    assert.equal(saved.ok, true);
    assert.ok(saved.stored);
    assert.equal(saved.stored.configVersion, 5);
    assert.equal(saved.stored.config.strategy.rsiLongMaxExclusive, 44.5);
    assert.equal(saved.stored.config.strategy.rsiShortMinExclusive, 55.5);
    assert.equal(saved.stored.configHash, computeAutoSignalConfigHash(saved.stored.config));

    const rawOnDisk = JSON.parse(fs.readFileSync(path.join(tmpDir, 'auto-signal-config.json'), 'utf-8')) as {
      config: { strategy: Record<string, unknown> };
    };
    assert.equal('rsiMinLong' in rawOnDisk.config.strategy, false);
    assert.equal('rsiMaxLong' in rawOnDisk.config.strategy, false);
    assert.equal('rsiMinShort' in rawOnDisk.config.strategy, false);
    assert.equal('rsiMaxShort' in rawOnDisk.config.strategy, false);

    // Validation bounds reject non-finite or out-of-range thresholds
    const badLow = validateAutoSignalConfig({ strategy: { rsiLongMaxExclusive: 0 } });
    assert.equal(badLow.valid, false);
    const badHigh = validateAutoSignalConfig({ strategy: { rsiShortMinExclusive: 100 } });
    assert.equal(badHigh.valid, false);
    const badNaN = validateAutoSignalConfig({ strategy: { rsiLongMaxExclusive: Number.NaN } });
    assert.equal(badNaN.valid, false);
  } finally {
    setSignalConfigDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

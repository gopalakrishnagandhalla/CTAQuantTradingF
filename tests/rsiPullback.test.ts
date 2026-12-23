import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setRsiPath } from './rsiFixture.ts';
import { evaluateConfluence } from '../server/engines/confluence.ts';
import { validateMarketDataQuality } from '../server/engines/dataQuality.ts';
import { detectLateEntry, evaluateEntryPrecision } from '../server/engines/entryPrecision.ts';
import { DEFAULT_FUNDING_CONFIG, evaluateFundingConfirmation } from '../server/engines/funding.ts';
import { runTechnicalAnalysis } from '../server/engines/indicators.ts';
import { DEFAULT_LIQUIDITY_CONFIG, evaluateLiquidityAndSlippage } from '../server/engines/liquidity.ts';
import { evaluateMtfConfirmation } from '../server/engines/mtf.ts';
import { evaluateRsiPullback } from '../server/engines/rsiPullback.ts';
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

test('Defaults keep pullback levels 45 / 55, RETEST_PREFERRED, and 4 confluence factors', () => {
  assert.equal(DEFAULT_AUTO_SIGNAL_CONFIG.strategy.rsiLongMaxExclusive, 45);
  assert.equal(DEFAULT_AUTO_SIGNAL_CONFIG.strategy.rsiShortMinExclusive, 55);
  assert.equal(DEFAULT_AUTO_SIGNAL_CONFIG.strategy.structureConfirmationMode, 'RETEST_PREFERRED');
  assert.equal(DEFAULT_AUTO_SIGNAL_CONFIG.strategy.minConfluenceFactors, 4);
});

type RsiCase = {
  why: string;
  path: [number | null, number | null, number | null]; // extreme, previous, current
  expected: 'PASS' | 'FAIL' | 'BLOCKED';
};

const LONG_CASES: RsiCase[] = [
  { why: 'dipped then recovered', path: [44.99, 52, 55], expected: 'PASS' },
  { why: 'recovery exactly at the midline', path: [30, 48, 50], expected: 'PASS' },
  { why: 'dip only touched the level', path: [45, 52, 55], expected: 'FAIL' },
  { why: 'never pulled back', path: [58, 62, 65], expected: 'FAIL' },
  { why: 'still inside the dip', path: [35, 38, 42], expected: 'FAIL' },
  { why: 'below the midline', path: [35, 47, 49.99], expected: 'FAIL' },
  { why: 'recovered but turning down', path: [35, 58, 55], expected: 'FAIL' },
  { why: 'missing current RSI', path: [35, 52, null], expected: 'BLOCKED' },
  { why: 'NaN current RSI', path: [35, 52, Number.NaN], expected: 'BLOCKED' },
  { why: 'infinite current RSI', path: [35, 52, Number.POSITIVE_INFINITY], expected: 'BLOCKED' },
  { why: 'gap in RSI history', path: [null, 52, 55], expected: 'BLOCKED' },
];
const mirror = (v: number | null) => (v === null ? null : 100 - v);
const SHORT_CASES: RsiCase[] = LONG_CASES.map((c) => ({
  ...c,
  path: [mirror(c.path[0]), mirror(c.path[1]), mirror(c.path[2])],
}));

for (const [side, trend, cases] of [
  ['LONG', 'UP', LONG_CASES],
  ['SHORT', 'DOWN', SHORT_CASES],
] as const) {
  test(`RSI pullback-then-recovery table for ${side}: Strategy Engine and Entry Precision agree`, () => {
    const ctx = buildContext(trend);
    for (const tc of cases) {
      const label = `${side} ${tc.why}`;
      const tech = setRsiPath(structuredClone(ctx.technical), ...tc.path);
      const result = evaluateSignalStrategy({
        closedCandles: ctx.primaryCandles,
        technical: tech,
        structure: ctx.structure,
        mtf: ctx.mtf,
        confluence: evaluateConfluence(tech, ctx.structure, side),
        config: ctx.config,
        nowMs: ctx.nowMs,
      });
      const evaluation = side === 'LONG' ? result.longEvaluation : result.shortEvaluation;
      const rsiCheck = evaluation.conditions[5];
      assert.equal(rsiCheck.id, 'rsi_momentum');
      assert.equal(rsiCheck.status, tc.expected, `${label}: ${rsiCheck.rationale}`);
      if (tc.expected === 'PASS') {
        assert.equal(result.candidateDirection, side, label);
        assert.equal(evaluation.passedCount, 10, label);
        assert.equal(result.status, 'PASS', label);
      } else {
        assert.equal(result.candidateDirection, 'NONE', label);
      }

      const ep = evaluateEntryPrecision({
        candidateDirection: side,
        closedCandles: ctx.primaryCandles,
        technical: tech,
        structure: ctx.structure,
        mtf: ctx.mtf,
        timeframe: '15m',
        config: ctx.config,
        nowMs: ctx.nowMs,
      });
      const epCheck = ep.confirmations.find((c) => c.id === 'momentum');
      assert.equal(epCheck?.status, tc.expected, `${label}: ${epCheck?.detail}`);
      assert.equal(result.signal_approved, false);
      assert.equal(result.execution_enabled, false);
    }
  });
}

test('RSI pullback older than the 16-bar lookback no longer counts', () => {
  const ctx = buildContext('UP');
  const tech = setRsiPath(structuredClone(ctx.technical), 53, 53, 56);
  const n = tech.series.length;
  tech.series[n - 18] = { ...tech.series[n - 18], rsi14: 30 };
  assert.equal(evaluateRsiPullback(tech, 'LONG', 45, 55).status, 'FAIL');
  tech.series[n - 17] = { ...tech.series[n - 17], rsi14: 30 };
  assert.equal(evaluateRsiPullback(tech, 'LONG', 45, 55).status, 'PASS');
});

test('A real pullback inside an uptrend can satisfy the RSI rule together with the trend rules', () => {
  // Regression: the previous rule needed RSI < 45 on the same bar as close > EMA20 > EMA50 and MACD > 0.
  const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  const tfMs = TIMEFRAME_MS['1h'];
  const steps = [...Array(232).fill(0).map((_, i) => (i % 3 === 2 ? -0.5 : 0.6)), ...Array(6).fill(-1.1), ...Array(9).fill(1.3)];
  let price = 100;
  const candles: OhlcvCandle[] = steps.map((step, i) => {
    const open = price;
    price += step;
    const openTime = nowMs - (steps.length - i) * tfMs;
    return {
      openTime,
      closeTime: openTime + tfMs - 1,
      open,
      high: Math.max(open, price) + 0.2,
      low: Math.min(open, price) - 0.2,
      close: price,
      volume: 1000,
      quoteVolume: 1000 * price,
      isClosed: true,
    };
  });
  const tech = runTechnicalAnalysis(candles);
  assert.ok(tech);
  assert.equal(tech.trend.directionalBias, 'BULLISH');
  assert.ok((tech.momentum.macdHistogram ?? 0) > 0);
  assert.ok((tech.momentum.rsi14 ?? 0) > 45);
  assert.equal(evaluateRsiPullback(tech, 'LONG', 45, 55).status, 'PASS');
});

test('Confluence counts RSI only after a completed pullback and never as a conflict', () => {
  const up = buildContext('UP');
  const down = buildContext('DOWN');
  const rsiFactor = (ctx: typeof up, side: 'LONG' | 'SHORT', path: RsiCase['path']) => {
    const conf = evaluateConfluence(setRsiPath(structuredClone(ctx.technical), ...path), ctx.structure, side);
    return { conf, factor: conf.factors.find((f) => f.id === 'rsi')! };
  };

  const longOk = rsiFactor(up, 'LONG', [40, 52, 55]);
  assert.equal(longOk.factor.bullishAligned, true);
  assert.equal(longOk.conf.conflictingFactors, 0);
  assert.equal(longOk.conf.status, 'ALIGNED');

  const shortOk = rsiFactor(down, 'SHORT', [60, 48, 45]);
  assert.equal(shortOk.factor.bearishAligned, true);
  assert.equal(shortOk.conf.conflictingFactors, 0);
  assert.equal(shortOk.conf.status, 'ALIGNED');

  // Strong trend RSI without a pullback is neutral, neither aligned nor a conflict
  const strong = rsiFactor(up, 'LONG', [60, 62, 65]);
  assert.equal(strong.factor.direction, 'NEUTRAL');
  assert.equal(strong.factor.bullishAligned, false);
  assert.equal(strong.factor.conflict, false);

  // Opposite-side completed pullback is a real conflict
  assert.equal(rsiFactor(up, 'LONG', [60, 48, 45]).factor.conflict, true);

  // Real non-RSI conflict (opposing MACD histogram) still forces CONFLICTING
  const macdTech = setRsiPath(structuredClone(up.technical), 40, 52, 55);
  macdTech.momentum.macdHistogram = -0.5;
  const macdConf = evaluateConfluence(macdTech, up.structure, 'LONG');
  assert.equal(macdConf.factors.find((f) => f.id === 'macd')!.conflict, true);
  assert.equal(macdConf.status, 'CONFLICTING');

  for (const invalid of [null, Number.NaN]) {
    const missing = rsiFactor(up, 'LONG', [40, 52, invalid]);
    assert.equal(missing.factor.available, false);
    assert.equal(missing.factor.bullishAligned, false);
    assert.equal(missing.conf.availableFactors, 5);
  }
});

test('Late entry is measured from the breakout level and swing: WARN reports, BLOCK rejects', () => {
  const base = {
    referenceEntry: 110,
    currentMarketPrice: 110, // price equals the latest close, so the entry-zone checks see nothing
    entryZoneLow: 109.75,
    entryZoneHigh: 110.25,
    stopLossReference: null,
    targetReference: null,
    atr14: 1,
    maxEntryDeviationPct: 0.75,
    maxLateEntryChaseAtr: 1.5,
    minRiskReward: 3,
    structuralInvalidated: false,
  };
  const limits = { maxBreakoutAtr: 3, maxSwingAtr: 6 };
  const run = (direction: 'LONG' | 'SHORT', breakoutLevel: number, swingAnchorPrice: number, mode: 'WARN' | 'BLOCK') =>
    detectLateEntry({ ...base, direction, breakoutLevel, swingAnchorPrice, structuralExtension: { mode, ...limits } });

  const warned = run('LONG', 106, 103, 'WARN');
  assert.equal(warned.breakoutExtensionAtr, 4);
  assert.equal(warned.swingExtensionAtr, 7);
  assert.equal(warned.structurallyExtended, true);
  assert.equal(warned.isLateEntry, false);

  const blocked = run('LONG', 106, 103, 'BLOCK');
  assert.equal(blocked.isLateEntry, true);
  assert.ok(blocked.reasons[0].includes('4 ATR from breakout'));

  assert.equal(run('SHORT', 114, 117, 'BLOCK').isLateEntry, true);
  assert.equal(run('LONG', 108, 105, 'BLOCK').isLateEntry, false);
  assert.equal(run('SHORT', 112, 115, 'BLOCK').isLateEntry, false);
});

test('Structural late-entry setting validates, persists partial updates, and defaults to WARN', () => {
  assert.deepEqual(DEFAULT_AUTO_SIGNAL_CONFIG.strategy.smc?.structuralExtension, {
    mode: 'WARN',
    maxBreakoutAtr: 3,
    maxSwingAtr: 6,
  });
  const ok = validateAutoSignalConfig({ strategy: { smc: { structuralExtension: { mode: 'BLOCK' } } } });
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.config.strategy.smc?.structuralExtension, { mode: 'BLOCK', maxBreakoutAtr: 3, maxSwingAtr: 6 });
  for (const bad of [{ mode: 'OFF' }, { maxBreakoutAtr: 0 }, { maxSwingAtr: Number.NaN }]) {
    assert.equal(validateAutoSignalConfig({ strategy: { smc: { structuralExtension: bad } } }).valid, false);
  }
});

test('Integration: Strategy, Confluence, Pipeline, and Verifier enforce the RSI pullback for BOTH LONG and SHORT', () => {
  // 1. Default config (45/55) rejects a synthetic trend that has not completed an RSI pullback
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
  assert.ok(rejectedLongPipe.rejectionReasons.some((r) => r.includes('required RSI < 45 within 16 bars')));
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
  assert.ok(rejectedShortPipe.rejectionReasons.some((r) => r.includes('required RSI > 55 within 16 bars')));
  assert.notEqual(rejectedShortPipe.verifierStatus, 'PASS');
  assert.equal(rejectedShortPipe.signal_approved, false);
  assert.equal(rejectedShortPipe.execution_enabled, false);

  // 2. Direct Strategy + Confluence + Verifier PASS & tamper-detection for BOTH LONG and SHORT
  for (const side of ['LONG', 'SHORT'] as const) {
    const ctx = side === 'LONG' ? up : down;
    const tech = structuredClone(ctx.technical);
    if (side === 'LONG') setRsiPath(tech, 44.99, 52, 55);
    else setRsiPath(tech, 55.01, 48, 45);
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
  setRsiPath(tech, 42, 52, 55); // valid LONG pullback and recovery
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
